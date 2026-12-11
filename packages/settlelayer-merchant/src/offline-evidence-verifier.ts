import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { decodeFunctionData, isAddressEqual, type Address, type Hex, createPublicClient, http } from "viem";
import { recoverVoucherSigner, settleLayerVaultAbi } from "@settlelayer/offchain";
import { verifySettlementEvents } from "../../settlelayer-agent/src/verifier.js";
import { ATTEMPT_1, Attempt1ReconciliationSchema, validateAttempt1ReconciliationAccounting } from "../../settlelayer-agent/src/attempt-1-reconciliation.js";
import { RunArtifactSchema } from "../../settlelayer-agent/src/index.js";
import { verifySignedCloseEvidence } from "./evidence-verifier.js";
import { aevumTestnet } from "./chain.js";

type Json = Record<string, any>;
const root = resolve(import.meta.dirname, "../../..");
const vault = "0xe04fc3639b0c0f4f30ea87237d82d9389bc6be13" as Address;

function assert(value: unknown, code: string): asserts value {
  if (!value) throw new Error(code);
}
function object(value: unknown, code: string): Json {
  assert(typeof value === "object" && value !== null && !Array.isArray(value), code);
  return value as Json;
}
function uint(value: unknown, code: string): bigint {
  const text = String(value);
  assert(/^(0|[1-9][0-9]*)$/.test(text), code);
  return BigInt(text);
}
async function readJson(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8");
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as unknown;
}

/**
 * Checks the self-contained Task 3 receipt package without making RPC calls or
 * changing any evidence files. This establishes internal receipt consistency,
 * not independent chain inclusion/finality.
 */
