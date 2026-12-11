import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hashTypedData, keccak256, toHex } from "viem";
import type { Address, Hex } from "viem";
import { closeRequestDomain, closeRequestTypes, hashCloseRequest, signCloseRequest, signVoucher, voucherDomain, voucherTypes } from "@settlelayer/offchain";
import { createMerchantApp, type SettlementPort } from "../src/app.js";
import type { MerchantConfig } from "../src/config.js";
import { MerchantLedger, type StoredSession } from "../src/ledger.js";
import { createAevumIntelligence, inspectOpcodeIndicators } from "../src/intelligence.js";
import { withPersistentLock } from "../src/serialization.js";
import type { AevumClient } from "../src/chain.js";
import { verifyMerchantRunEvidence, verifyMerchantRunIfPresent, verifySignedCloseEvidence } from "../src/evidence-verifier.js";

const sessionId = `0x${"ab".repeat(32)}` as Hex;
const vaultAddress = "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13" as Address;
const tokenAddress = "0x456569838f1d43009A91ebA4263147Afd7233483" as Address;

function config(): MerchantConfig {
  return {
    chainId: 44005, rpcUrl: "https://rpc-test.qday.info", vaultAddress, tokenAddress,
    tokenDecimals: 6, signerKeyPath: "unused-test-key", databasePath: ":memory:", rpcTimeoutMs: 1000,
    requestBodyLimitBytes: 32768, firstAevumBlock: 5_000_000n, checkpointAmount: 10_000n,
    expectedRuntimeCodeHash: "0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214",
    broadcastEnabled: false,
  };
}

function fixture(maxAmount: bigint, databasePath = ":memory:") {
  const owner = privateKeyToAccount(generatePrivateKey());
  const agent = privateKeyToAccount(generatePrivateKey());
  const merchant = privateKeyToAccount(generatePrivateKey());
  const ledger = databasePath === ":memory:" ? new MerchantLedger(new DatabaseSync(":memory:")) : new MerchantLedger(databasePath);
  const currentBlock = 5_300_000n;
  let chainTime = 1_700_000_000n;
  let merchantTime = 1_700_000_000n;
  const onchainSession = {
    owner: owner.address, agent: agent.address, merchant: merchant.address,
    mandateId: `0x${"cd".repeat(32)}` as Hex, maxAmount, redeemed: 0n, serviceEnd: 1_800_000_000n,
    claimWindow: 900n, claimDeadline: 1_800_000_900n, status: 1, terminated: false,
  };
  const onchainMandate = {
    owner: owner.address, agent: agent.address, merchant: merchant.address, limit: maxAmount * 2n,
    perSessionCap: maxAmount, used: maxAmount, expiresAt: 1_900_000_000n, revoked: false,
  };
  const counters = { logs: 0, checkpoints: [] as bigint[], closes: 0 };
  const fakeClient = {
    getBlockNumber: async () => currentBlock,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
      number: blockNumber, hash: `0x${"11".repeat(32)}` as Hex, timestamp: chainTime,
    }),
    getTransactionCount: async () => 0n,
    getBalance: async () => 55n,
    getCode: async () => "0x6000" as Hex,
    getLogs: async () => { counters.logs++; return []; },
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "getSession") return onchainSession;
      if (functionName === "getMandate") return onchainMandate;
      if (functionName === "balanceOf") return 12345n;
      throw new Error("unexpected_fake_read");
    },
  } as unknown as AevumClient;
  const settler: SettlementPort = {
    address: merchant.address,
    checkpoint: async (_id, amount) => { counters.checkpoints.push(amount); return { status: "confirmed" }; },
    closeHighest: async () => {
      counters.closes++;
      const stored = ledger.getSession(sessionId.toLowerCase());
      if (stored && onchainSession.redeemed === stored.highestAccepted) ledger.updateLifecycle(sessionId.toLowerCase(), "closed_offchain");
      else if (stored) {
        onchainSession.redeemed = stored.highestAccepted;
        onchainSession.status = 2;
        ledger.updateObservedSession(sessionId.toLowerCase(), onchainSession.redeemed, true);
      }
      return { status: "confirmed" };
    },
    reconcile: async () => undefined,
  };
  const stored: StoredSession = {
    sessionId: sessionId.toLowerCase(), owner: owner.address, agent: agent.address,
    merchant: merchant.address, mandateId: onchainSession.mandateId, maxAmount,
    redeemedOnchain: 0n, highestAccepted: 0n, status: "open", claimDeadline: onchainSession.claimDeadline,
    lifecycleState: "open", serviceEnd: onchainSession.serviceEnd, registeredBlock: currentBlock,
  };
  const app = createMerchantApp({ config: config(), client: fakeClient, ledger, settler, clock: () => merchantTime });
  return { owner, agent, merchant, ledger, app, settler, counters, stored, onchainSession, client: fakeClient,
    setChainTime(value: bigint) { chainTime = value; }, setMerchantTime(value: bigint) { merchantTime = value; } };
}

