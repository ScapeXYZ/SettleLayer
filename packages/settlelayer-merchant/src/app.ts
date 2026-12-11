import { Hono, type Context } from "hono";
import { getAddress, hashTypedData, isAddressEqual, keccak256, toHex, type Address, type Hex } from "viem";
import {
  assertCumulativeAmountIncreases,
  hashCloseRequest,
  recoverCloseRequestSigner,
  recoverVoucherSigner,
  voucherDomain,
  voucherTypes,
} from "@settlelayer/offchain";
import { z } from "zod";
import type { MerchantConfig } from "./config.js";
import { readOnchainMandate, readOnchainSession, type AevumClient, type OnchainSession } from "./chain.js";
import { createAevumIntelligence } from "./intelligence.js";
import type { MerchantLedger, StoredCloseRequest, StoredRequest, StoredSession } from "./ledger.js";
import { withPersistentLock } from "./serialization.js";

const sessionIdSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((v) => v as Hex);
const addressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const decimalSchema = z.string().regex(/^(0|[1-9][0-9]*)$/).max(78);
const requestIdSchema = z.string().min(8).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const closeRequestIdSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((v) => v.toLowerCase() as Hex);
const signatureSchema = z.string().regex(/^0x[0-9a-fA-F]{130}$/).transform((v) => v as Hex);
const uint256Max = (1n << 256n) - 1n;

export interface SettlementPort {
  readonly address: Address;
  checkpoint(sessionId: Hex, cumulativeAmount: bigint, signature: Hex): Promise<unknown>;
  closeHighest(sessionId: Hex): Promise<unknown>;
  reconcile(): Promise<void>;
}

export interface MerchantAppDependencies {
  config: MerchantConfig;
  client: AevumClient;
  ledger: MerchantLedger;
  settler: SettlementPort;
  clock?: () => bigint;
}

const prices = {
  "/v1/address-summary": 2000n,
  "/v1/token-flows": 5000n,
  "/v1/contract-check": 3000n,
} as const;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
}

function encodeJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => typeof item === "bigint" ? item.toString(10) : item);
}

async function readJsonLimited(request: Request, maxBytes: number): Promise<unknown> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > maxBytes)) {
    throw new RangeError("request_body_too_large");
  }
  if (!request.body) throw new SyntaxError("invalid_json");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new RangeError("request_body_too_large");
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(joined)) as unknown; }
  catch { throw new SyntaxError("invalid_json"); }
}

function sessionSnapshot(id: Hex, session: OnchainSession, blockNumber: bigint): StoredSession {
  if (session.status !== 1) throw new Error("session_not_open");
  return {
    sessionId: id.toLowerCase(), owner: session.owner, agent: session.agent, merchant: session.merchant,
    mandateId: session.mandateId, maxAmount: session.maxAmount, redeemedOnchain: session.redeemed,
    highestAccepted: session.redeemed, status: "open", lifecycleState: "open", serviceEnd: session.serviceEnd,
    claimDeadline: session.claimDeadline,
    registeredBlock: blockNumber,
  };
}

function assertSnapshotMatches(stored: StoredSession, live: OnchainSession): void {
  if (
    !isAddressEqual(stored.owner as Address, live.owner) || !isAddressEqual(stored.agent as Address, live.agent) ||
    !isAddressEqual(stored.merchant as Address, live.merchant) || stored.mandateId.toLowerCase() !== live.mandateId.toLowerCase() ||
    stored.maxAmount !== live.maxAmount || (stored.serviceEnd !== null && stored.serviceEnd !== live.serviceEnd) ||
    live.claimDeadline > stored.claimDeadline
  ) throw new Error("registered_snapshot_mismatch");
}