export async function verifyOfflineTask3Evidence(path = resolve(root, "evidence/merchant-run.json")) {
  const run = object(JSON.parse(await readFile(path, "utf8")), "offline_task3_shape_invalid");
  assert(run.version === 1 && run.chainId === 44005, "offline_task3_chain_or_version_invalid");
  assert(isAddressEqual(run.vaultAddress, vault), "offline_task3_vault_invalid");
  const session = object(run.session, "offline_task3_session_missing");
  const sessionId = String(session.sessionId) as Hex;
  const agent = String(session.agent) as Address;
  const merchant = String(run.merchantAddress) as Address;
  assert(uint(session.maxAmount, "offline_task3_reservation_invalid") === 20_000n &&
    uint(session.highestAccepted, "offline_task3_accepted_amount_invalid") === 17_000n &&
    uint(session.redeemed, "offline_task3_redeemed_amount_invalid") === 17_000n &&
    uint(session.unusedReservation, "offline_task3_unused_amount_invalid") === 3_000n && session.status === "closed",
  "offline_task3_final_accounting_invalid");

  const expectedPrices = [2_000n, 5_000n, 3_000n, 2_000n, 2_000n, 3_000n];
  assert(Array.isArray(run.paidRequests) && run.paidRequests.length === expectedPrices.length, "offline_task3_paid_request_count_invalid");
  let cumulative = 0n;
  for (let i = 0; i < expectedPrices.length; i++) {
    const row = object(run.paidRequests[i], "offline_task3_paid_request_invalid");
    cumulative += expectedPrices[i]!;
    assert(row.sessionId.toLowerCase() === sessionId.toLowerCase() &&
      uint(row.price, "offline_task3_price_invalid") === expectedPrices[i] &&
      uint(row.cumulativeAmount, "offline_task3_cumulative_invalid") === cumulative &&
      row.requestId === row.serviceResponse?.requestId && row.digest === row.serviceResponse?.voucherDigest,
    "offline_task3_paid_request_binding_invalid");
    const signer = await recoverVoucherSigner({ verifyingContract: vault },
      { sessionId, cumulativeAmount: cumulative }, String(row.signature) as Hex);
    assert(isAddressEqual(signer, agent), "offline_task3_voucher_signer_invalid");
  }
  assert(cumulative === 17_000n, "offline_task3_paid_total_invalid");
  await verifySignedCloseEvidence(run);

  assert(Array.isArray(run.settlements) && run.settlements.length === 2 && Array.isArray(run.rawReceipts) && run.rawReceipts.length === 2,
    "offline_task3_settlement_receipts_missing");
  const lifecycle = [
    { cumulative: 10_000n, close: false, gas: 74_437n, payment: 10_000n },
    { cumulative: 17_000n, close: true, gas: 109_144n, payment: 7_000n },
  ];
  let totalGas = 0n;
  for (let i = 0; i < lifecycle.length; i++) {
    const expected = lifecycle[i]!;
    const settlement = object(run.settlements[i], "offline_task3_settlement_invalid");
    const receipt = object(run.rawReceipts[i], "offline_task3_raw_receipt_invalid");
    const txHash = String(settlement.transactionHash).toLowerCase();
    const settlementSig = String(settlement.signature).toLowerCase();
    assert(String(receipt.transactionHash).toLowerCase() === txHash && receipt.status === "success" &&
      uint(receipt.gasUsed, "offline_task3_receipt_gas_invalid") === expected.gas &&
      uint(settlement.gasUsed, "offline_task3_settlement_gas_invalid") === expected.gas &&
      uint(settlement.cumulativeAmount, "offline_task3_settlement_amount_invalid") === expected.cumulative &&
      settlement.close === expected.close && isAddressEqual(receipt.from, merchant) && isAddressEqual(receipt.to, vault) &&
      isAddressEqual(settlement.from, merchant) && isAddressEqual(settlement.to, vault),
    "offline_task3_receipt_binding_invalid");
    const decoded = decodeFunctionData({ abi: settleLayerVaultAbi, data: String(settlement.calldata) as Hex });
    assert(decoded.functionName === "redeem", "offline_task3_redemption_calldata_invalid");
    const [callSession, amount, close, signature] = decoded.args;
    assert(callSession.toLowerCase() === sessionId.toLowerCase() && amount === expected.cumulative && close === expected.close &&
      signature.toLowerCase() === settlementSig, "offline_task3_redemption_arguments_invalid");
    const events = verifySettlementEvents({ logs: receipt.logs as never, vault, merchant, sessionId, expected: {
      kind: i === 0 ? "checkpoint" : "redemption", closeStatus: expected.close ? "closed" : "open",
      cumulativeRedeemedAmount: expected.cumulative.toString(), incrementalPayment: expected.payment.toString(),
      releasedCollateral: expected.close ? "3000" : "0",
    } });
    assert(events.cumulativeRedeemed === expected.cumulative && events.released === (expected.close ? 3_000n : 0n),
      "offline_task3_event_accounting_invalid");
    totalGas += expected.gas;
  }
  const benchmark = object(run.benchmark, "offline_task3_benchmark_missing");
  assert(uint(benchmark.redemptionCount, "offline_task3_benchmark_count_invalid") === 2n &&
    Array.isArray(benchmark.gasUsedPerRedemption) && benchmark.gasUsedPerRedemption.map(String).join(",") === "74437,109144" &&
    benchmark.gasUsedPerRedemption.reduce((sum: bigint, gas: unknown) => sum + uint(gas, "offline_task3_benchmark_gas_invalid"), 0n) === totalGas,
  "offline_task3_benchmark_mismatch");

  const directTransferSummary = await readJson(resolve(root, "evidence/benchmark/direct-transfers-summary.json"));
  const transfers = directTransferSummary;
  assert(Array.isArray(transfers) && transfers.length === 6 && transfers.every((row) => row.Status === "0x1" && row.GasUsed === 45_271),
    "offline_task2_benchmark_receipts_invalid");
  for (const row of transfers as Json[]) {
    const receipt = object(await readJson(resolve(root, "evidence/benchmark", String(row.File))), "offline_task2_receipt_invalid");
    assert(String(receipt.transactionHash).toLowerCase() === String(row.Transaction).toLowerCase() &&
      receipt.status === row.Status && BigInt(String(receipt.gasUsed)) === BigInt(row.GasUsed),
    "offline_task2_receipt_summary_mismatch");
  }
  const task2Gas = transfers.reduce((sum, row) => sum + Number(row.GasUsed), 0);
  assert(task2Gas === 271_626, "offline_task2_benchmark_total_invalid");

  const attempt1 = await verifyAttempt1OriginalAndReconciliation();

  return { task3: { receipts: 2, lifecycleGasUsed: totalGas.toString(), checkpointGasUsed: "74437", closingRedemptionGasUsed: "109144",
    classification: "settlement-only redemption gas", accounting: "10000 checkpoint + 7000 closing redemption; 3000 unused reservation returned on close",
    setupAndSettlementGas: { value: "662346", status: "previously reported; not independently verified because local Task 3 setup receipts are unavailable" },
    reductionVsTask2DirectTransfersPercent: "32.41" },
  task2: { scope: "six direct tUSD8 transfers", receipts: transfers.length, gasUsed: String(task2Gas) },
  attempt1,
  verificationBoundary: "Signatures, calldata, raw receipt fields, and decoded logs are internally consistent. Offline evidence cannot independently authenticate chain inclusion or finality." };
}

const attempt1ArtifactDefault = resolve(root, "evidence/attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json");
const attempt1ReconciliationDefault = resolve(root, "evidence/attempts/attempt-1-reconciliation.json");