async function register(f: ReturnType<typeof fixture>): Promise<void> {
  const response = await f.app.request("/v1/sessions/register", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId }),
  });
  assert.equal(response.status, 201);
}

test("pricing and health expose authorized six-decimal prices and registration policy", async () => {
  const f = fixture(20_000n);
  const health = await f.app.request("/health");
  const pricing = await f.app.request("/v1/pricing");
  assert.equal(health.status, 200);
  assert.equal(pricing.status, 200);
  const healthBody = await health.json() as { chainId: number; vault: string; token: string; merchant: string; sessionPolicy: { requiredOnchainStatus: string } };
  assert.equal(healthBody.chainId, 44005);
  assert.equal(healthBody.vault, vaultAddress);
  assert.equal(healthBody.token, tokenAddress);
  assert.equal(healthBody.merchant, f.merchant.address);
  assert.equal(healthBody.sessionPolicy.requiredOnchainStatus, "open");
  const pricingBody = await pricing.json() as { prices: Record<string, string>; settlement: { broadcastEnabled: boolean } };
  assert.deepEqual(pricingBody.prices, { addressSummary: "2000", tokenFlows: "5000", contractCheck: "3000" });
  assert.equal(pricingBody.settlement.broadcastEnabled, false);
});

test("intelligence reports block-pinned code classification and Transfer-log counterparties", async () => {
  const f = fixture(20_000n);
  const peer = "0x1111111111111111111111111111111111111111" as Address;
  let deployedCode = "0x6000" as Hex;
  const rpc = { ...f.client,
    getCode: async ({ blockNumber }: { blockNumber: bigint }) => {
      assert.equal(blockNumber, 5_300_000n);
      return deployedCode;
    },
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      assert.equal(fromBlock, 5_299_001n);
      assert.equal(toBlock, 5_300_000n);
      return [
        { args: { from: peer, to: f.owner.address, value: 900n } },
        { args: { from: f.owner.address, to: peer, value: 400n } },
      ];
    },
  } as unknown as AevumClient;
  const intelligence = createAevumIntelligence(rpc, config());
  const summary = await intelligence.addressSummary(f.owner.address, {});
  assert.equal(summary.accountClassification, "contract");
  assert.match(summary.accountClassificationBasis, /does not establish definitive account ownership/);
  assert.equal(summary.observedAtBlock, "5300000");
  const flows = await intelligence.tokenFlows(f.owner.address, {});
  assert.equal(flows.observedAtBlock, "5300000");
  assert.deepEqual(flows.topCounterparties, [{ address: peer, inboundBaseUnits: "900", outboundBaseUnits: "400", transferCount: "2" }]);
  deployedCode = "0x";
  const noCode = await intelligence.addressSummary(f.owner.address, {});
  assert.equal(noCode.accountClassification, "eoa");
});

test("merchant evidence verifier rejects missing required evidence and tampered endpoint prices", async () => {
  await assert.rejects(() => verifyMerchantRunIfPresent(true, join(tmpdir(), `missing-merchant-evidence-${Date.now()}.json`)), /ENOENT/);
  const run = {
    version: 1, chainId: 44005, vaultAddress, tokenAddress, merchantAddress: "0x3333333333333333333333333333333333333333",
    session: { sessionId, owner: "0x1111111111111111111111111111111111111111", agent: "0x2222222222222222222222222222222222222222",
      merchant: "0x3333333333333333333333333333333333333333", maxAmount: "20000", highestAccepted: "17000", redeemed: "17000", status: "closed", unusedReservation: "3000" },
    paidRequests: Array.from({ length: 6 }, (_, i) => ({ requestId: `0x${String(i + 1).padStart(64, "0")}`,
      endpoint: "/v1/address-summary", price: i === 0 ? "1999" : "2000", cumulativeAmount: String((i + 1) * 2000),
      signature: "0x", digest: "0x", sessionId, parameters: { address: "0x1111111111111111111111111111111111111111" } })),
  };
  await assert.rejects(() => verifyMerchantRunEvidence(run), /merchant_run_endpoint_price_mismatch/);
});

