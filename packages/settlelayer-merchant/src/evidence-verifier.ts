import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import {
  createPublicClient,
  decodeEventLog,
  decodeFunctionData,
  getAddress,
  hashTypedData,
  http,
  isAddressEqual,
  keccak256,
  parseAbiItem,
  recoverTypedDataAddress,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { aevumTestnet } from "./chain.js";
import { voucherDomain, voucherTypes } from "../../settlelayer-offchain/src/voucher.js";
import { closeRequestTypes } from "../../settlelayer-offchain/src/close.js";
import { settleLayerVaultAbi } from "../../settlelayer-offchain/src/generated/settleLayerVaultAbi.js";

const root = resolve(import.meta.dirname, "../../..");
const evidenceDir = resolve(root, "evidence");
const vaultAddress = getAddress("0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13");
const tokenAddress = getAddress("0x456569838f1d43009A91ebA4263147Afd7233483");
const expectedVaultHash = "e7144da115c26df056b03b59ce145e1710f5e2829717884e587497f2214f00e4";
const expectedRuntimeHash = "0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214";
const tokenEventAbi = [
  parseAbiItem("event Transfer(address indexed from,address indexed to,uint256 value)"),
  parseAbiItem("event Approval(address indexed owner,address indexed spender,uint256 value)"),
];
const erc20ReadAbi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
] as const;
const client = createPublicClient({ chain: aevumTestnet, transport: http("https://rpc-test.qday.info", { timeout: 20_000, retryCount: 1 }) });

type JsonObject = Record<string, unknown>;
let currentStage = "input";
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function jsonValue(value: unknown): JsonObject {
  assert(typeof value === "object" && value !== null && !Array.isArray(value), `invalid_evidence_shape:${currentStage}`);
  return value as JsonObject;
}
async function readJson(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8");
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as unknown;
}
function scalar(value: unknown): string {
  if (typeof value === "bigint") return value.toString(10);
  if (typeof value === "string") return value.toLowerCase().startsWith("0x") ? value.toLowerCase() : value;
  return String(value);
}
function evidenceUint(value: unknown, name: string): bigint {
  const text = String(value);
  assert(/^(0|[1-9][0-9]*)$/.test(text), `merchant_evidence_invalid_${name}`);
  return BigInt(text);
}
function clean(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString(10);
  if (Array.isArray(value)) return value.map(clean);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clean(item)]));
  }
  return value;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
}
function eventArguments(decoded: { eventName: string; args: Record<string, unknown> }): JsonObject {
  return { event: decoded.eventName, ...clean(decoded.args) as JsonObject };
}

/** Verify the signed close record using its original merchant acceptance timestamp. */
export async function verifySignedCloseEvidence(value: unknown): Promise<{ digest: Hex; signer: Address }> {
  const run = jsonValue(value);
  assert(run.chainId === 44005, "merchant_run_wrong_chain");
  assert(isAddressEqual(getAddress(String(run.vaultAddress)), vaultAddress), "merchant_run_wrong_vault");
  const session = jsonValue(run.session);
  const close = jsonValue(run.closeRequest);
  const typedSessionId = String(session.sessionId) as Hex;
  const agent = getAddress(String(session.agent));
  const merchant = getAddress(String(run.merchantAddress));
  assert(isAddressEqual(getAddress(String(session.merchant)), merchant), "merchant_run_session_merchant_mismatch");
  const highestAccepted = evidenceUint(session.highestAccepted, "highest_accepted");
  const requestSessionId = String(close.sessionId) as Hex;
  const requestMerchant = getAddress(String(close.merchant));
  const requestId = String(close.requestId) as Hex;
  const finalCumulativeAmount = evidenceUint(close.finalCumulativeAmount, "close_amount");
  const expiresAt = evidenceUint(close.expiresAt, "close_expiry");
  const acceptedAt = evidenceUint(close.acceptedAt, "close_accepted_at");
  const signature = String(close.signature) as Hex;
  assert(/^0x[0-9a-fA-F]{64}$/.test(typedSessionId) && typedSessionId.toLowerCase() === requestSessionId.toLowerCase(), "merchant_close_session_mismatch");
  assert(/^0x[0-9a-fA-F]{64}$/.test(requestId), "merchant_close_request_id_invalid");
  assert(isAddressEqual(requestMerchant, merchant), "merchant_close_merchant_mismatch");
  assert(finalCumulativeAmount === highestAccepted, "merchant_close_amount_mismatch");
  assert(expiresAt >= acceptedAt && expiresAt <= acceptedAt + 300n, "merchant_close_expiry_invalid_at_acceptance");
  assert(/^0x[0-9a-fA-F]{130}$/.test(signature), "merchant_close_signature_invalid");
  const message = { sessionId: typedSessionId, merchant, finalCumulativeAmount, requestId, expiresAt };
  const digest = hashTypedData({ domain: { name: "SettleLayer Merchant API", version: "1", chainId: 44005,
    verifyingContract: vaultAddress }, types: closeRequestTypes, primaryType: "CloseRequest", message });
  assert(String(close.digest).toLowerCase() === digest.toLowerCase(), "merchant_close_digest_mismatch");
  const signer = await recoverTypedDataAddress({ domain: { name: "SettleLayer Merchant API", version: "1", chainId: 44005,
    verifyingContract: vaultAddress }, types: closeRequestTypes, primaryType: "CloseRequest", message, signature });
  assert(isAddressEqual(signer, agent), "merchant_close_signer_mismatch");
  return { digest, signer };
}