export async function verifyAttempt1OriginalAndReconciliation(input: { artifactPath?: string; reconciliationPath?: string } = {}) {
  const artifactBytes = await readFile(input.artifactPath ?? attempt1ArtifactDefault);
  const artifactSha256 = createHash("sha256").update(artifactBytes).digest("hex").toUpperCase();
  assert(artifactSha256 === ATTEMPT_1.artifactSha256, "attempt_1_original_artifact_hash_mismatch");
  const artifact = RunArtifactSchema.parse(JSON.parse(artifactBytes.toString("utf8")));
  assert(artifact.lifecycleStatus === "failed" && artifact.session?.sessionId.toLowerCase() === ATTEMPT_1.sessionId.toLowerCase() &&
    artifact.budget.acceptedSpend === ATTEMPT_1.highestAccepted.toString(), "attempt_1_original_artifact_classification_mismatch");
  const reconciliation = Attempt1ReconciliationSchema.parse(await readJson(input.reconciliationPath ?? attempt1ReconciliationDefault));
  assert(reconciliation.originalArtifactSha256 === artifactSha256, "attempt_1_reconciliation_artifact_hash_mismatch");
  validateAttempt1ReconciliationAccounting(reconciliation);
  return { originalArtifactSha256: artifactSha256, reconciliationAttestedArtifactSha256: reconciliation.originalArtifactSha256,
    status: reconciliation.status, checkpointGasUsed: reconciliation.checkpointReceipts[0]!.gasUsed,
    releaseGasUsed: reconciliation.releaseReceipt?.gasUsed ?? null, feesWei: reconciliation.accounting.feesWei,
    reservation: reconciliation.accounting.reservation, redeemed: reconciliation.accounting.redeemed,
    releasedCollateral: reconciliation.accounting.releasedCollateral, remainingReserved: reconciliation.accounting.remainingReserved };
}

/** Verify the four Task 3 setup transactions against their actual RPC receipts. */
export async function verifyTask3SetupReceiptsLive(rpcUrl = "https://rpc-test.qday.info") {
  const readme = await readFile(resolve(root, "README.md"), "utf8");
  const section = readme.match(/Live merchant session:[\s\S]*?### Measured settlement costs/);
  assert(section, "task3_setup_transaction_manifest_missing");
  const lines = [...section[0].matchAll(/^\| (Token approval|Deposit|Mandate creation|Session opening|Checkpoint redemption|Final redemption) \| `(0x[0-9a-fA-F]{64})` \|$/gm)];
  assert(lines.length === 6, "task3_setup_transaction_manifest_incomplete");
  const hashes = lines.map((match) => match[2] as Hex);
  const run = JSON.parse(await readFile(resolve(root, "evidence/merchant-run.json"), "utf8")) as Json;
  const lifecycleHashes = (run.settlements as Json[]).map((item) => String(item.transactionHash).toLowerCase());
  assert(hashes[4]!.toLowerCase() === lifecycleHashes[0] && hashes[5]!.toLowerCase() === lifecycleHashes[1], "task3_setup_manifest_settlement_mismatch");
  const client = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(rpcUrl, { timeout: 20_000, retryCount: 1 }) });
  assert(await client.getChainId() === 44005, "task3_setup_receipt_wrong_chain");
  const owner = String(run.session.owner).toLowerCase();
  const merchant = String(run.merchantAddress).toLowerCase();
  const token = String(run.tokenAddress).toLowerCase();
  const vaultAddress = String(run.vaultAddress).toLowerCase();
  const results: Array<{ operation: string; transactionHash: string; gasUsed: string; blockNumber: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const operation = String(lines[i]![1]);
    const hash = hashes[i]!;
    const [receipt, transaction] = await Promise.all([client.getTransactionReceipt({ hash }), client.getTransaction({ hash })]);
    const expectedTo = operation === "Token approval" ? token : vaultAddress;
    const expectedFrom = i < 3 ? owner : i === 3 ? String(run.session.agent).toLowerCase() : merchant;
    assert(receipt.status === "success" && receipt.transactionHash.toLowerCase() === hash.toLowerCase() &&
      transaction.from.toLowerCase() === expectedFrom && transaction.to?.toLowerCase() === expectedTo,
    `task3_setup_receipt_mismatch:${i}`);
    if (i > 0) assert(receipt.blockNumber > BigInt(results[i - 1]!.blockNumber ?? "0"), "task3_setup_receipt_order_invalid");
    results.push({ operation, transactionHash: hash, gasUsed: receipt.gasUsed.toString(), blockNumber: receipt.blockNumber.toString() });
  }
  const setupGas = results.slice(0, 4).reduce((sum, item) => sum + BigInt(item.gasUsed), 0n);
  const settlementGas = results.slice(4).reduce((sum, item) => sum + BigInt(item.gasUsed), 0n);
  const totalGas = setupGas + settlementGas;
  assert(settlementGas === 183_581n && totalGas === 662_346n, "task3_setup_benchmark_total_mismatch");
  return { setupReceipts: results.slice(0, 4), setupGasUsed: setupGas.toString(), settlementGasUsed: settlementGas.toString(),
    totalSetupAndSettlementGasUsed: totalGas.toString(), independentlyVerifiedFromRpc: true };
}