test("merchant evidence verifier rejects a tampered agent voucher signature", async () => {
  const f = fixture(20_000n);
  const otherAgent = privateKeyToAccount(generatePrivateKey());
  const prices = [2_000n, 5_000n, 3_000n, 2_000n, 2_000n, 3_000n];
  const endpoints = ["/v1/address-summary", "/v1/token-flows", "/v1/contract-check", "/v1/address-summary", "/v1/address-summary", "/v1/contract-check"];
  let running = 0n;
  const rows = [];
  for (let i = 0; i < prices.length; i++) {
    running += prices[i]!;
    const message = { sessionId, cumulativeAmount: running };
    const signer = i === 0 ? otherAgent : f.agent;
    const signature = await signVoucher(signer, { verifyingContract: vaultAddress }, message);
    const digest = hashTypedData({ domain: voucherDomain({ verifyingContract: vaultAddress }), types: voucherTypes,
      primaryType: "Voucher", message });
    const parameters = { address: f.owner.address };
    const binding = { sessionId: sessionId.toLowerCase(), requestId: `0x${String(i + 1).padStart(64, "0")}`,
      endpoint: endpoints[i], parameters, cumulativeAmount: running.toString(), signature: signature.toLowerCase() };
    const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : typeof value !== "object" || value === null ? value :
      Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
    const bindingHash = keccak256(toHex(JSON.stringify(canonical(binding))));
    rows.push({ requestId: `0x${String(i + 1).padStart(64, "0")}`, sessionId, endpoint: endpoints[i],
      price: prices[i]!.toString(), cumulativeAmount: running.toString(), signature, digest, bindingHash, parameters });
  }
  const run = { version: 1, chainId: 44005, vaultAddress, tokenAddress, merchantAddress: f.merchant.address,
    session: { sessionId, owner: f.owner.address, agent: f.agent.address, merchant: f.merchant.address,
      maxAmount: "20000", highestAccepted: "17000", redeemed: "17000", status: "closed", unusedReservation: "3000" }, paidRequests: rows };
  await assert.rejects(() => verifyMerchantRunEvidence(run), /merchant_run_voucher_signer_mismatch/);
});

test("registration accepts exact 300-second boundaries and minimum 5000 reservation", async () => {
  const f = fixture(5_000n);
  f.onchainSession.serviceEnd = 1_700_000_300n;
  f.onchainSession.claimDeadline = 1_700_000_300n;
  const accepted = await f.app.request("/v1/sessions/register", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId }),
  });
  assert.equal(accepted.status, 201);
  const stored = f.ledger.getSession(sessionId.toLowerCase());
  assert.equal(stored?.maxAmount, 5_000n);
  assert.equal(stored?.serviceEnd, 1_700_000_300n);
  assert.equal(stored?.claimDeadline, 1_700_000_300n);

  const belowMinimum = fixture(4_999n);
  const rejected = await belowMinimum.app.request("/v1/sessions/register", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId }),
  });
  assert.equal(rejected.status, 403);
  assert.deepEqual(await rejected.json(), { error: "reservation_below_minimum" });
});

test("registration rejects service or claim deadline with less than 300 seconds remaining", async () => {
  const f = fixture(20_000n);
  f.onchainSession.serviceEnd = 1_700_000_299n;
  const service = await f.app.request("/v1/sessions/register", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId }),
  });
  assert.equal(service.status, 403);
  f.onchainSession.serviceEnd = 1_800_000_000n;
  f.onchainSession.claimDeadline = 1_700_000_299n;
  const deadline = await f.app.request("/v1/sessions/register", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId }),
  });
  assert.equal(deadline.status, 403);
});

async function paidRequest(
  f: ReturnType<typeof fixture>,
  requestId: string,
  cumulativeAmount: bigint,
  endpoint = "/v1/address-summary",
  address = f.owner.address,
) {
  const signature = await signVoucher(f.agent, { verifyingContract: vaultAddress }, { sessionId, cumulativeAmount });
  return f.app.request(`${endpoint}?address=${address}`, {
    method: "GET", headers: {
      "x-settlelayer-request-id": requestId, "x-settlelayer-session-id": sessionId,
      "x-settlelayer-cumulative-amount": cumulativeAmount.toString(), "x-settlelayer-voucher-signature": signature,
    },
  });
}

function closeTypedRequest(f: ReturnType<typeof fixture>, amount = f.ledger.getSession(sessionId.toLowerCase())?.highestAccepted ?? 0n,
  requestId = `0x${"ef".repeat(32)}` as Hex, expiresAt = 1_700_000_300n, merchant = f.merchant.address) {
  return { sessionId, merchant, finalCumulativeAmount: amount, requestId, expiresAt };
}