export async function verifyMerchantRunIfPresent(required = false, filePath = resolve(evidenceDir, "merchant-run.json")): Promise<boolean> {
  try {
    const value = await readJson(filePath);
    await verifyMerchantRunEvidence(value);
    return true;
  } catch (error) {
    if (error instanceof Error && ("code" in error) && (error as NodeJS.ErrnoException).code === "ENOENT" && !required) return false;
    throw error;
  }
}

/** Independently check merchant ledger records against typed signatures and Aevum receipts. */
export async function verifyMerchantRunEvidence(value: unknown): Promise<{ paidRequestCount: number; settlementCount: number }> {
  currentStage = "merchant run evidence";
  const run = jsonValue(value);
  assert(run.version === 1 && run.chainId === 44005, "merchant_run_version_or_chain_invalid");
  assert(isAddressEqual(getAddress(String(run.vaultAddress)), vaultAddress), "merchant_run_wrong_vault");
  assert(isAddressEqual(getAddress(String(run.tokenAddress)), tokenAddress), "merchant_run_wrong_token");
  const session = jsonObject(run.session, "merchant_run_session_missing");
  const sessionId = String(session.sessionId) as Hex;
  const agent = getAddress(String(session.agent));
  const owner = getAddress(String(session.owner));
  const merchant = getAddress(String(run.merchantAddress));
  assert(isAddressEqual(getAddress(String(session.merchant)), merchant), "merchant_run_merchant_mismatch");
  const cap = evidenceUint(session.maxAmount, "session_cap");
  const highest = evidenceUint(session.highestAccepted, "highest_accepted");
  assert(cap === 20_000n && highest === 17_000n, "merchant_run_approved_amounts_mismatch");
  assert(evidenceUint(session.redeemed, "session_redeemed") === highest &&
    evidenceUint(session.unusedReservation, "unused_reservation") === cap - highest && session.status === "closed",
    "merchant_run_final_session_accounting_mismatch");
  assert(sessionId.length === 66, "merchant_run_session_id_invalid");

  assert(Array.isArray(run.paidRequests) && run.paidRequests.length === 6, "merchant_run_paid_request_count_mismatch");
  const prices: Record<string, bigint> = { "/v1/address-summary": 2_000n, "/v1/token-flows": 5_000n, "/v1/contract-check": 3_000n };
  const ids = new Set<string>();
  let cumulative = 0n;
  for (const raw of run.paidRequests) {
    const row = jsonObject(raw, "merchant_run_paid_request_invalid");
    const id = String(row.requestId).toLowerCase();
    assert(/^0x[0-9a-f]{64}$/.test(id) && !ids.has(id), "merchant_run_duplicate_or_invalid_request_id");
    ids.add(id);
    const endpoint = String(row.endpoint);
    assert(prices[endpoint] !== undefined && evidenceUint(row.price, "paid_price") === prices[endpoint], "merchant_run_endpoint_price_mismatch");
    cumulative += prices[endpoint];
    assert(evidenceUint(row.cumulativeAmount, "paid_cumulative") === cumulative, "merchant_run_cumulative_progression_mismatch");
    const reqSession = String(row.sessionId) as Hex;
    assert(reqSession.toLowerCase() === sessionId.toLowerCase(), "merchant_run_request_session_mismatch");
    const signature = String(row.signature) as Hex;
    const voucher = { sessionId, cumulativeAmount: cumulative };
    const digest = hashTypedData({ domain: voucherDomain({ verifyingContract: vaultAddress }), types: voucherTypes,
      primaryType: "Voucher", message: voucher });
    assert(String(row.digest).toLowerCase() === digest.toLowerCase(), "merchant_run_voucher_digest_mismatch");
    const signer = await recoverTypedDataAddress({ domain: voucherDomain({ verifyingContract: vaultAddress }), types: voucherTypes,
      primaryType: "Voucher", message: voucher, signature });
    assert(isAddressEqual(signer, agent), "merchant_run_voucher_signer_mismatch");
    assert(typeof row.parameters === "object" && row.parameters !== null, "merchant_run_request_parameters_missing");
    const expectedBinding = keccak256(toHex(JSON.stringify(canonical({ sessionId: sessionId.toLowerCase(), requestId: id,
      endpoint, parameters: row.parameters, cumulativeAmount: cumulative.toString(), signature: signature.toLowerCase() }))));
    assert(String(row.bindingHash).toLowerCase() === expectedBinding.toLowerCase(), "merchant_run_request_binding_mismatch");
  }
  assert(cumulative === highest, "merchant_run_ledger_conservation_mismatch");

  const closeVerified = await verifySignedCloseEvidence(run);
  assert(closeVerified.signer.toLowerCase() === agent.toLowerCase(), "merchant_run_close_agent_mismatch");
  assert(Array.isArray(run.settlements) && run.settlements.length === 2, "merchant_run_settlement_count_mismatch");
  const expectedSettlement = [{ cumulative: 10_000n, close: false }, { cumulative: 17_000n, close: true }];
  const settlementResults: Array<{ hash: Hex; block: bigint; cumulative: bigint; close: boolean; gas: bigint }> = [];
  for (let i = 0; i < expectedSettlement.length; i++) {
    const row = jsonObject((run.settlements as unknown[])[i], "merchant_run_settlement_invalid");
    const target = expectedSettlement[i]!;
    assert(evidenceUint(row.cumulativeAmount, "settlement_cumulative") === target.cumulative && row.close === target.close,
      "merchant_run_settlement_plan_mismatch");
    const hash = String(row.transactionHash) as Hex;
    const receipt = await client.getTransactionReceipt({ hash });
    const tx = await client.getTransaction({ hash });
    assert(receipt.status === "success", `merchant_run_settlement_failed:${i}`);
    assert(isAddressEqual(tx.from, merchant) && tx.to !== null && isAddressEqual(tx.to, vaultAddress), "merchant_run_settlement_route_mismatch");
    assert(isAddressEqual(getAddress(String(row.from)), tx.from) && row.to !== null &&
      isAddressEqual(getAddress(String(row.to)), tx.to), "merchant_run_recorded_sender_destination_mismatch");
    const call = decodeFunctionData({ abi: settleLayerVaultAbi, data: tx.input });
    assert(call.functionName === "redeem", "merchant_run_settlement_calldata_mismatch");
    const [callSession, callAmount, callClose, callSig] = call.args;
    assert(String(callSession).toLowerCase() === sessionId.toLowerCase() && callAmount === target.cumulative && callClose === target.close,
      "merchant_run_settlement_arguments_mismatch");
    const digest = hashTypedData({ domain: voucherDomain({ verifyingContract: vaultAddress }), types: voucherTypes,
      primaryType: "Voucher", message: { sessionId, cumulativeAmount: callAmount } });
    const signer = await recoverTypedDataAddress({ domain: voucherDomain({ verifyingContract: vaultAddress }), types: voucherTypes,
      primaryType: "Voucher", message: { sessionId, cumulativeAmount: callAmount }, signature: callSig });
    assert(isAddressEqual(signer, agent), "merchant_run_settlement_voucher_signer_mismatch");
    assert(String(row.signature).toLowerCase() === callSig.toLowerCase(), "merchant_run_settlement_signature_mismatch");
    assert(String(row.status) === receipt.status && evidenceUint(row.blockNumber, "settlement_block") === receipt.blockNumber &&
      evidenceUint(row.gasUsed, "settlement_gas") === receipt.gasUsed &&
      evidenceUint(row.effectiveGasPrice, "settlement_gas_price") === receipt.effectiveGasPrice, "merchant_run_receipt_mismatch");
    assert(evidenceUint(row.nonce, "settlement_nonce") === BigInt(tx.nonce) &&
      evidenceUint(row.gasLimit, "settlement_gas_limit") === tx.gas &&
      String(row.calldata).toLowerCase() === tx.input.toLowerCase(), "merchant_run_transaction_fields_mismatch");
    const logs = receipt.logs.filter((log) => log.address.toLowerCase() === vaultAddress.toLowerCase());
    const decoded = logs.map((log) => decodeEventLog({ abi: settleLayerVaultAbi, data: log.data, topics: log.topics, strict: true }));
    const redeemed = decoded.find((event) => event.eventName === "Redeemed");
    assert(redeemed && BigInt(String((redeemed.args as Record<string, unknown>).cumulativeAmount)) === target.cumulative, "merchant_run_redeemed_event_mismatch");
    if (target.close) {
      const closed = decoded.find((event) => event.eventName === "SessionClosed");
      assert(closed && String((closed.args as Record<string, unknown>).sessionId).toLowerCase() === sessionId.toLowerCase(), "merchant_run_session_closed_event_missing");
    }
    settlementResults.push({ hash, block: receipt.blockNumber, cumulative: target.cumulative, close: target.close, gas: receipt.gasUsed });
  }
  const finalChainSession = await client.readContract({ address: vaultAddress, abi: settleLayerVaultAbi,
    functionName: "getSession", args: [sessionId], blockNumber: settlementResults[1]!.block }) as unknown as Record<string, unknown>;
  assert(Number(finalChainSession.status) === 2 && BigInt(String(finalChainSession.redeemed)) === highest &&
    BigInt(String(finalChainSession.maxAmount)) === cap, "merchant_run_final_onchain_session_mismatch");
  assert(Array.isArray(run.rawReceipts) && run.rawReceipts.length === 2, "merchant_run_raw_receipts_missing");
  for (let i = 0; i < settlementResults.length; i++) {
    const raw = jsonObject((run.rawReceipts as unknown[])[i], "merchant_run_raw_receipt_invalid");
    const actual = settlementResults[i]!;
    const receipt = await client.getTransactionReceipt({ hash: actual.hash });
    assert(String(raw.transactionHash).toLowerCase() === actual.hash.toLowerCase() && evidenceUint(raw.blockNumber, "raw_receipt_block") === actual.block &&
      String(raw.status) === receipt.status && evidenceUint(raw.gasUsed, "raw_receipt_gas") === receipt.gasUsed &&
      evidenceUint(raw.effectiveGasPrice, "raw_receipt_gas_price") === receipt.effectiveGasPrice &&
      String(raw.from).toLowerCase() === merchant.toLowerCase() && String(raw.to).toLowerCase() === vaultAddress.toLowerCase() &&
      Array.isArray(raw.logs) && raw.logs.length === receipt.logs.length,
      "merchant_run_raw_receipt_mismatch");
  }
  assert(Array.isArray(run.historicalAccounting) && run.historicalAccounting.length >= 3, "merchant_run_historical_accounting_missing");
  for (const raw of run.historicalAccounting) {
    const item = jsonObject(raw, "merchant_run_historical_state_invalid");
    const blockNumber = evidenceUint(item.blockNumber, "historical_block");
    const actualSession = await client.readContract({ address: vaultAddress, abi: settleLayerVaultAbi, functionName: "getSession", args: [sessionId], blockNumber });
    const actualMandate = await client.readContract({ address: vaultAddress, abi: settleLayerVaultAbi, functionName: "getMandate", args: [String(session.mandateId) as Hex], blockNumber });
    const s = actualSession as unknown as Record<string, unknown>;
    const m = actualMandate as unknown as Record<string, unknown>;
    assert(evidenceUint(item.redeemed, "historical_redeemed") === BigInt(String(s.redeemed)) &&
      evidenceUint(item.mandateUsed, "historical_mandate_used") === BigInt(String(m.used)), "merchant_run_historical_chain_state_mismatch");
    assert(isAddressEqual(getAddress(String(s.owner)), owner) && isAddressEqual(getAddress(String(s.agent)), agent) &&
      isAddressEqual(getAddress(String(s.merchant)), merchant), "merchant_run_historical_identity_mismatch");
    const balance = async (account: Address) => client.readContract({ address: tokenAddress, abi: erc20ReadAbi,
      functionName: "balanceOf", args: [account], blockNumber });
    const [ownerBalance, agentBalance, merchantBalance, vaultBalance, free, allowance] = await Promise.all([
      balance(owner), balance(agent), balance(merchant), balance(vaultAddress),
      client.readContract({ address: vaultAddress, abi: settleLayerVaultAbi, functionName: "free", args: [owner], blockNumber }),
      client.readContract({ address: tokenAddress, abi: erc20ReadAbi, functionName: "allowance", args: [owner, vaultAddress], blockNumber }),
    ]);
    for (const [key, actual] of Object.entries({ ownerBalance, agentBalance, merchantBalance, vaultBalance, free, allowance })) {
      assert(evidenceUint(item[key], `historical_${key}`) === BigInt(String(actual)), `merchant_run_historical_balance_mismatch:${key}`);
    }
    const outstanding = Number(s.status) === 1 ? BigInt(String(s.maxAmount)) - BigInt(String(s.redeemed)) : 0n;
    assert(BigInt(String(m.used)) === BigInt(String(s.redeemed)) + outstanding, "merchant_run_mandate_conservation_mismatch");
    assert(BigInt(String(vaultBalance)) >= BigInt(String(free)) + outstanding, "merchant_run_vault_solvency_mismatch");
  }
  assert(isAddressEqual(owner, getAddress(String(session.owner))), "merchant_run_owner_mismatch");
  const benchmark = jsonObject(run.benchmark, "merchant_run_benchmark_missing");
  assert(evidenceUint(benchmark.redemptionCount, "benchmark_redemption_count") === 2n && Array.isArray(benchmark.gasUsedPerRedemption) &&
    benchmark.gasUsedPerRedemption.length === 2, "merchant_run_benchmark_count_mismatch");
  settlementResults.forEach((item, index) => assert(evidenceUint((benchmark.gasUsedPerRedemption as unknown[])[index], "benchmark_gas") === item.gas,
    "merchant_run_benchmark_gas_mismatch"));
  assert(Array.isArray(run.serviceRecords) && run.serviceRecords.length === 6, "merchant_run_service_records_missing");
  return { paidRequestCount: 6, settlementCount: 2 };
}

