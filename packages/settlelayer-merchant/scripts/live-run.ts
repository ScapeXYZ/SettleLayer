import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createPublicClient, getAddress, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { settleLayerVaultAbi, signCloseRequest, signVoucher } from "@settlelayer/offchain";
import { aevumTestnet } from "../src/chain.js";
import { verifyMerchantRunEvidence } from "../src/evidence-verifier.js";

interface LiveConfig {
  apiUrl: string; sessionId: Hex; targetAddress: Address; vaultAddress: Address; tokenAddress: Address;
  merchantAddress: Address; agentKeyFile: string; databaseFile: string; evidenceFile: string;
}

function assert(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
function bytes32(): Hex { return `0x${randomBytes(32).toString("hex")}`; }
function jsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, jsonSafe(v)]));
  return value;
}
async function responseJson(response: Response): Promise<Record<string, unknown>> {
  const body = await response.json() as Record<string, unknown>;
  assert(response.ok, `merchant_http_${response.status}:${String(body.error ?? "request_failed")}`);
  return body;
}
async function pollStatus(apiUrl: string, sessionId: Hex, predicate: (status: Record<string, unknown>) => boolean, label: string) {
  const deadline = Date.now() + 120_000;
  let last: Record<string, unknown> | undefined;
  while (Date.now() < deadline) {
    const response = await fetch(`${apiUrl}/v1/sessions/${sessionId}`);
    last = await responseJson(response);
    if (predicate(last)) return last;
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 2_000));
  }
  throw new Error(`${label}_settlement_timeout:${String(last?.redeemed ?? "unknown")}`);
}