async function signedClose(f: ReturnType<typeof fixture>, options: { amount?: bigint; requestId?: Hex; expiresAt?: bigint; signer?: ReturnType<typeof privateKeyToAccount>; merchant?: Address } = {}) {
  const request = closeTypedRequest(f, options.amount, options.requestId, options.expiresAt, options.merchant);
  const signature = await signCloseRequest(options.signer ?? f.agent, vaultAddress, request);
  return { request, signature };
}

async function postClose(f: ReturnType<typeof fixture>, request: ReturnType<typeof closeTypedRequest>, signature: Hex) {
  return f.app.request(`/v1/sessions/${sessionId}/close`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({
      requestId: request.requestId, finalCumulativeAmount: request.finalCumulativeAmount.toString(),
      expiresAt: Number(request.expiresAt), signature,
    }) });
}

test("20 concurrent identical-cumulative calls accept exactly one and do not double charge", async () => {
  const f = fixture(20_000n);
  await register(f);
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => paidRequest(f, `concurrent-${i}`, 2_000n)));
  const accepted = results.filter((result) => result.status === 200).length;
  const rejected = results.filter((result) => result.status === 402).length;
  assert.equal(accepted, 1);
  assert.equal(rejected, 19);
  assert.equal(f.ledger.getSession(sessionId.toLowerCase())?.highestAccepted, 2_000n);
  assert.equal(f.ledger.requestsForSession(sessionId.toLowerCase()).length, 1);
  assert.equal(f.counters.logs, 1);
});

test("20 safely sequenced paid calls all persist exactly once with conserved cumulative ledger", async () => {
  const f = fixture(40_000n);
  await register(f);
  let accepted = 0;
  for (let i = 1; i <= 20; i++) {
    const result = await paidRequest(f, `sequenced-${i}`, BigInt(i) * 2_000n);
    assert.equal(result.status, 200);
    accepted++;
  }
  assert.equal(accepted, 20);
  assert.equal(f.ledger.requestsForSession(sessionId.toLowerCase()).length, 20);
  assert.equal(f.ledger.getSession(sessionId.toLowerCase())?.highestAccepted, 40_000n);
  assert.deepEqual(f.counters.checkpoints, [10_000n, 20_000n, 30_000n, 40_000n]);
});

test("idempotent exact retry replays response and conflicting request ID is rejected", async () => {
  const f = fixture(20_000n);
  await register(f);
  const first = await paidRequest(f, "same-request", 2_000n);
  assert.equal(first.status, 200);
  const replay = await paidRequest(f, "same-request", 2_000n);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("idempotent-replay"), "true");
  const conflict = await paidRequest(f, "same-request", 4_000n);
  assert.equal(conflict.status, 409);
  f.ledger.updateLifecycle(sessionId.toLowerCase(), "closing");
  const retryDuringClose = await paidRequest(f, "same-request", 2_000n);
  assert.equal(retryDuringClose.status, 200);
  assert.equal(retryDuringClose.headers.get("idempotent-replay"), "true");
  const newAfterClose = await paidRequest(f, "new-after-close", 4_000n);
  assert.equal(newAfterClose.status, 409);
  assert.deepEqual(await newAfterClose.json(), { error: "session_closing" });
  assert.equal(f.ledger.requestsForSession(sessionId.toLowerCase()).length, 1);
});

test("request rejects oversized inclusive flow range and unregistered session", async () => {
  const f = fixture(20_000n);
  await register(f);
  const range = await paidRequest(f, "wide-range", 5_000n, "/v1/token-flows", f.owner.address);
  assert.equal(range.status, 200);
  const tooWideSignature = await signVoucher(f.agent, { verifyingContract: vaultAddress }, { sessionId, cumulativeAmount: 10000n });
  const oversized = await f.app.request(`/v1/token-flows?address=${f.owner.address}&fromBlock=5299000&toBlock=5300000`, {
    method: "GET", headers: { "x-settlelayer-request-id": "too-wide-range", "x-settlelayer-session-id": sessionId,
      "x-settlelayer-cumulative-amount": "10000", "x-settlelayer-voucher-signature": tooWideSignature },
  });
  assert.equal(oversized.status, 400);
  const unregisteredId = `0x${"01".repeat(32)}` as Hex;
  const unregistered = await f.app.request(`/v1/address-summary?address=${f.owner.address}`, {
    method: "GET", headers: { "x-settlelayer-request-id": "unregistered-id-01", "x-settlelayer-session-id": unregisteredId,
      "x-settlelayer-cumulative-amount": "2000", "x-settlelayer-voucher-signature": `0x${"00".repeat(65)}` },
  });
  assert.equal(unregistered.status, 404);
});