function jsonObject(value: unknown, error: string): JsonObject {
  assert(typeof value === "object" && value !== null && !Array.isArray(value), error);
  return value as JsonObject;
}

export async function verifyTask2Evidence(options: { merchantRunRequired?: boolean; writeReports?: boolean } = {}): Promise<void> {
  currentStage = "deployment and source provenance";
  const chainId = await client.getChainId();
  assert(chainId === 44005, "wrong_live_chain");
  const runtimeCode = await client.getCode({ address: vaultAddress });
  assert(runtimeCode !== undefined, "runtime_code_unavailable");
  assert(keccak256(runtimeCode) === expectedRuntimeHash, "live_runtime_hash_mismatch");
  const deployment = jsonValue(await readJson(resolve(evidenceDir, "deployment.json")));
  const provenance = jsonValue(deployment.sourceProvenance);
  const source = await readFile(resolve(root, "contracts/src/SettleLayerVault.sol"));
  const sourceHash = createHash("sha256").update(source).digest("hex");
  assert(sourceHash === expectedVaultHash && String(provenance.sourceSha256).toLowerCase() === expectedVaultHash, "frozen_source_hash_mismatch");
  assert(provenance.tag === "settlelayer-vault-v0.1.0" && provenance.commit === "ec03c1f185a6d03f0c02e127cb916f6676e014fa", "frozen_tag_provenance_mismatch");

  const artifact = jsonValue(await readJson(resolve(root, "contracts/out/SettleLayerVault.sol/SettleLayerVault.json")));
  assert(Array.isArray(artifact.abi), "artifact_abi_missing");
  const generated = await readFile(resolve(root, "packages/settlelayer-offchain/src/generated/settleLayerVaultAbi.ts"), "utf8");
  const match = generated.match(/export const settleLayerVaultAbi = ([\s\S]*?) as const satisfies Abi;/);
  assert(match, "generated_abi_parse_failed");
  const generatedAbi = JSON.parse(match[1]) as unknown;
  assert(JSON.stringify(generatedAbi) === JSON.stringify(artifact.abi), "generated_abi_does_not_match_artifact");
  assert(generated.includes(expectedVaultHash), "generated_abi_source_hash_mismatch");

  const receiptsEvidence = jsonValue(await readJson(resolve(evidenceDir, "receipts.json")));
  currentStage = "recorded transaction receipts";
  const transactions = receiptsEvidence.transactions;
  assert(Array.isArray(transactions) && transactions.length === 8, "unexpected_evidence_transaction_count");
  const owner = getAddress("0xfb156464412d4FB0b87802c9cfDb5833dd7C648d");
  const agent = getAddress("0xb5Ce19347EB9B51FB8f5CBbED15e7E7Cc9ff27BB");
  const merchant = getAddress("0x6F028ad68C888845B06f70033d7797a186811F77");
  let mandateId: Hex | undefined;
  let sessionId: Hex | undefined;
  let sessionOpenBlock = 0n;
  let redeemedAmount = 0n;
  let totalGas = 0n;
  let totalFee = 0n;
  const generatedTransactions: JsonObject[] = [];

  for (const rawItem of transactions) {
    const item = jsonValue(rawItem);
    const hash = item.transactionHash as Hex;
    const receipt = await client.getTransactionReceipt({ hash });
    const tx = await client.getTransaction({ hash });
    assert(receipt.status === "success", `transaction_failed:${String(item.step)}`);
    assert(receipt.blockNumber === BigInt(item.blockNumber as string), `block_mismatch:${String(item.step)}`);
    assert(receipt.gasUsed === BigInt(item.gasUsed as string), `gas_used_mismatch:${String(item.step)}`);
    assert(receipt.effectiveGasPrice === BigInt(item.effectiveGasPrice as string), `gas_price_mismatch:${String(item.step)}`);
    assert(tx.from.toLowerCase() === String(item.from).toLowerCase(), `sender_mismatch:${String(item.step)}`);
    assert((tx.to?.toLowerCase() ?? null) === (typeof item.to === "string" ? item.to.toLowerCase() : null), `target_mismatch:${String(item.step)}`);
    totalGas += receipt.gasUsed;
    totalFee += receipt.gasUsed * receipt.effectiveGasPrice;

    const events: JsonObject[] = [];
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() === vaultAddress.toLowerCase()) {
        try {
          const decoded = decodeEventLog({ abi: settleLayerVaultAbi, data: log.data, topics: log.topics, strict: true });
          const event = eventArguments(decoded as { eventName: string; args: Record<string, unknown> });
          events.push(event);
          if (event.event === "MandateCreated") mandateId = String(event.mandateId) as Hex;
          if (event.event === "SessionOpened") {
            sessionId = String(event.sessionId) as Hex;
            mandateId = String(event.mandateId) as Hex;
            sessionOpenBlock = receipt.blockNumber;
          }
          if (event.event === "Redeemed") redeemedAmount = BigInt(String(event.cumulativeAmount));
        } catch {
          // Ignore vault logs that are not represented by the frozen ABI only if none are expected.
          throw new Error(`unrecognized_vault_log:${String(item.step)}`);
        }
      } else if (log.address.toLowerCase() === tokenAddress.toLowerCase()) {
        try {
          const decoded = decodeEventLog({ abi: tokenEventAbi, data: log.data, topics: log.topics, strict: true });
          events.push(eventArguments(decoded as { eventName: string; args: Record<string, unknown> }));
        } catch {
          // Other tUSD8 events do not affect the Task 2 accounting evidence.
        }
      }
    }

    const existing = item.decodedEvents;
    const expectedEvents = existing === undefined || existing === null ? [] : Array.isArray(existing) ? existing : [existing];
    for (const expectedRaw of expectedEvents) {
      const expected = jsonValue(expectedRaw);
      const found = events.find((actual) => actual.event === expected.event &&
        Object.entries(expected).every(([key, value]) => scalar(actual[key]) === scalar(value)));
      assert(found, `event_evidence_mismatch:${String(item.step)}:${String(expected.event)}`);
    }
    generatedTransactions.push({ step: item.step, transactionHash: hash, status: receipt.status,
      blockNumber: receipt.blockNumber.toString(), gasUsed: receipt.gasUsed.toString(),
      effectiveGasPrice: receipt.effectiveGasPrice.toString(), feeWei: (receipt.gasUsed * receipt.effectiveGasPrice).toString(),
      events });
  }

  assert(transactions.filter((item) => jsonValue(item).step === "initialApproval" || jsonValue(item).step === "repeatedApproval").length === 2,
    "redundant_approval_evidence_missing");
  assert(totalGas.toString() === String(receiptsEvidence.totalGasUsed), "total_gas_mismatch");
  assert(totalFee.toString() === String(receiptsEvidence.totalNetworkFeeWei), "total_fee_mismatch");
  assert(mandateId && sessionId, "session_or_mandate_event_missing");

  currentStage = "redemption calldata and voucher";
  const redemptionItem = transactions.map(jsonValue).find((item) => item.step === "redemption");
  assert(redemptionItem, "redemption_evidence_missing");
  const redemptionTx = await client.getTransaction({ hash: redemptionItem.transactionHash as Hex });
  const decodedCall = decodeFunctionData({ abi: settleLayerVaultAbi, data: redemptionTx.input });
  assert(decodedCall.functionName === "redeem", "redemption_calldata_mismatch");
  const [calldataSession, cumulative, close, signature] = decodedCall.args;
  assert(calldataSession.toLowerCase() === sessionId.toLowerCase() && cumulative === redeemedAmount && close === true,
    "redemption_parameters_mismatch");
  const digest = hashTypedData({ domain: voucherDomain({ verifyingContract: vaultAddress }), types: voucherTypes,
    primaryType: "Voucher", message: { sessionId, cumulativeAmount: cumulative } });
  const storedVoucher = jsonValue(receiptsEvidence.voucher);
  assert(digest.toLowerCase() === String(storedVoucher.digest).toLowerCase(), "voucher_digest_evidence_mismatch");
  const recovered = await recoverTypedDataAddress({ domain: voucherDomain({ verifyingContract: vaultAddress }),
    types: voucherTypes, primaryType: "Voucher", message: { sessionId, cumulativeAmount: cumulative }, signature });
  assert(isAddressEqual(recovered, agent) && isAddressEqual(recovered, getAddress(String(storedVoucher.recoveredSigner))), "voucher_signer_mismatch");
  const onchainDigest = await client.readContract({ address: vaultAddress, abi: settleLayerVaultAbi,
    functionName: "voucherDigest", args: [sessionId, cumulative], blockNumber: BigInt(redemptionItem.blockNumber as string) });
  assert(onchainDigest.toLowerCase() === digest.toLowerCase(), "onchain_voucher_digest_mismatch");

  currentStage = "historical balance and accounting reconstruction";
  const historical = jsonValue(await readJson(resolve(evidenceDir, "historical-states.json")));
  let stateCount = 0;
  for (const step of Object.values(historical)) {
    const statePair = jsonValue(step);
    for (const phase of ["before", "after"] as const) {
      const expected = jsonValue(statePair[phase]);
      const blockNumber = BigInt(String(expected.block));
      const [ownerBalance, agentBalance, merchantBalance, vaultBalance, free, allowance] = await Promise.all([
        client.readContract({ address: tokenAddress, abi: erc20ReadAbi, functionName: "balanceOf", args: [owner], blockNumber }),
        client.readContract({ address: tokenAddress, abi: erc20ReadAbi, functionName: "balanceOf", args: [agent], blockNumber }),
        client.readContract({ address: tokenAddress, abi: erc20ReadAbi, functionName: "balanceOf", args: [merchant], blockNumber }),
        client.readContract({ address: tokenAddress, abi: erc20ReadAbi, functionName: "balanceOf", args: [vaultAddress], blockNumber }),
        client.readContract({ address: vaultAddress, abi: settleLayerVaultAbi, functionName: "free", args: [owner], blockNumber }),
        client.readContract({ address: tokenAddress, abi: erc20ReadAbi, functionName: "allowance", args: [owner, vaultAddress], blockNumber }),
      ]);
      const actual = { ownerWallet: ownerBalance, agentWallet: agentBalance, merchantWallet: merchantBalance,
        vaultBalance, ownerFree: free, ownerAllowance: allowance };
      for (const [key, value] of Object.entries(actual)) {
        assert(BigInt(String(expected[key])) === value, `historical_balance_mismatch:${key}:${String(expected.block)}`);
      }
      if (blockNumber >= sessionOpenBlock) {
        const session = await client.readContract({ address: vaultAddress, abi: settleLayerVaultAbi,
          functionName: "getSession", args: [sessionId], blockNumber });
        const mandate = await client.readContract({ address: vaultAddress, abi: settleLayerVaultAbi,
          functionName: "getMandate", args: [mandateId], blockNumber });
        const onchainSession = session as unknown as { maxAmount: bigint; redeemed: bigint; status: number; owner: Address; agent: Address; merchant: Address; mandateId: Hex };
        const onchainMandate = mandate as unknown as { used: bigint; owner: Address; agent: Address; merchant: Address };
        assert(isAddressEqual(onchainSession.owner, owner) && isAddressEqual(onchainSession.agent, agent) && isAddressEqual(onchainSession.merchant, merchant), "historical_session_snapshot_mismatch");
        assert(String(onchainSession.mandateId).toLowerCase() === mandateId.toLowerCase(), "historical_session_mandate_mismatch");
        const outstanding = onchainSession.status === 1 ? onchainSession.maxAmount - onchainSession.redeemed : 0n;
        const expectedUsed = onchainSession.redeemed + outstanding;
        assert(onchainMandate.used === expectedUsed, `historical_mandate_accounting_mismatch:${String(expected.block)}`);
        assert(BigInt(String(expected.vaultBalance)) >= BigInt(String(expected.ownerFree)) + outstanding, "historical_vault_solvency_mismatch");
      }
      stateCount++;
    }
  }

  const report: Record<string, unknown> = {
    chainId, transactionCount: transactions.length, successfulTransactions: transactions.length,
    totalGasUsed: totalGas.toString(), totalNetworkFeeWei: totalFee.toString(),
    redundantApprovalsPreserved: true, voucherSignatureVerified: true, historicalStatesVerified: stateCount,
    frozenSourceSha256: sourceHash, artifactAbiEntries: (artifact.abi as unknown[]).length,
    expectedRuntimeHash,
    runtimeVerificationWording: "runtime bytecode reproduced and matched on a local fork; explorer source verification unavailable",
    status: "PASS",
  };
  currentStage = "optional merchant signed-close evidence";
  const merchantRunVerified = await verifyMerchantRunIfPresent(options.merchantRunRequired ?? false);
  report.merchantRunVerified = merchantRunVerified;
  if (options.writeReports !== false) await writeFile(resolve(evidenceDir, "decoded-events.generated.json"), JSON.stringify({ provenance: {
    source: "evidence/receipts.json transaction hashes fetched directly from Aevum RPC",
    vaultAbi: "contracts/out/SettleLayerVault.sol/SettleLayerVault.json",
    tokenEventAbi: "ERC-20 Transfer and Approval event signatures",
    generatedAt: new Date().toISOString(),
  }, transactions: generatedTransactions }, null, 2) + "\n", "utf8");
  if (options.writeReports !== false) await writeFile(resolve(evidenceDir, "verification-report.json"), JSON.stringify({
    ...report,
    branch: execFileSync("git", ["branch", "--show-current"], { cwd: root, encoding: "utf8" }).trim(),
    baseline: "eec8ce51b6e3862b89c207cb3fa5f99c11c74058",
    frozenTag: "settlelayer-vault-v0.1.0",
    frozenCommit: "ec03c1f185a6d03f0c02e127cb916f6676e014fa",
    changes: ["Added RPC-redecoded event output; preserved original manually reviewed receipts and redundant approval records."],
  }, null, 2) + "\n", "utf8");
  process.stdout.write(`Evidence verification PASS: ${transactions.length} Task 2 receipts, ${stateCount} Task 2 historical snapshots, ${totalGas} Task 2 gas; merchant run ${merchantRunVerified ? "independently verified" : "not requested"}.\n`);
}