/** Owner-triggered only. The merchant server runs separately with its dedicated merchant config. */
async function main() {
  assert(process.env.SETTLELAYER_EXECUTE_LIVE_RUN === "I_REVIEWED_THE_PREFLIGHT", "live_run_preflight_acknowledgment_required");
  const configPath = process.env.SETTLELAYER_LIVE_RUN_CONFIG;
  assert(configPath, "SETTLELAYER_LIVE_RUN_CONFIG_required");
  const config = JSON.parse(await readFile(resolve(configPath), "utf8")) as LiveConfig;
  const parsedApiUrl = new URL(config.apiUrl);
  const apiUrl = parsedApiUrl.toString().replace(/\/+$/, "");
  assert(parsedApiUrl.protocol === "https:" || parsedApiUrl.hostname === "localhost" || parsedApiUrl.hostname === "127.0.0.1", "merchant_api_must_use_https");
  const sessionId = config.sessionId;
  const agentKey = (await readFile(resolve(config.agentKeyFile), "utf8")).trim() as Hex;
  assert(/^0x[0-9a-fA-F]{64}$/.test(agentKey), "agent_key_file_invalid");
  const agent = privateKeyToAccount(agentKey);
  const merchant = getAddress(config.merchantAddress);
  const vault = getAddress(config.vaultAddress);
  const calls = [
    { endpoint: "/v1/address-summary", price: 2_000n },
    { endpoint: "/v1/token-flows", price: 5_000n },
    { endpoint: "/v1/contract-check", price: 3_000n },
    { endpoint: "/v1/address-summary", price: 2_000n },
    { endpoint: "/v1/address-summary", price: 2_000n },
    { endpoint: "/v1/contract-check", price: 3_000n },
  ] as const;
  const client = createPublicClient({ chain: aevumTestnet, transport: http("https://rpc-test.qday.info", { timeout: 20_000, retryCount: 1 }) });
  const health = await responseJson(await fetch(`${apiUrl}/health`));
  const pricing = await responseJson(await fetch(`${apiUrl}/v1/pricing`));
  const initialStatus = await responseJson(await fetch(`${apiUrl}/v1/sessions/${sessionId}`));
  const onchainSession = await client.readContract({ address: vault, abi: settleLayerVaultAbi, functionName: "getSession", args: [sessionId] }) as unknown as Record<string, unknown>;
  assert(Number(health.chainId) === 44005 && getAddress(String(health.vault)) === vault &&
    getAddress(String(health.token)) === getAddress(config.tokenAddress) && getAddress(String(health.merchant)) === merchant,
    "merchant_health_preflight_mismatch");
  assert((pricing.prices as Record<string, unknown>)?.addressSummary === "2000" &&
    (pricing.prices as Record<string, unknown>)?.tokenFlows === "5000" &&
    (pricing.prices as Record<string, unknown>)?.contractCheck === "3000", "merchant_pricing_preflight_mismatch");
  assert(initialStatus.onchainStatus === "open" && initialStatus.status === "open" && initialStatus.redeemed === "0" &&
    initialStatus.maxAmount === "20000" && Number(onchainSession.status) === 1 && BigInt(String(onchainSession.maxAmount)) === 20_000n &&
    BigInt(String(onchainSession.redeemed)) === 0n && getAddress(String(onchainSession.agent)) === agent.address &&
    getAddress(String(onchainSession.merchant)) === merchant,
    "session_preflight_mismatch");
  const paidRecords: Array<Record<string, unknown>> = [];
  let cumulative = 0n;
  for (const [index, call] of calls.entries()) {
    cumulative += call.price;
    const requestId = bytes32();
    const voucher = { sessionId, cumulativeAmount: cumulative };
    const signature = await signVoucher(agent, { verifyingContract: vault }, voucher);
    const params = new URLSearchParams({ address: getAddress(config.targetAddress) });
    if (call.endpoint === "/v1/token-flows") { /* The service selects a bounded latest 1,000-block range by default. */ }
    const response = await fetch(`${apiUrl}${call.endpoint}?${params}`, { headers: {
      "x-settlelayer-request-id": requestId, "x-settlelayer-session-id": sessionId,
      "x-settlelayer-cumulative-amount": cumulative.toString(), "x-settlelayer-voucher-signature": signature,
    } });
    const body = await responseJson(response);
    paidRecords.push({ requestId, sessionId, endpoint: call.endpoint, price: call.price.toString(),
      cumulativeAmount: cumulative.toString(), signature, digest: String(body.voucherDigest),
      parameters: { address: getAddress(config.targetAddress) }, acceptedAt: Math.floor(Date.now() / 1000),
      serviceResponse: body, sequence: index + 1 });
    process.stdout.write(`Paid request ${index + 1}/6 accepted at cumulative ${cumulative}.\n`);
    if (index === 2) {
      const checkpoint = await pollStatus(apiUrl.toString().replace(/\/$/, ""), sessionId,
        (status) => BigInt(String(status.redeemed)) >= 10_000n &&
          (status.settlementTransactions as Array<Record<string, unknown>>)?.some((tx) => tx.cumulativeAmount === "10000" && tx.state === "confirmed" && tx.outcomeValid === true), "checkpoint");
      assert(BigInt(String(checkpoint.redeemed)) === 10_000n, "checkpoint_amount_not_exact");
      process.stdout.write("Checkpoint redemption confirmed at 10000 atomic units.\n");
    }
  }
  assert(cumulative === 17_000n, "live_run_cumulative_plan_mismatch");
  const requestId = bytes32();
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 60);
  const closeMessage = { sessionId, merchant, finalCumulativeAmount: cumulative, requestId, expiresAt };
  const closeSignature = await signCloseRequest(agent, vault, closeMessage);
  const closeResponse = await fetch(`${apiUrl}/v1/sessions/${sessionId}/close`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId, finalCumulativeAmount: cumulative.toString(),
      expiresAt: Number(expiresAt), signature: closeSignature }) });
  const closeResult = await responseJson(closeResponse);
  assert(closeResponse.status === 202 && closeResult.status === "closing", "signed_close_not_accepted");
  const closedStatus = await pollStatus(apiUrl.toString().replace(/\/$/, ""), sessionId,
    (status) => BigInt(String(status.redeemed)) === 17_000n && status.onchainStatus === "closed" &&
      (status.settlementTransactions as Array<Record<string, unknown>>)?.some((tx) => tx.cumulativeAmount === "17000" && tx.close === true && tx.state === "confirmed" && tx.outcomeValid === true), "closing");

  const db = new DatabaseSync(resolve(config.databaseFile), { readOnly: true });
  try {
    const storedSession = db.prepare("SELECT * FROM sessions WHERE session_id=?").get(sessionId.toLowerCase()) as Record<string, unknown> | undefined;
    assert(storedSession, "session_missing_from_merchant_ledger");
    const requestRows = db.prepare("SELECT * FROM request_records WHERE session_id=? ORDER BY CAST(cumulative_amount AS INTEGER)").all(sessionId.toLowerCase()) as Record<string, unknown>[];
    const closeRow = db.prepare("SELECT * FROM close_requests WHERE session_id=? ORDER BY created_at DESC LIMIT 1").get(sessionId.toLowerCase()) as Record<string, unknown> | undefined;
    const settlementRows = db.prepare("SELECT * FROM settlements WHERE session_id=? AND kind='redeem' ORDER BY updated_at").all(sessionId.toLowerCase()) as Record<string, unknown>[];
    assert(closeRow && requestRows.length === 6 && settlementRows.length === 2, "merchant_ledger_export_incomplete");
    const requestEvidence = requestRows.map((row) => {
      const body = JSON.parse(String(row.response_json)) as Record<string, unknown>;
      return { requestId: String(row.request_id), sessionId: String(row.session_id), endpoint: String(row.endpoint), price: String(body.price),
        cumulativeAmount: String(row.cumulative_amount), signature: String(row.signature), digest: String(row.digest),
        bindingHash: String(row.binding_hash), parameters: JSON.parse(String(row.parameters_json)),
        acceptedAt: paidRecords.find((r) => r.requestId === row.request_id)?.acceptedAt ?? 0, serviceResponse: body };
    });
    const historicalBlocks = [...new Set([
      ...settlementRows.map((r) => String(r.block_number)),
      ...requestEvidence.map((r) => String(r.serviceResponse.observedAtBlock)),
    ].filter((value) => /^\d+$/.test(value)))].map(BigInt);
    const historicalAccounting = [];
    for (const blockNumber of historicalBlocks) {
      const [s, m, ownerBalance, agentBalance, merchantBalance, vaultBalance, free, allowance] = await Promise.all([
        client.readContract({ address: vault, abi: settleLayerVaultAbi, functionName: "getSession", args: [sessionId], blockNumber }),
        client.readContract({ address: vault, abi: settleLayerVaultAbi, functionName: "getMandate", args: [String(storedSession.mandate_id) as Hex], blockNumber }),
        balanceAt(client, config.tokenAddress, getAddress(String(storedSession.owner)), blockNumber),
        balanceAt(client, config.tokenAddress, agent.address, blockNumber),
        balanceAt(client, config.tokenAddress, merchant, blockNumber),
        balanceAt(client, config.tokenAddress, vault, blockNumber),
        client.readContract({ address: vault, abi: settleLayerVaultAbi, functionName: "free", args: [getAddress(String(storedSession.owner))], blockNumber }),
        client.readContract({ address: config.tokenAddress, abi: [{ type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ name: "", type: "uint256" }] }] as const,
          functionName: "allowance", args: [getAddress(String(storedSession.owner)), vault], blockNumber }),
      ]);
      historicalAccounting.push({ blockNumber: blockNumber.toString(), redeemed: String((s as any).redeemed), mandateUsed: String((m as any).used),
        ownerBalance: ownerBalance.toString(), agentBalance: agentBalance.toString(), merchantBalance: merchantBalance.toString(),
        vaultBalance: vaultBalance.toString(), free: String(free), allowance: String(allowance) });
    }
    const settlements = [];
    const rawReceipts = [];
    for (const row of settlementRows) {
      const hash = String(row.tx_hash) as Hex;
      const [receipt, tx] = await Promise.all([client.getTransactionReceipt({ hash }), client.getTransaction({ hash })]);
      settlements.push({ transactionHash: hash, kind: row.kind, cumulativeAmount: String(row.cumulative_amount), close: Number(row.close) === 1,
        signature: String(row.signature), nonce: String(row.nonce), from: tx.from, to: tx.to,
        gasLimit: tx.gas.toString(), status: receipt.status, blockNumber: receipt.blockNumber.toString(),
        gasUsed: receipt.gasUsed.toString(), effectiveGasPrice: receipt.effectiveGasPrice.toString(), calldata: tx.input });
      rawReceipts.push(jsonSafe(receipt));
    }
    const closeRequest = { sessionId, merchant: String(closeRow.merchant), finalCumulativeAmount: String(closeRow.final_cumulative_amount),
      requestId: String(closeRow.request_id), expiresAt: String(closeRow.expires_at), signature: String(closeRow.signature),
      digest: String(closeRow.digest), acceptedAt: String(closeRow.accepted_at) };
    const run = { version: 1, chainId: 44005, vaultAddress: vault, tokenAddress: getAddress(config.tokenAddress), merchantAddress: merchant,
      session: { sessionId, owner: String(storedSession.owner), agent: String(storedSession.agent), merchant: String(storedSession.merchant),
        mandateId: String(storedSession.mandate_id), maxAmount: String(storedSession.max_amount), highestAccepted: String(storedSession.highest_accepted),
        redeemed: String(closedStatus.redeemed), unusedReservation: "3000", status: String(storedSession.lifecycle_state) },
      paidRequests: requestEvidence,
      closeRequest, settlements, rawReceipts, historicalAccounting,
      benchmark: { redemptionCount: settlements.length, gasUsedPerRedemption: settlements.map((r) => r.gasUsed) },
      serviceRecords: requestEvidence.map(({ serviceResponse, ...record }) => ({ ...record, serviceResponse })),
      evidenceBoundary: { offchain: "Paid request acceptance and service responses are merchant ledger records.",
        onchain: "Transaction receipts, decoded vault events, typed voucher signatures, and historical RPC state are independently verified." } };
    const output = resolve(config.evidenceFile);
    await writeFile(output, JSON.stringify(run, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    await verifyMerchantRunEvidence(run);
    process.stdout.write(`Evidence exported and verified: ${output}\n`);
  } finally { db.close(); }
}

async function balanceAt(client: ReturnType<typeof createPublicClient>, token: Address, account: Address, blockNumber: bigint): Promise<bigint> {
  return client.readContract({ address: token, abi: [{ type: "function", name: "balanceOf", stateMutability: "view",
    inputs: [{ name: "account", type: "address" }], outputs: [{ name: "", type: "uint256" }] }] as const,
    functionName: "balanceOf", args: [account], blockNumber });
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message.replace(/0x[0-9a-fA-F]{64}/g, "[hash]").slice(0, 180) : "unknown_error";
  process.stderr.write(`Owner live-run helper stopped (${message}). No keys or raw transaction data were emitted.\n`);
  process.exitCode = 1;
});