test("paid work rejects service expiry and a shortened claim deadline inside 300-second margin", async () => {
  const expired = fixture(20_000n);
  await register(expired);
  expired.setChainTime(expired.onchainSession.serviceEnd);
  const afterService = await paidRequest(expired, "service-expired", 2_000n);
  assert.equal(afterService.status, 410);
  assert.deepEqual(await afterService.json(), { error: "service_end_reached" });
  assert.equal(expired.ledger.requestsForSession(sessionId.toLowerCase()).length, 0);

  const shortened = fixture(20_000n);
  await register(shortened);
  shortened.onchainSession.claimDeadline = 1_700_000_900n;
  shortened.setChainTime(1_700_000_100n);
  const accepted = await paidRequest(shortened, "short-deadline", 2_000n);
  assert.equal(accepted.status, 200);
  assert.equal(shortened.ledger.getSession(sessionId.toLowerCase())?.claimDeadline, 1_700_000_900n);

  shortened.setChainTime(1_700_000_601n);
  const margin = await paidRequest(shortened, "short-margin", 4_000n);
  assert.equal(margin.status, 410);
  assert.deepEqual(await margin.json(), { error: "claim_deadline_margin_too_short" });
});

test("valid agent-signed close persists typed evidence, closes once and replays after closure", async () => {
  const f = fixture(20_000n);
  await register(f);
  assert.equal((await paidRequest(f, "close-valid-paid", 2_000n)).status, 200);
  const { request, signature } = await signedClose(f, { amount: 2_000n });
  const first = await postClose(f, request, signature);
  assert.equal(first.status, 202);
  assert.deepEqual(await first.json(), { status: "closing" });
  assert.equal(f.counters.closes, 1);
  const saved = f.ledger.getCloseRequest(sessionId.toLowerCase(), request.requestId.toLowerCase());
  assert.equal(saved?.finalCumulativeAmount, 2_000n);
  assert.equal(saved?.signature, signature);
  assert.equal(saved?.acceptedAt, 1_700_000_000n);
  assert.equal(f.ledger.getSession(sessionId.toLowerCase())?.lifecycleState, "closed");

  const replay = await postClose(f, request, signature);
  assert.equal(replay.status, 202);
  assert.deepEqual(await replay.json(), { status: "closing" });
  assert.equal(f.counters.closes, 1);
});

test("close authorization enforces exact expiry bounds and rejects expired or overlong requests", async () => {
  const expired = fixture(20_000n);
  await register(expired);
  const expiredSigned = await signedClose(expired, { expiresAt: 1_699_999_999n });
  const expiredResponse = await postClose(expired, expiredSigned.request, expiredSigned.signature);
  assert.equal(expiredResponse.status, 401);
  assert.deepEqual(await expiredResponse.json(), { error: "invalid_close_expiry" });

  const tooFar = fixture(20_000n);
  await register(tooFar);
  const farSigned = await signedClose(tooFar, { expiresAt: 1_700_000_301n });
  assert.equal((await postClose(tooFar, farSigned.request, farSigned.signature)).status, 401);

  const lowerBoundary = fixture(20_000n);
  await register(lowerBoundary);
  const nowSigned = await signedClose(lowerBoundary, { expiresAt: 1_700_000_000n });
  assert.equal((await postClose(lowerBoundary, nowSigned.request, nowSigned.signature)).status, 202);

  const upperBoundary = fixture(20_000n);
  await register(upperBoundary);
  const upperSigned = await signedClose(upperBoundary, { expiresAt: 1_700_000_300n });
  assert.equal((await postClose(upperBoundary, upperSigned.request, upperSigned.signature)).status, 202);
});

test("close route rejects unregistered sessions before parsing body and rejects malformed fields", async () => {
  const f = fixture(20_000n);
  const unknown = `0x${"99".repeat(32)}`;
  const notFound = await f.app.request(`/v1/sessions/${unknown}/close`, { method: "POST", body: "{}" });
  assert.equal(notFound.status, 404);
  assert.deepEqual(await notFound.json(), { error: "session_not_registered" });
  await register(f);
  const malformed = await f.app.request(`/v1/sessions/${sessionId}/close`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: "bad", finalCumulativeAmount: "01", expiresAt: 1.5, signature: "0x" }) });
  assert.equal(malformed.status, 400);
});