export function createMerchantApp(deps: MerchantAppDependencies): Hono {
  const app = new Hono();
  const intelligence = createAevumIntelligence(deps.client, deps.config);
  const now = deps.clock ?? (() => BigInt(Math.floor(Date.now() / 1000)));

  const sessionPolicy = { requiredOnchainStatus: "open", minimumReservation: "5000",
    serviceEndMinimumRemainingSeconds: 300, claimDeadlineMinimumRemainingSeconds: 300 };
  app.get("/health", (c) => c.json({ status: "ok", chainId: 44005,
    rpcUrl: deps.config.rpcUrl, vault: deps.config.vaultAddress, token: deps.config.tokenAddress,
    merchant: deps.settler.address, tokenDecimals: 6, sessionPolicy }));
  app.get("/v1/pricing", (c) => c.json({ chainId: 44005, vault: deps.config.vaultAddress,
    rpcUrl: deps.config.rpcUrl, token: deps.config.tokenAddress, merchant: deps.settler.address, tokenDecimals: 6,
    prices: { addressSummary: "2000", tokenFlows: "5000", contractCheck: "3000" }, sessionPolicy,
    settlement: { broadcastEnabled: deps.config.broadcastEnabled, rehearsalMode: deps.config.forkRehearsal === true },
    redemption: { checkpointThreshold: deps.config.checkpointAmount.toString(), forcedCloseMarginSeconds: 300 } }));

  app.post("/v1/sessions/register", async (c) => {
    let body: unknown;
    try { body = await readJsonLimited(c.req.raw, deps.config.requestBodyLimitBytes); }
    catch (error) {
      return c.json({ error: error instanceof RangeError ? "request_body_too_large" : "invalid_json" }, error instanceof RangeError ? 413 : 400);
    }
    const parsed = z.object({ sessionId: sessionIdSchema }).strict().safeParse(body);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    return withPersistentLock(deps.ledger, parsed.data.sessionId.toLowerCase(), async (lease) => {
      try {
        const { session, blockNumber } = await readOnchainSession(deps.client, deps.config, parsed.data.sessionId);
        const block = await deps.client.getBlock({ blockNumber });
        if (session.status !== 1) return c.json({ error: "session_not_open" }, 403);
        if (!isAddressEqual(session.merchant, deps.settler.address)) return c.json({ error: "session_merchant_mismatch" }, 403);
        if (session.serviceEnd < block.timestamp + 300n) return c.json({ error: "service_end_too_soon" }, 403);
        if (session.claimDeadline - block.timestamp < 300n) return c.json({ error: "claim_deadline_too_soon" }, 403);
        if (session.maxAmount < 5000n) return c.json({ error: "reservation_below_minimum" }, 403);
        const mandate = await readOnchainMandate(deps.client, deps.config, session.mandateId, blockNumber);
        if (!isAddressEqual(mandate.owner, session.owner) || !isAddressEqual(mandate.agent, session.agent) ||
            !isAddressEqual(mandate.merchant, session.merchant)) return c.json({ error: "onchain_mandate_mismatch" }, 409);
        const existing = deps.ledger.getSession(parsed.data.sessionId.toLowerCase());
        if (existing) {
          if (existing.lifecycleState !== "open" || existing.status !== "open") return c.json({ error: "session_already_closing_or_closed" }, 409);
          assertSnapshotMatches(existing, session);
          if (existing.highestAccepted < session.redeemed) return c.json({ error: "onchain_redemption_exceeds_local_ledger" }, 409);
          lease.assertOwned();
          deps.ledger.saveSession({ ...existing, serviceEnd: session.serviceEnd, claimDeadline: session.claimDeadline,
            redeemedOnchain: session.redeemed, registeredBlock: blockNumber });
          return c.json({ sessionId: existing.sessionId, status: "open", lifecycleState: existing.lifecycleState,
            maxAmount: existing.maxAmount.toString(), highestAccepted: existing.highestAccepted.toString(),
            redeemed: session.redeemed.toString(), registeredAtBlock: blockNumber.toString() }, 200);
        }
        if (session.redeemed !== 0n) return c.json({ error: "prior_redemption_untracked" }, 409);
        const snapshot = sessionSnapshot(parsed.data.sessionId, session, blockNumber);
        lease.assertOwned();
        deps.ledger.transaction(() => deps.ledger.saveSession(snapshot));
        return c.json({ sessionId: snapshot.sessionId, status: "open", lifecycleState: "open", agent: snapshot.agent,
          merchant: snapshot.merchant, maxAmount: snapshot.maxAmount.toString(),
          redeemed: session.redeemed.toString(), registeredAtBlock: blockNumber.toString() }, 201);
      } catch (error) {
        if (error instanceof Error && error.message === "registered_snapshot_mismatch") return c.json({ error: "session_snapshot_conflict" }, 409);
        return c.json({ error: "session_validation_unavailable" }, 503);
      }
    });
  });

  app.get("/v1/sessions/:id", async (c) => {
    const parsedId = sessionIdSchema.safeParse(c.req.param("id"));
    if (!parsedId.success) return c.json({ error: "invalid_session_id" }, 400);
    try {
      const stored = deps.ledger.getSession(parsedId.data.toLowerCase());
      if (!stored) return c.json({ error: "session_not_registered" }, 404);
      const { session, blockNumber } = await readOnchainSession(deps.client, deps.config, parsedId.data);
      assertSnapshotMatches(stored, session);
      const mandate = await readOnchainMandate(deps.client, deps.config, session.mandateId, blockNumber);
      if (!isAddressEqual(mandate.owner, session.owner) || !isAddressEqual(mandate.agent, session.agent) || !isAddressEqual(mandate.merchant, session.merchant)) {
        return c.json({ error: "onchain_snapshot_mismatch" }, 409);
      }
      if (session.status === 2) deps.ledger.updateObservedSession(stored.sessionId, session.redeemed, true);
      else if (session.claimDeadline < stored.claimDeadline) deps.ledger.saveSession({ ...stored, claimDeadline: session.claimDeadline, redeemedOnchain: session.redeemed });
      const local = deps.ledger.getSession(stored.sessionId) ?? stored;
      const localStatus = local.lifecycleState === "closed_offchain" ? "closed_offchain" : local.lifecycleState;
      return c.json({ sessionId: parsedId.data, status: localStatus,
        lifecycleState: local.lifecycleState, onchainStatus: session.status === 2 ? "closed" : "open",
        serviceEnd: session.serviceEnd.toString(), redeemed: session.redeemed.toString(),
        highestCumulativeAmount: local.highestAccepted.toString(), maxAmount: session.maxAmount.toString(),
        claimDeadline: session.claimDeadline.toString(), settlementTransactions: deps.ledger.settlementsForSession(stored.sessionId),
        unusedReservation: session.status === 1 ? (session.maxAmount - session.redeemed).toString() : "0",
        observedAtBlock: blockNumber.toString() });
    } catch (error) {
      if (error instanceof Error && error.message === "registered_snapshot_mismatch") return c.json({ error: "session_snapshot_conflict" }, 409);
      return c.json({ error: "session_state_unavailable" }, 503);
    }
  });

  const paid = (endpoint: keyof typeof prices) => async (c: Context) => {
    const url = new URL(c.req.url);
    if (url.href.length > 4096) return c.json({ error: "request_target_too_long" }, 414);
    const allowedQuery = new Set(["address", "fromBlock", "toBlock"]);
    if ([...url.searchParams.keys()].some((key) => !allowedQuery.has(key)) ||
        ["address", "fromBlock", "toBlock"].some((key) => url.searchParams.getAll(key).length > 1)) {
      return c.json({ error: "invalid_query_parameters" }, 400);
    }
    const parsed = z.object({
      requestId: requestIdSchema, sessionId: sessionIdSchema, cumulativeAmount: decimalSchema,
      signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/).transform((v) => v as Hex),
      address: addressSchema, fromBlock: decimalSchema.optional(), toBlock: decimalSchema.optional(),
    }).strict().safeParse({
      requestId: c.req.header("x-settlelayer-request-id"),
      sessionId: c.req.header("x-settlelayer-session-id"),
      cumulativeAmount: c.req.header("x-settlelayer-cumulative-amount"),
      signature: c.req.header("x-settlelayer-voucher-signature"),
      address: url.searchParams.get("address") ?? undefined,
      fromBlock: url.searchParams.get("fromBlock") ?? undefined,
      toBlock: url.searchParams.get("toBlock") ?? undefined,
    });
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const request = parsed.data;
    if (endpoint.endsWith("contract-check") && (request.fromBlock !== undefined || request.toBlock !== undefined)) {
      return c.json({ error: "block_range_not_supported_for_contract_check" }, 400);
    }
    let address: Address;
    try { address = getAddress(request.address); }
    catch { return c.json({ error: "invalid_address" }, 400); }
    const params = canonical({ address, fromBlock: request.fromBlock, toBlock: request.toBlock });
    if (request.fromBlock !== undefined && request.toBlock !== undefined) {
      const from = BigInt(request.fromBlock); const to = BigInt(request.toBlock);
      if (to < from || to - from + 1n > 1000n) return c.json({ error: "invalid_block_range" }, 400);
    }
    const parametersJson = JSON.stringify(params);
    const amount = BigInt(request.cumulativeAmount);
    const bindingHash = keccak256(toHex(JSON.stringify(canonical({
      sessionId: request.sessionId.toLowerCase(), requestId: request.requestId, endpoint, parameters: params,
      cumulativeAmount: amount.toString(), signature: request.signature.toLowerCase(),
    }))));

    return withPersistentLock(deps.ledger, request.sessionId.toLowerCase(), async (lease) => {
      const prior = deps.ledger.getRequest(request.sessionId.toLowerCase(), request.requestId);
      if (prior) {
        if (prior.bindingHash !== bindingHash) return c.json({ error: "request_id_conflict" }, 409);
        return new Response(prior.responseJson, { status: 200, headers: { "content-type": "application/json", "idempotent-replay": "true" } });
      }

      const stored = deps.ledger.getSession(request.sessionId.toLowerCase());
      if (!stored) return c.json({ error: "session_not_registered" }, 404);
      if (stored.lifecycleState === "closing" || stored.lifecycleState === "closed_offchain") {
        return c.json({ error: "session_closing" }, 409);
      }
      if (stored.lifecycleState === "closed" || stored.status === "closed") return c.json({ error: "session_closed" }, 409);
      try {
        const { session, blockNumber } = await readOnchainSession(deps.client, deps.config, request.sessionId);
        assertSnapshotMatches(stored, session);
        const block = await deps.client.getBlock({ blockNumber });
        if (session.status !== 1) return c.json({ error: "session_not_open" }, 409);
        if (block.timestamp >= session.serviceEnd) return c.json({ error: "service_end_reached" }, 410);
        if (session.claimDeadline - block.timestamp < 300n) return c.json({ error: "claim_deadline_margin_too_short" }, 410);
        const mandate = await readOnchainMandate(deps.client, deps.config, session.mandateId, blockNumber);
        if (!isAddressEqual(mandate.owner, session.owner) || !isAddressEqual(mandate.agent, session.agent) || !isAddressEqual(mandate.merchant, session.merchant)) {
          return c.json({ error: "onchain_snapshot_mismatch" }, 409);
        }
        if (stored.serviceEnd !== null && stored.serviceEnd !== session.serviceEnd) return c.json({ error: "service_end_changed" }, 409);
        if (session.claimDeadline < stored.claimDeadline) {
          lease.assertOwned();
          deps.ledger.saveSession({ ...stored, claimDeadline: session.claimDeadline });
        }
        const base = stored.highestAccepted;
        const price = prices[endpoint];
        if (amount !== base + price) return c.json({ error: "invalid_cumulative_amount", expected: (base + price).toString() }, 402);
        assertCumulativeAmountIncreases(base, amount);
        if (amount > session.maxAmount) return c.json({ error: "session_reservation_exceeded" }, 402);
        const voucher = { sessionId: request.sessionId, cumulativeAmount: amount };
        const signer = await recoverVoucherSigner({ verifyingContract: deps.config.vaultAddress }, voucher, request.signature);
        if (!isAddressEqual(signer, session.agent)) return c.json({ error: "invalid_voucher_signer" }, 401);
        const digest = hashTypedData({
          domain: voucherDomain({ verifyingContract: deps.config.vaultAddress }),
          types: voucherTypes, primaryType: "Voucher", message: voucher,
        });

        let responseData: unknown;
        if (endpoint.endsWith("address-summary")) responseData = await intelligence.addressSummary(address, { fromBlock: request.fromBlock, toBlock: request.toBlock });
        else if (endpoint.endsWith("token-flows")) responseData = await intelligence.tokenFlows(address, { fromBlock: request.fromBlock, toBlock: request.toBlock });
        else responseData = await intelligence.inspectContract(address);
        const dueCheckpoint = amount / deps.config.checkpointAmount > base / deps.config.checkpointAmount;
        const responseValue = {
          requestId: request.requestId, sessionId: request.sessionId, endpoint,
          price: price.toString(), cumulativeAmount: amount.toString(), voucherDigest: digest,
          observedAtBlock: (responseData as { observedAtBlock?: string; toBlock?: string }).observedAtBlock ??
            (responseData as { toBlock?: string }).toBlock,
          result: responseData,
          settlement: dueCheckpoint ? (deps.config.broadcastEnabled ? "checkpoint_scheduled" : "checkpoint_disabled_until_live_run") : "not_due",
        };
        const record: StoredRequest = {
          sessionId: request.sessionId.toLowerCase(), requestId: request.requestId, endpoint,
          bindingHash, parametersJson, cumulativeAmount: amount, signature: request.signature,
          digest, responseJson: encodeJson(responseValue),
        };
        lease.assertOwned();
        try { deps.ledger.acceptRequest(record, session.redeemed); }
        catch { return c.json({ error: "request_or_cumulative_amount_conflict" }, 409); }
        if (dueCheckpoint) {
          try { await deps.settler.checkpoint(request.sessionId, amount, request.signature); }
          catch { deps.ledger.recordOperationalFailure("checkpoint_submission", request.sessionId.toLowerCase(), "checkpoint_submission_failed"); }
        }
        return new Response(record.responseJson, { status: 200, headers: { "content-type": "application/json" } });
      } catch (error) {
        if (error instanceof RangeError) return c.json({ error: "invalid_block_range" }, 400);
        if (error instanceof Error && error.message === "registered_snapshot_mismatch") return c.json({ error: "session_snapshot_conflict" }, 409);
        return c.json({ error: "aevum_intelligence_unavailable" }, 503);
      }
    });
  };

  app.get("/v1/address-summary", paid("/v1/address-summary"));
  app.get("/v1/token-flows", paid("/v1/token-flows"));
  app.get("/v1/contract-check", paid("/v1/contract-check"));

  app.post("/v1/sessions/:id/close", async (c) => {
    const id = sessionIdSchema.safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "invalid_session_id" }, 400);
    if (!deps.ledger.getSession(id.data.toLowerCase())) return c.json({ error: "session_not_registered" }, 404);
    let body: unknown;
    try { body = await readJsonLimited(c.req.raw, deps.config.requestBodyLimitBytes); }
    catch (error) {
      return c.json({ error: error instanceof RangeError ? "request_body_too_large" : "invalid_json" }, error instanceof RangeError ? 413 : 400);
    }
    const parsed = z.object({
      requestId: closeRequestIdSchema,
      finalCumulativeAmount: decimalSchema,
      expiresAt: z.number().int().safe().nonnegative(),
      signature: signatureSchema,
    }).strict().safeParse(body);
    if (!parsed.success) return c.json({ error: "invalid_close_request" }, 400);
    const input = parsed.data;
    const amount = BigInt(input.finalCumulativeAmount);
    if (amount > uint256Max) return c.json({ error: "invalid_close_request" }, 400);
    const expiresAt = BigInt(input.expiresAt);
    const merchant = deps.settler.address;
    const typedRequest = { sessionId: id.data, merchant, finalCumulativeAmount: amount,
      requestId: input.requestId, expiresAt };
    const digest = hashCloseRequest(deps.config.vaultAddress, typedRequest);
    const payloadHash = keccak256(toHex(JSON.stringify({ sessionId: id.data.toLowerCase(), merchant: merchant.toLowerCase(),
      finalCumulativeAmount: amount.toString(), requestId: input.requestId, expiresAt: expiresAt.toString(),
      signature: input.signature.toLowerCase() })));
    const responseJson = JSON.stringify({ status: "closing" });

    return withPersistentLock(deps.ledger, id.data.toLowerCase(), async (lease) => {
      const stored = deps.ledger.getSession(id.data.toLowerCase());
      if (!stored) return c.json({ error: "session_not_registered" }, 404);

      const acceptedAt = now();
      if (expiresAt < acceptedAt || expiresAt > acceptedAt + 300n) return c.json({ error: "invalid_close_expiry" }, 401);

      let recovered: Address;
      try { recovered = await recoverCloseRequestSigner(deps.config.vaultAddress, typedRequest, input.signature); }
      catch { return c.json({ error: "invalid_close_signature" }, 401); }
      if (!isAddressEqual(recovered, getAddress(stored.agent))) return c.json({ error: "invalid_close_signer" }, 401);

      let live: OnchainSession;
      try { live = (await readOnchainSession(deps.client, deps.config, id.data)).session; }
      catch { return c.json({ error: "session_validation_unavailable" }, 503); }
      if (!isAddressEqual(live.merchant, merchant) || !isAddressEqual(getAddress(stored.merchant), merchant)) {
        return c.json({ error: "session_merchant_mismatch" }, 409);
      }
      try { assertSnapshotMatches(stored, live); }
      catch { return c.json({ error: "session_snapshot_conflict" }, 409); }
      const prior = deps.ledger.getCloseRequest(stored.sessionId, input.requestId);
      if (live.status === 2) {
        if (prior) {
          if (prior.payloadHash !== payloadHash) return c.json({ error: "close_request_id_conflict" }, 409);
          return new Response(prior.responseJson, { status: 202, headers: { "content-type": "application/json" } });
        }
        deps.ledger.updateObservedSession(stored.sessionId, live.redeemed, true);
        return c.json({ error: "session_already_closed_without_close_result" }, 409);
      }
      if (live.status !== 1) return c.json({ error: "session_not_open" }, 409);

      if (amount !== stored.highestAccepted) return c.json({ error: "final_cumulative_amount_mismatch",
        highestAccepted: stored.highestAccepted.toString() }, 409);
      if (prior) {
        if (prior.payloadHash !== payloadHash) return c.json({ error: "close_request_id_conflict" }, 409);
        return new Response(prior.responseJson, { status: 202, headers: { "content-type": "application/json" } });
      }
      if (stored.lifecycleState !== "open" || stored.status !== "open") return c.json({ error: "session_closing" }, 409);

      const closeRecord: StoredCloseRequest = {
        sessionId: stored.sessionId, requestId: input.requestId, payloadHash, merchant,
        finalCumulativeAmount: amount, expiresAt, signature: input.signature, digest,
        acceptedAt, responseJson,
      };
      lease.assertOwned();
      try { deps.ledger.acceptCloseRequest(closeRecord, () => lease.assertOwned()); }
      catch { return c.json({ error: "session_closing" }, 409); }

      try { await deps.settler.closeHighest(id.data); }
      catch { deps.ledger.recordOperationalFailure("signed_close_submission", stored.sessionId, "close_submission_unavailable"); }
      return new Response(responseJson, { status: 202, headers: { "content-type": "application/json" } });
    });
  });

  app.onError((_error, c) => c.json({ error: "internal_error" }, 500));
  return app;
}