test("close route rejects wrong signer, voucher signature, wrong chain, vault, merchant and session", async () => {
  const f = fixture(20_000n);
  await register(f);
  assert.equal((await paidRequest(f, "close-domain-paid", 2_000n)).status, 200);
  const baseRequest = closeTypedRequest(f, 2_000n);
  const wrongSigner = await signCloseRequest(f.owner, vaultAddress, baseRequest);
  assert.equal((await postClose(f, baseRequest, wrongSigner)).status, 401);

  const voucher = await signVoucher(f.agent, { verifyingContract: vaultAddress }, { sessionId, cumulativeAmount: 2_000n });
  assert.equal((await postClose(f, baseRequest, voucher)).status, 401);

  const wrongChainSignature = await f.agent.signTypedData({
    domain: { ...closeRequestDomain(vaultAddress), chainId: 31337 }, types: closeRequestTypes,
    primaryType: "CloseRequest", message: baseRequest,
  });
  assert.equal((await postClose(f, baseRequest, wrongChainSignature)).status, 401);

  const wrongVaultSignature = await signCloseRequest(f.agent, "0x2222222222222222222222222222222222222222", baseRequest);
  assert.equal((await postClose(f, baseRequest, wrongVaultSignature)).status, 401);

  const wrongMerchantRequest = { ...baseRequest, merchant: f.owner.address };
  const wrongMerchantSignature = await signCloseRequest(f.agent, vaultAddress, wrongMerchantRequest);
  assert.equal((await postClose(f, baseRequest, wrongMerchantSignature)).status, 401);

  const wrongSessionRequest = { ...baseRequest, sessionId: `0x${"98".repeat(32)}` as Hex };
  const wrongSessionSignature = await signCloseRequest(f.agent, vaultAddress, wrongSessionRequest);
  assert.equal((await postClose(f, baseRequest, wrongSessionSignature)).status, 401);
});

test("voucher endpoint rejects a CloseRequest signature and cumulative mismatch returns the current value", async () => {
  const f = fixture(20_000n);
  await register(f);
  const { request, signature } = await signedClose(f, { amount: 2_000n });
  const paidWithCloseSignature = await f.app.request(`/v1/address-summary?address=${f.owner.address}`, { method: "GET",
    headers: { "x-settlelayer-request-id": "close-as-voucher-1", "x-settlelayer-session-id": sessionId,
      "x-settlelayer-cumulative-amount": "2000", "x-settlelayer-voucher-signature": signature } });
  assert.equal(paidWithCloseSignature.status, 401);
  assert.deepEqual(await paidWithCloseSignature.json(), { error: "invalid_voucher_signer" });
  assert.equal((await paidRequest(f, "close-mismatch-paid", 2_000n)).status, 200);
  const mismatch = await signedClose(f, { amount: 0n });
  const response = await postClose(f, mismatch.request, mismatch.signature);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "final_cumulative_amount_mismatch", highestAccepted: "2000" });
});

test("same close request ID with a different signed payload is rejected", async () => {
  const f = fixture(20_000n);
  await register(f);
  assert.equal((await paidRequest(f, "close-reuse-paid", 2_000n)).status, 200);
  const requestId = `0x${"ab".repeat(32)}` as Hex;
  const first = await signedClose(f, { amount: 2_000n, requestId });
  assert.equal((await postClose(f, first.request, first.signature)).status, 202);
  const second = await signedClose(f, { amount: 2_000n, requestId, expiresAt: 1_700_000_299n });
  const response = await postClose(f, second.request, second.signature);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "close_request_id_conflict" });
  assert.equal(f.counters.closes, 1);
});

test("signed-close evidence verifies typed digest and expiry at recorded acceptance time", async () => {
  const f = fixture(20_000n);
  const request = closeTypedRequest(f, 0n, `0x${"33".repeat(32)}` as Hex, 1_700_000_300n);
  const signature = await signCloseRequest(f.agent, vaultAddress, request);
  const evidence = { chainId: 44005, vaultAddress, merchantAddress: f.merchant.address,
    session: { sessionId, agent: f.agent.address, merchant: f.merchant.address, highestAccepted: "0" },
    closeRequest: { ...request, finalCumulativeAmount: "0", expiresAt: "1700000300", acceptedAt: "1700000000",
      signature, digest: hashCloseRequest(vaultAddress, request) } };
  const verified = await verifySignedCloseEvidence(evidence);
  assert.equal(verified.digest, hashCloseRequest(vaultAddress, request));
  assert.equal(verified.signer.toLowerCase(), f.agent.address.toLowerCase());
  await assert.rejects(verifySignedCloseEvidence({ ...evidence,
    closeRequest: { ...evidence.closeRequest, acceptedAt: "1700000301" } }), /merchant_close_expiry_invalid_at_acceptance/);
});

test("equal accepted and redeemed values become closed_offchain without claiming an onchain close", async () => {
  const f = fixture(20_000n);
  await register(f);
  const close = await signedClose(f, { amount: 0n });
  const response = await postClose(f, close.request, close.signature);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { status: "closing" });
  const status = await f.app.request(`/v1/sessions/${sessionId}`);
  const body = await status.json() as Record<string, unknown>;
  assert.equal(body.status, "closed_offchain");
  assert.equal(body.onchainStatus, "open");
  assert.equal(body.redeemed, "0");
  assert.equal(f.counters.closes, 1);
});

test("onchain-closed sessions without a recorded close result do not get a fabricated result", async () => {
  const f = fixture(20_000n);
  await register(f);
  f.onchainSession.status = 2;
  const close = await signedClose(f);
  const response = await postClose(f, close.request, close.signature);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "session_already_closed_without_close_result" });
});

test("paid requests are serialized behind closure and rejected once lifecycle becomes closing", async () => {
  const f = fixture(20_000n);
  await register(f);
  let releaseResearch!: () => void;
  let researchStarted!: () => void;
  const researchGate = new Promise<void>((resolve) => { releaseResearch = resolve; });
  const started = new Promise<void>((resolve) => { researchStarted = resolve; });
  Object.assign(f.client, { getTransactionCount: async () => { researchStarted(); await researchGate; return 0n; } });
  const paid = paidRequest(f, "close-race-paid", 2_000n);
  await started;
  const close = await signedClose(f, { amount: 2_000n });
  let closeDone = false;
  const closing = postClose(f, close.request, close.signature).then((response) => { closeDone = true; return response; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(closeDone, false);
  releaseResearch();
  assert.equal((await paid).status, 200);
  assert.equal((await closing).status, 202);
  assert.equal(f.counters.closes, 1);
});

test("closing lifecycle survives restart and exact replay does not submit a second redemption", async () => {
  const folder = await mkdtemp(join(tmpdir(), "settlelayer-close-restart-"));
  const path = join(folder, "merchant.sqlite");
  try {
    const f = fixture(20_000n, path);
    await register(f);
    assert.equal((await paidRequest(f, "close-restart-paid", 2_000n)).status, 200);
    f.settler.closeHighest = async () => { f.counters.closes++; return { status: "pending" }; };
    const close = await signedClose(f, { amount: 2_000n });
    assert.equal((await postClose(f, close.request, close.signature)).status, 202);
    assert.equal(f.counters.closes, 1);
    assert.equal(f.ledger.getSession(sessionId.toLowerCase())?.lifecycleState, "closing");
    f.ledger.close();
    const restartedLedger = new MerchantLedger(path);
    assert.equal(restartedLedger.getSession(sessionId.toLowerCase())?.lifecycleState, "closing");
    assert.equal(restartedLedger.getCloseRequest(sessionId.toLowerCase(), close.request.requestId.toLowerCase())?.signature, close.signature);
    const restartedApp = createMerchantApp({ config: config(), client: f.client, ledger: restartedLedger,
      settler: f.settler, clock: () => 1_700_000_000n });
    const replay = await restartedApp.request(`/v1/sessions/${sessionId}/close`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: close.request.requestId,
        finalCumulativeAmount: "2000", expiresAt: Number(close.request.expiresAt), signature: close.signature }) });
    assert.equal(replay.status, 202);
    assert.equal(f.counters.closes, 1);
    restartedLedger.close();
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test("new paid requests receive the session_closing error after a signed close is accepted", async () => {
  const f = fixture(20_000n);
  await register(f);
  f.settler.closeHighest = async () => { f.counters.closes++; return { status: "pending" }; };
  const close = await signedClose(f, { amount: 0n });
  assert.equal((await postClose(f, close.request, close.signature)).status, 202);
  const paid = await paidRequest(f, "paid-after-close", 2_000n);
  assert.equal(paid.status, 409);
  assert.deepEqual(await paid.json(), { error: "session_closing" });
});

test("re-registration during closing or after closure never reopens or resets accounting", async () => {
  const f = fixture(20_000n);
  await register(f);
  f.ledger.updateLifecycle(sessionId.toLowerCase(), "closing");
  const highestBefore = f.ledger.getSession(sessionId.toLowerCase())?.highestAccepted;
  const closing = await f.app.request("/v1/sessions/register", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId }),
  });
  assert.equal(closing.status, 409);
  assert.equal(f.ledger.getSession(sessionId.toLowerCase())?.lifecycleState, "closing");
  assert.equal(f.ledger.getSession(sessionId.toLowerCase())?.highestAccepted, highestBefore);
  f.ledger.updateLifecycle(sessionId.toLowerCase(), "closed");
  const closed = await f.app.request("/v1/sessions/register", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId }),
  });
  assert.equal(closed.status, 409);
  assert.equal(f.ledger.getSession(sessionId.toLowerCase())?.lifecycleState, "closed");
});

test("initial registration rejects historical redemption without local service records", async () => {
  const f = fixture(20_000n);
  f.onchainSession.redeemed = 2_000n;
  const response = await f.app.request("/v1/sessions/register", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId }),
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "prior_redemption_untracked" });
  assert.equal(f.ledger.getSession(sessionId.toLowerCase()), undefined);
});

test("status reports remote closure and settlement hashes without voucher signatures", async () => {
  const f = fixture(20_000n);
  await register(f);
  f.onchainSession.status = 2;
  f.onchainSession.redeemed = 2_000n;
  const response = await f.app.request(`/v1/sessions/${sessionId}`);
  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.status, "closed");
  assert.equal(body.onchainStatus, "closed");
  assert.equal(body.redeemed, "2000");
  assert.deepEqual(body.settlementTransactions, []);
  assert.equal(JSON.stringify(body).includes("signature"), false);
});

test("SQLite persists full uint128 values as decimal text", () => {
  const f = fixture((1n << 128n) - 1n);
  f.ledger.saveSession({ ...f.stored, maxAmount: (1n << 128n) - 1n, highestAccepted: (1n << 100n) + 7n });
  const reloaded = f.ledger.getSession(sessionId.toLowerCase());
  assert.equal(reloaded?.maxAmount, (1n << 128n) - 1n);
  assert.equal(reloaded?.highestAccepted, (1n << 100n) + 7n);
});

test("session lifecycle and cumulative ledger survive SQLite restart", async () => {
  const folder = await mkdtemp(join(tmpdir(), "settlelayer-ledger-restart-"));
  const path = join(folder, "merchant.sqlite");
  try {
    const first = new MerchantLedger(path);
    const f = fixture(20_000n);
    first.saveSession({ ...f.stored, highestAccepted: 14_000n, redeemedOnchain: 10_000n, lifecycleState: "closing" });
    first.close();
    const restarted = new MerchantLedger(path);
    const state = restarted.getSession(sessionId.toLowerCase());
    assert.equal(state?.lifecycleState, "closing");
    assert.equal(state?.highestAccepted, 14_000n);
    assert.equal(state?.redeemedOnchain, 10_000n);
    assert.equal(state?.serviceEnd, f.onchainSession.serviceEnd);
    restarted.close();
    f.ledger.close();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("ledger v1 migration preserves closed sessions and adds lifecycle service fields", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY, owner TEXT NOT NULL, agent TEXT NOT NULL, merchant TEXT NOT NULL,
    mandate_id TEXT NOT NULL, max_amount TEXT NOT NULL, redeemed_onchain TEXT NOT NULL,
    highest_accepted TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('open','closed')),
    claim_deadline TEXT NOT NULL, registered_block TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT`);
  db.prepare("INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(
    sessionId.toLowerCase(), "owner", "agent", "merchant", `0x${"cd".repeat(32)}`,
    "20000", "10000", "10000", "closed", "1800000900", "5300000", "old",
  );
  const ledger = new MerchantLedger(db);
  const migrated = ledger.getSession(sessionId.toLowerCase());
  assert.equal(migrated?.lifecycleState, "closed");
  assert.equal(migrated?.serviceEnd, null);
  ledger.close();
});

test("persistent per-session lock serializes 20 asynchronous ledger operations", async () => {
  const f = fixture(20_000n);
  let active = 0;
  let maximumActive = 0;
  let completed = 0;
  await Promise.all(Array.from({ length: 20 }, () => withPersistentLock(f.ledger, sessionId, async () => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    completed++;
    active--;
  })));
  assert.equal(completed, 20);
  assert.equal(maximumActive, 1);
});

test("persistent lock detects a replaced or expired lease before protected writes", async () => {
  const f = fixture(20_000n);
  await assert.rejects(withPersistentLock(f.ledger, sessionId, async (lease) => {
    f.ledger.db.prepare("UPDATE session_locks SET lock_id=? WHERE session_id=?").run("new-owner", sessionId);
    lease.assertOwned();
  }), /persistent_lock_lease_lost/);
});

test("opcode scan skips PUSH data and reports actual executable indicators only", () => {
  const indicators = inspectOpcodeIndicators("0x60f4f460ffff" as Hex);
  assert.equal(indicators.length, 2);
  assert.match(indicators[0], /DELEGATECALL.*Count: 1/);
  assert.match(indicators[1], /SELFDESTRUCT.*Count: 1/);
});
