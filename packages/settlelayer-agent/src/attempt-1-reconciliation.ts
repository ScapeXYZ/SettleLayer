import { createHash, randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAddress, http, createPublicClient, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { recoverCloseRequestSigner, recoverVoucherSigner, signCloseRequest, type CloseRequest } from "@settlelayer/offchain";
import { aevumTestnet, readOnchainMandate, readOnchainSession, verifyDeployment } from "@settlelayer/merchant/src/chain.js";
import type { MerchantConfig } from "@settlelayer/merchant/src/config.js";
import { settleLayerVaultAbi } from "@settlelayer/offchain";
import { z } from "zod";
import { assertCredentialIsolation, accountFromAgentPrivateKey } from "./runner.js";
import { AttemptIndexSchema, RunArtifactSchema } from "./index.js";

export const ATTEMPT_1 = {
  sessionId: `0x083dfce8b8a5367ce333c529ebc0678828fa1189f3264048005ac6ac7de966f0` as Hex,
  reservation: 20_000n, highestAccepted: 10_000n, redeemed: 10_000n, remainingCollateral: 10_000n,
  claimDeadline: 1_796_851_386n, artifactSha256: "E4AEFAE0FFC0E78E50C6F80DB27E33CF48D484C54A50D4119BDD1756729D7667",
  checkpointTransactionHash: "0xf018fa49b1c85e08914cff0384205b51c5476648431cbe0297eaec8c5e2cf0fa" as Hex,
  releaseTransactionHash: "0xf7aa7141c7070fcfff73072de03f0ee408f78752e9a2dbc3b197de64ed4b2e4a" as Hex,
} as const;
const vaultFreeBalanceAbi = parseAbi(["function free(address owner) view returns (uint256)"]);

export function sanitizeReconciliationDiagnostic(detail: string): string {
  return detail
    .replace(/-----BEGIN [^-]+ PRIVATE KEY-----[\s\S]*?-----END [^-]+ PRIVATE KEY-----/gi, "[redacted]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, "[redacted]")
    .replace(/\b(API[_-]?KEY|PRIVATE[_-]?KEY|AUTHORIZATION|ACCESS[_-]?TOKEN|PASSWORD|SECRET)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/https?:\/\/[^\s"']+/gi, "[url]")
    .replace(/0x[\da-fA-F]{64,}/g, "[redacted-hex]")
    .slice(0, 700);
}

export function formatReconciliationFailure(stage: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : "unknown_error";
  return new Error(`attempt_1_capture_failed stage=${stage} detail=${sanitizeReconciliationDiagnostic(detail)}`);
}

const SnapshotSchema = z.object({ observedAt: z.string().datetime(), blockNumber: z.string().regex(/^\d+$/), chainTimestamp: z.string().regex(/^\d+$/),
  onchainStatus: z.number().int(), owner: z.string().regex(/^0x[\da-fA-F]{40}$/), agent: z.string().regex(/^0x[\da-fA-F]{40}$/), merchant: z.string().regex(/^0x[\da-fA-F]{40}$/),
  mandateId: z.string().regex(/^0x[\da-fA-F]{64}$/), reservation: z.string().regex(/^\d+$/), redeemed: z.string().regex(/^\d+$/),
  ownerFreeBalance: z.string().regex(/^\d+$/), mandateUsed: z.string().regex(/^\d+$/),
  claimDeadline: z.string().regex(/^\d+$/), remainingReserved: z.string().regex(/^\d+$/), merchantStatus: z.string().nullable(), merchantHighestAccepted: z.string().regex(/^\d+$/),
  merchantBroadcastEnabled: z.boolean().nullable(), pendingSettlementCount: z.number().int().min(0).nullable() }).strict();
const TxEvidenceSchema = z.object({ transactionHash: z.string().regex(/^0x[\da-fA-F]{64}$/), blockNumber: z.string().regex(/^\d+$/),
  from: z.string().regex(/^0x[\da-fA-F]{40}$/), gasUsed: z.string().regex(/^\d+$/), effectiveGasPrice: z.string().regex(/^\d+$/),
  cumulativeRedeemed: z.string().regex(/^\d+$/), incrementalPayment: z.string().regex(/^\d+$/), releasedCollateral: z.string().regex(/^\d+$/),
  transactionType: z.enum(["legacy", "eip2930", "eip1559", "eip4844", "eip7702"]), kind: z.enum(["checkpoint", "redemption", "release"]) }).strict();
export const Attempt1ReconciliationSchema = z.object({ schemaVersion: z.literal("1.0.0"), sessionId: z.literal(ATTEMPT_1.sessionId),
  originalArtifactPath: z.literal("evidence/attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json"),
  originalArtifactSha256: z.literal(ATTEMPT_1.artifactSha256), status: z.enum(["close_authorized", "close_accepted_pending_settlement", "completed", "completed_release_first"]),
  authenticatedCloseStatus: z.enum(["accepted", "not_established_after_onchain_closure"]),
  before: SnapshotSchema, closeRequest: z.object({ requestId: z.string().regex(/^0x[\da-fA-F]{64}$/), finalCumulativeAmount: z.literal("10000"),
    expiresAt: z.string().regex(/^\d+$/), signature: z.string().regex(/^0x[\da-fA-F]{130}$/),
    httpStatus: z.number().int().min(100).max(599).nullable(), response: z.string().max(2000).nullable() }).strict().nullable(),
  after: SnapshotSchema, checkpointReceipts: z.array(TxEvidenceSchema).max(20), releaseReceipt: TxEvidenceSchema.nullable(),
  pendingCollateralRelease: z.boolean(),
  accounting: z.object({ reservation: z.literal("20000"), highestAccepted: z.literal("10000"), redeemed: z.literal("10000"),
    remainingReserved: z.enum(["0", "10000"]), releasedCollateral: z.enum(["0", "10000"]), feesWei: z.string().regex(/^\d+$/) }).strict(), ownerReleaseExecuted: z.boolean(),
}).strict().superRefine((value, ctx) => {
  if ((value.status === "completed" || value.status === "completed_release_first") && (!value.releaseReceipt || value.releaseReceipt.kind !== "release" || value.releaseReceipt.releasedCollateral !== "10000" || !value.ownerReleaseExecuted)) {
    ctx.addIssue({ code: "custom", path: ["releaseReceipt"], message: "completed reconciliation requires a verified 10000-unit release receipt" });
  }
  if ((value.authenticatedCloseStatus === "accepted") !== (value.closeRequest !== null)) {
    ctx.addIssue({ code: "custom", path: ["closeRequest"], message: "authenticated close status and signed request evidence must agree" });
  }
  if ((value.status === "completed_release_first") !== (value.authenticatedCloseStatus === "not_established_after_onchain_closure")) {
    ctx.addIssue({ code: "custom", path: ["authenticatedCloseStatus"], message: "release-first completion must explicitly preserve absent close authorization" });
  }
  if (BigInt(value.accounting.reservation) !== BigInt(value.accounting.redeemed) + BigInt(value.accounting.releasedCollateral) + BigInt(value.accounting.remainingReserved)) {
    ctx.addIssue({ code: "custom", path: ["accounting"], message: "reservation must reconcile redeemed, released, and remaining reserved amounts" });
  }
  if ((value.releaseReceipt !== null) !== value.ownerReleaseExecuted) ctx.addIssue({ code: "custom", path: ["ownerReleaseExecuted"], message: "manual release receipt and execution flag must agree" });
  if ((value.status === "completed" && value.pendingCollateralRelease) ||
      (value.status === "close_accepted_pending_settlement" && !value.pendingCollateralRelease)) {
    ctx.addIssue({ code: "custom", path: ["pendingCollateralRelease"], message: "collateral pending state must match reconciliation completion" });
  }
});
export type Attempt1Reconciliation = z.infer<typeof Attempt1ReconciliationSchema>;

export function validateAttempt1ReconciliationAccounting(input: Attempt1Reconciliation): void {
  const record = Attempt1ReconciliationSchema.parse(input);
  const checkpointPayment = record.checkpointReceipts.reduce((sum, receipt) => sum + BigInt(receipt.incrementalPayment), 0n);
  const fees = [...record.checkpointReceipts, ...(record.releaseReceipt ? [record.releaseReceipt] : [])]
    .reduce((sum, receipt) => sum + BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice), 0n);
  if (checkpointPayment !== ATTEMPT_1.redeemed || record.checkpointReceipts.at(-1)?.cumulativeRedeemed !== "10000" ||
      record.accounting.feesWei !== fees.toString() || record.before.redeemed !== "10000" || record.before.merchantHighestAccepted !== "10000" ||
      record.after.reservation !== "20000" || record.after.redeemed !== "10000" || record.after.merchantHighestAccepted !== "10000" ||
      record.after.ownerFreeBalance !== (record.releaseReceipt ? "10000" : "0") || record.after.mandateUsed !== (record.releaseReceipt ? "10000" : "20000") ||
      record.accounting.reservation !== (BigInt(record.accounting.redeemed) + BigInt(record.accounting.releasedCollateral) + BigInt(record.accounting.remainingReserved)).toString() ||
      record.after.remainingReserved !== record.accounting.remainingReserved) {
    throw new Error("attempt_1_reconciliation_accounting_mismatch");
  }
  if (record.releaseReceipt && (record.releaseReceipt.from.toLowerCase() !== record.before.owner.toLowerCase() ||
      record.releaseReceipt.kind !== "release" || record.releaseReceipt.releasedCollateral !== "10000")) {
    throw new Error("attempt_1_manual_release_accounting_mismatch");
  }
  if ((record.releaseReceipt?.releasedCollateral ?? "0") !== record.accounting.releasedCollateral ||
      (record.releaseReceipt === null) !== (record.accounting.releasedCollateral === "0")) {
    throw new Error("attempt_1_released_collateral_accounting_mismatch");
  }
  if (record.checkpointReceipts.length !== 1 || record.checkpointReceipts[0]?.transactionHash.toLowerCase() !== ATTEMPT_1.checkpointTransactionHash.toLowerCase() ||
      (record.releaseReceipt && record.releaseReceipt.transactionHash.toLowerCase() !== ATTEMPT_1.releaseTransactionHash.toLowerCase())) {
    throw new Error("attempt_1_expected_checkpoint_or_release_receipt_missing");
  }
  if ((record.status === "completed" || record.status === "completed_release_first") && (record.after.onchainStatus !== 2 || BigInt(record.after.chainTimestamp) <= BigInt(record.after.claimDeadline))) {
    throw new Error("attempt_1_release_not_strictly_after_deadline");
  }
}

export function validateAttempt1Snapshot(snapshot: z.infer<typeof SnapshotSchema>): void {
  if (snapshot.reservation !== ATTEMPT_1.reservation.toString() || snapshot.merchantHighestAccepted !== ATTEMPT_1.highestAccepted.toString() ||
      snapshot.redeemed !== ATTEMPT_1.redeemed.toString() || snapshot.onchainStatus !== 1 || snapshot.merchantStatus !== "open" || snapshot.remainingReserved !== "10000" ||
      BigInt(snapshot.merchantHighestAccepted) < BigInt(snapshot.redeemed) || snapshot.pendingSettlementCount !== 0) {
    throw new Error("attempt_1_session_state_changed_or_pending_settlement");
  }
}

async function textBody(response: Response): Promise<string> {
  const body = await response.text(); if (body.length > 2000) throw new Error("merchant_response_exceeds_evidence_bound"); return body;
}

async function replaceReconciliation(path: string, data: Attempt1Reconciliation): Promise<void> {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temp, JSON.stringify(data, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
  await rename(temp, path);
}

export async function executeAttempt1Reconciliation(input: { authorize: boolean; artifactPath: string; outputPath: string;
  merchantUrl: string; rpcUrl: string; vault: Address; token: Address; expectedVaultRuntimeHash: Hex; agentPrivateKey: string; fetchImpl?: typeof fetch }): Promise<Attempt1Reconciliation> {
  if (!input.authorize) throw new Error("explicit_attempt_1_reconciliation_authorization_required");
  assertCredentialIsolation(process.env);
  try { await readFile(input.outputPath); throw new Error("attempt_1_reconciliation_addendum_already_exists"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const artifactBytes = await readFile(input.artifactPath);
  const artifactHash = createHash("sha256").update(artifactBytes).digest("hex").toUpperCase();
  if (artifactHash !== ATTEMPT_1.artifactSha256) throw new Error("attempt_1_original_artifact_hash_mismatch");
  const artifact = RunArtifactSchema.parse(JSON.parse(artifactBytes.toString("utf8")));
  if (!artifact.session || artifact.session.sessionId.toLowerCase() !== ATTEMPT_1.sessionId.toLowerCase() || artifact.lifecycleStatus !== "failed") {
    throw new Error("attempt_1_original_failed_classification_or_session_changed");
  }
  const indexPath = join(dirname(dirname(dirname(input.artifactPath))), "attempts-index.json");
  const index = AttemptIndexSchema.parse(JSON.parse(await readFile(indexPath, "utf8")));
  const attempt = index.attempts.find((row) => row.attemptId === artifact.metadata.attemptId);
  if (!attempt || attempt.status !== "failed") throw new Error("attempt_1_original_index_classification_changed");
  const key = input.agentPrivateKey;
  if (!/^0x[\da-fA-F]{64}$/.test(key)) throw new Error("agent_signing_key_invalid");
  const agent = accountFromAgentPrivateKey(key);
  const authorizedPayments = [...artifact.evidence.map((item) => ({ cumulativeAmount: item.cumulativeAmount, price: item.price, voucherSignature: item.voucherSignature })),
    ...artifact.financialObligations.map((item) => ({ cumulativeAmount: item.cumulativeAmount, price: item.price, voucherSignature: item.voucherSignature }))];
  let authorizedCumulative = 0n;
  for (const payment of authorizedPayments.sort((a, b) => BigInt(a.cumulativeAmount) < BigInt(b.cumulativeAmount) ? -1 : 1)) {
    authorizedCumulative += BigInt(payment.price);
    if (authorizedCumulative.toString() !== payment.cumulativeAmount) throw new Error("attempt_1_payment_evidence_cumulative_mismatch");
    const signer = await recoverVoucherSigner({ verifyingContract: input.vault }, { sessionId: ATTEMPT_1.sessionId, cumulativeAmount: BigInt(payment.cumulativeAmount) }, payment.voucherSignature as Hex);
    if (signer.toLowerCase() !== agent.address.toLowerCase()) throw new Error("attempt_1_voucher_not_authorized_by_agent_key");
  }
  if (authorizedCumulative !== ATTEMPT_1.highestAccepted || artifact.budget.acceptedSpend !== ATTEMPT_1.highestAccepted.toString()) {
    throw new Error("attempt_1_locally_authorized_amount_mismatch");
  }
  const fetchImpl = input.fetchImpl ?? fetch; const base = input.merchantUrl.replace(/\/$/, "");
  const pricingResponse = await fetchImpl(`${base}/v1/pricing`); const pricing = z.object({ merchant: z.string().regex(/^0x[\da-fA-F]{40}$/),
    settlement: z.object({ broadcastEnabled: z.boolean() }).strict() }).passthrough().parse(await pricingResponse.json());
  if (!pricingResponse.ok || pricing.settlement.broadcastEnabled !== false) throw new Error("merchant_broadcast_disabled_not_reliably_verified");
  const merchant = getAddress(pricing.merchant);
  if (merchant.toLowerCase() !== artifact.metadata.merchant.toLowerCase()) throw new Error("attempt_1_merchant_identity_mismatch");
  const client = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(input.rpcUrl, { timeout: 10_000, retryCount: 0 }) });
  const config = { chainId: 44005, rpcUrl: input.rpcUrl, vaultAddress: input.vault, tokenAddress: input.token, tokenDecimals: 6,
    signerKeyPath: "unused", databasePath: "unused", rpcTimeoutMs: 10_000, requestBodyLimitBytes: 32768, firstAevumBlock: 0n,
    checkpointAmount: 10_000n, broadcastEnabled: false, expectedRuntimeCodeHash: input.expectedVaultRuntimeHash } satisfies MerchantConfig;
  await verifyDeployment(client, config);
  const readSnapshot = async () => {
    const statusResponse = await fetchImpl(`${base}/v1/sessions/${ATTEMPT_1.sessionId}`);
    if (!statusResponse.ok) throw new Error("attempt_1_merchant_status_unavailable");
    const status = z.object({ sessionId: z.string(), status: z.string(), onchainStatus: z.enum(["open", "closed"]), redeemed: z.string(),
      highestCumulativeAmount: z.string(), maxAmount: z.string(), claimDeadline: z.string(), settlementTransactions: z.array(z.object({ state: z.string(),
        transactionHash: z.string().optional(), kind: z.string().optional(), blockNumber: z.string().nullable().optional(), gasUsed: z.string().nullable().optional(),
        effectiveGasPrice: z.string().nullable().optional() }).passthrough()) }).passthrough().parse(await statusResponse.json());
    if (status.sessionId.toLowerCase() !== ATTEMPT_1.sessionId.toLowerCase()) throw new Error("attempt_1_merchant_session_identity_mismatch");
    const live = await readOnchainSession(client, config, ATTEMPT_1.sessionId); const block = await client.getBlock({ blockNumber: live.blockNumber });
    const [ownerFreeBalance, mandate] = await Promise.all([client.readContract({ address: input.vault, abi: vaultFreeBalanceAbi, functionName: "free",
      args: [live.session.owner], blockNumber: live.blockNumber }), readOnchainMandate(client, config, live.session.mandateId, live.blockNumber)]);
    if (live.session.agent.toLowerCase() !== agent.address.toLowerCase() || live.session.merchant.toLowerCase() !== merchant.toLowerCase() ||
        live.session.mandateId.toLowerCase() !== artifact.session!.mandateId.toLowerCase() ||
        live.session.maxAmount.toString() !== status.maxAmount || live.session.redeemed.toString() !== status.redeemed ||
        (live.session.status === 2 ? "closed" : "open") !== status.onchainStatus) throw new Error("attempt_1_live_merchant_chain_binding_mismatch");
    const pendingSettlementCount = status.settlementTransactions.filter((tx) => tx.state !== "confirmed").length;
    const snapshot = SnapshotSchema.parse({ observedAt: new Date().toISOString(), blockNumber: live.blockNumber.toString(), chainTimestamp: block.timestamp.toString(),
      onchainStatus: live.session.status, owner: live.session.owner, agent: live.session.agent, merchant: live.session.merchant, mandateId: live.session.mandateId,
      reservation: live.session.maxAmount.toString(), redeemed: live.session.redeemed.toString(), claimDeadline: live.session.claimDeadline.toString(),
      ownerFreeBalance: ownerFreeBalance.toString(), mandateUsed: mandate.used.toString(),
      remainingReserved: (live.session.status === 1 ? live.session.maxAmount - live.session.redeemed : 0n).toString(),
      merchantStatus: status.status, merchantHighestAccepted: status.highestCumulativeAmount, merchantBroadcastEnabled: false, pendingSettlementCount });
    const txEvidence: z.infer<typeof TxEvidenceSchema>[] = [];
    let cumulative = 0n;
    const txRows = [...status.settlementTransactions].sort((a, b) => BigInt(a.blockNumber ?? "0") < BigInt(b.blockNumber ?? "0") ? -1 : 1);
    for (const tx of txRows) {
      if (tx.state !== "confirmed" || !tx.transactionHash) continue;
      if (!tx.blockNumber) throw new Error("attempt_1_confirmed_settlement_missing_block_number");
      const receipt = await client.getTransactionReceipt({ hash: tx.transactionHash as Hex });
      if (receipt.status !== "success") throw new Error("attempt_1_settlement_receipt_failed");
      const redeemedEvents = parseEventLogs({ abi: settleLayerVaultAbi, logs: receipt.logs, eventName: "Redeemed", strict: false })
        .filter((event) => event.args.sessionId?.toLowerCase() === ATTEMPT_1.sessionId.toLowerCase());
      const closeEvents = parseEventLogs({ abi: settleLayerVaultAbi, logs: receipt.logs, eventName: "SessionClosed", strict: false })
        .filter((event) => event.args.sessionId?.toLowerCase() === ATTEMPT_1.sessionId.toLowerCase());
      const redeemed = redeemedEvents.at(-1); const closed = closeEvents.at(-1);
      if (redeemed) { if (redeemed.args.cumulativeAmount === undefined || redeemed.args.payment === undefined || redeemed.args.merchant?.toLowerCase() !== merchant.toLowerCase()) throw new Error("attempt_1_receipt_fields_missing");
        cumulative = redeemed.args.cumulativeAmount; }
      const release = closed?.args.reason === 2;
      const mined = await client.getTransaction({ hash: receipt.transactionHash });
      if (receipt.to?.toLowerCase() !== input.vault.toLowerCase() || mined.from.toLowerCase() !== merchant.toLowerCase()) throw new Error("attempt_1_checkpoint_sender_or_vault_mismatch");
      txEvidence.push(TxEvidenceSchema.parse({ transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber.toString(), from: mined.from,
        gasUsed: receipt.gasUsed.toString(), effectiveGasPrice: receipt.effectiveGasPrice.toString(), cumulativeRedeemed: cumulative.toString(),
        incrementalPayment: redeemed?.args.payment?.toString() ?? "0", releasedCollateral: closed?.args.unusedReturned?.toString() ?? "0",
        transactionType: mined.type, kind: release ? "release" : closed ? "redemption" : "checkpoint" }));
    }
    return { snapshot, status, live: live.session, txEvidence };
  };
  const before = await readSnapshot(); validateAttempt1Snapshot(before.snapshot);
  if (!before.txEvidence.some((tx) => tx.kind === "checkpoint" && tx.cumulativeRedeemed === "10000" && tx.incrementalPayment === "10000")) {
    throw new Error("attempt_1_confirmed_checkpoint_receipt_missing");
  }
  if (BigInt(before.status.highestCumulativeAmount) > before.live.redeemed) throw new Error("additional_redemption_transaction_required_stop");
  const requestId = `0x${randomBytes(32).toString("hex")}` as Hex;
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 240);
  const close: CloseRequest = { sessionId: ATTEMPT_1.sessionId, merchant, finalCumulativeAmount: 10_000n, requestId, expiresAt };
  const signature = await signCloseRequest(agent, input.vault, close);
  if ((await recoverCloseRequestSigner(input.vault, close, signature)).toLowerCase() !== agent.address.toLowerCase()) throw new Error("attempt_1_close_signature_recovery_failed");
  const closeRequest = { requestId, finalCumulativeAmount: "10000" as const, expiresAt: expiresAt.toString(), signature,
    httpStatus: null as number | null, response: null as string | null };
  const checkpointReceipts = before.txEvidence.filter((receipt) => receipt.kind !== "release");
  const evidenceBase = { schemaVersion: "1.0.0" as const, sessionId: ATTEMPT_1.sessionId,
    originalArtifactPath: "evidence/attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json" as const, originalArtifactSha256: ATTEMPT_1.artifactSha256,
    authenticatedCloseStatus: "accepted" as const, before: before.snapshot, after: before.snapshot, checkpointReceipts, releaseReceipt: null, pendingCollateralRelease: false,
    accounting: { reservation: "20000" as const, highestAccepted: "10000" as const, redeemed: "10000" as const, remainingReserved: "10000" as const, releasedCollateral: "0" as const,
      feesWei: checkpointReceipts.reduce((sum, receipt) => sum + BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice), 0n).toString() }, ownerReleaseExecuted: false as const };
  const prepared = Attempt1ReconciliationSchema.parse({ ...evidenceBase, status: "close_authorized", closeRequest });
  await writeFile(input.outputPath, JSON.stringify(prepared, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
  let post: Response;
  try {
    post = await fetchImpl(`${base}/v1/sessions/${ATTEMPT_1.sessionId}/close`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId, finalCumulativeAmount: "10000", expiresAt: Number(expiresAt), signature }) });
  } catch (error) { throw new Error(`attempt_1_close_response_ambiguous_addendum_preserved_${error instanceof Error ? error.name : "transport"}`); }
  const response = await textBody(post);
  const responseRecorded = Attempt1ReconciliationSchema.parse({ ...prepared, pendingCollateralRelease: post.status === 202,
    closeRequest: { ...closeRequest, httpStatus: post.status, response } });
  await replaceReconciliation(input.outputPath, responseRecorded);
  if (post.status !== 202) throw new Error(`attempt_1_close_rejected_http_${post.status}`);
  const after = await readSnapshot();
  if (BigInt(after.status.highestCumulativeAmount) !== 10_000n || after.snapshot.reservation !== "20000") throw new Error("attempt_1_post_close_accounting_changed");
  const priorTransactions = after.status.settlementTransactions;
  if (priorTransactions.some((tx) => tx.state !== "confirmed")) throw new Error("attempt_1_post_close_pending_transaction_requires_manual_recovery");
  const reconciliation = Attempt1ReconciliationSchema.parse({ ...responseRecorded, status: "close_accepted_pending_settlement", after: after.snapshot,
    pendingCollateralRelease: true,
    accounting: { ...responseRecorded.accounting,
      feesWei: [...after.txEvidence].reduce((sum, receipt) => sum + BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice), 0n).toString() },
    checkpointReceipts: after.txEvidence.filter((receipt) => receipt.kind !== "release"), releaseReceipt: after.txEvidence.find((receipt) => receipt.kind === "release") ?? null });
  validateAttempt1ReconciliationAccounting(reconciliation);
  await replaceReconciliation(input.outputPath, reconciliation);
  return reconciliation;
}

export async function verifyAttempt1ReconciliationEvidence(input: { evidencePath: string; originalArtifactPath: string; rpcUrl: string; vault: Address;
  token: Address; expectedVaultRuntimeHash: Hex }): Promise<{ status: string; checkpointReceipts: number; releaseReceipt: boolean; feesWei: string }> {
  const record = Attempt1ReconciliationSchema.parse(JSON.parse(await readFile(input.evidencePath, "utf8")));
  validateAttempt1ReconciliationAccounting(record);
  const originalBytes = await readFile(input.originalArtifactPath); const originalHash = createHash("sha256").update(originalBytes).digest("hex").toUpperCase();
  if (originalHash !== record.originalArtifactSha256) throw new Error("attempt_1_original_artifact_hash_mismatch");
  const original = RunArtifactSchema.parse(JSON.parse(originalBytes.toString("utf8")));
  if (original.lifecycleStatus !== "failed" || !original.session || original.session.sessionId.toLowerCase() !== ATTEMPT_1.sessionId.toLowerCase()) {
    throw new Error("attempt_1_original_failure_classification_changed");
  }
  if (record.closeRequest) {
    const request: CloseRequest = { sessionId: ATTEMPT_1.sessionId, merchant: original.metadata.merchant as Address,
      finalCumulativeAmount: 10_000n, requestId: record.closeRequest.requestId as Hex, expiresAt: BigInt(record.closeRequest.expiresAt) };
    if ((await recoverCloseRequestSigner(input.vault, request, record.closeRequest.signature as Hex)).toLowerCase() !== original.metadata.agent.toLowerCase()) {
      throw new Error("attempt_1_close_request_signature_invalid");
    }
  } else if (record.status !== "completed_release_first" || record.authenticatedCloseStatus !== "not_established_after_onchain_closure") {
    throw new Error("attempt_1_close_request_missing_without_release_first_state");
  }
  const client = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(input.rpcUrl, { timeout: 10_000, retryCount: 0 }) });
  const config = { chainId: 44005, rpcUrl: input.rpcUrl, vaultAddress: input.vault, tokenAddress: input.token, tokenDecimals: 6,
    signerKeyPath: "unused", databasePath: "unused", rpcTimeoutMs: 10_000, requestBodyLimitBytes: 32768, firstAevumBlock: 0n,
    checkpointAmount: 10_000n, broadcastEnabled: false, expectedRuntimeCodeHash: input.expectedVaultRuntimeHash } satisfies MerchantConfig;
  await verifyDeployment(client, config);
  const verifySnapshot = async (snapshot: z.infer<typeof SnapshotSchema>) => {
    const live = await readOnchainSession(client, config, ATTEMPT_1.sessionId, BigInt(snapshot.blockNumber));
    const block = await client.getBlock({ blockNumber: BigInt(snapshot.blockNumber) });
    const [ownerFreeBalance, mandate] = await Promise.all([client.readContract({ address: input.vault, abi: vaultFreeBalanceAbi, functionName: "free",
      args: [live.session.owner], blockNumber: BigInt(snapshot.blockNumber) }), readOnchainMandate(client, config, live.session.mandateId, BigInt(snapshot.blockNumber))]);
    if (block.timestamp.toString() !== snapshot.chainTimestamp || live.session.status !== snapshot.onchainStatus ||
        live.session.owner.toLowerCase() !== snapshot.owner.toLowerCase() || live.session.agent.toLowerCase() !== snapshot.agent.toLowerCase() || live.session.merchant.toLowerCase() !== snapshot.merchant.toLowerCase() ||
        live.session.mandateId.toLowerCase() !== snapshot.mandateId.toLowerCase() || live.session.maxAmount.toString() !== snapshot.reservation ||
        live.session.redeemed.toString() !== snapshot.redeemed || live.session.claimDeadline.toString() !== snapshot.claimDeadline ||
        ownerFreeBalance.toString() !== snapshot.ownerFreeBalance || mandate.used.toString() !== snapshot.mandateUsed ||
        (live.session.status === 1 ? live.session.maxAmount - live.session.redeemed : 0n).toString() !== snapshot.remainingReserved) {
      throw new Error("attempt_1_historical_chain_snapshot_mismatch");
    }
  };
  await verifySnapshot(record.before); await verifySnapshot(record.after);
  if (record.checkpointReceipts.length !== 1 || record.checkpointReceipts[0]?.transactionHash.toLowerCase() !== ATTEMPT_1.checkpointTransactionHash.toLowerCase() ||
      record.releaseReceipt?.transactionHash.toLowerCase() !== ATTEMPT_1.releaseTransactionHash.toLowerCase()) {
    throw new Error("attempt_1_expected_checkpoint_or_release_receipt_missing");
  }
  const receipts = [...record.checkpointReceipts, ...(record.releaseReceipt ? [record.releaseReceipt] : [])];
  let fees = 0n; let redeemed = 0n;
  for (const item of receipts) {
    const receipt = await client.getTransactionReceipt({ hash: item.transactionHash as Hex });
    const transaction = await client.getTransaction({ hash: item.transactionHash as Hex });
    const expectedSender = item.kind === "release" ? record.before.owner : record.before.merchant;
    if (receipt.status !== "success" || receipt.to?.toLowerCase() !== input.vault.toLowerCase() || receipt.blockNumber.toString() !== item.blockNumber ||
        transaction.type !== item.transactionType ||
        transaction.from.toLowerCase() !== expectedSender.toLowerCase() ||
        transaction.from.toLowerCase() !== item.from.toLowerCase() || receipt.gasUsed.toString() !== item.gasUsed ||
        receipt.effectiveGasPrice.toString() !== item.effectiveGasPrice) throw new Error("attempt_1_receipt_metadata_mismatch");
    const redemptions = parseEventLogs({ abi: settleLayerVaultAbi, logs: receipt.logs, eventName: "Redeemed", strict: false })
      .filter((event) => event.args.sessionId?.toLowerCase() === ATTEMPT_1.sessionId.toLowerCase());
    const closes = parseEventLogs({ abi: settleLayerVaultAbi, logs: receipt.logs, eventName: "SessionClosed", strict: false })
      .filter((event) => event.args.sessionId?.toLowerCase() === ATTEMPT_1.sessionId.toLowerCase());
    const redeem = redemptions.at(-1); const close = closes.at(-1);
    if (item.kind === "checkpoint" && item.transactionHash.toLowerCase() === ATTEMPT_1.checkpointTransactionHash.toLowerCase() &&
        redeem?.args.merchant?.toLowerCase() !== record.before.merchant.toLowerCase()) throw new Error("attempt_1_checkpoint_merchant_event_mismatch");
    if (redeem) redeemed = redeem.args.cumulativeAmount ?? redeemed;
    const expectedKind = close?.args.reason === 2 ? "release" : close ? "redemption" : "checkpoint";
    if (item.kind !== expectedKind || item.cumulativeRedeemed !== redeemed.toString() || item.incrementalPayment !== (redeem?.args.payment?.toString() ?? "0") ||
        item.releasedCollateral !== (close?.args.unusedReturned?.toString() ?? "0")) throw new Error("attempt_1_receipt_event_mismatch");
    fees += receipt.gasUsed * receipt.effectiveGasPrice;
  }
  if (record.checkpointReceipts.some((receipt) => receipt.kind === "release") || fees.toString() !== record.accounting.feesWei ||
      (record.releaseReceipt !== null) !== record.ownerReleaseExecuted) {
    throw new Error("attempt_1_accounting_or_owner_release_mismatch");
  }
  if (record.status === "completed") {
    const release = record.releaseReceipt!;
    const releaseReceipt = await client.getTransactionReceipt({ hash: release.transactionHash as Hex });
    const releaseBlock = await client.getBlock({ blockNumber: releaseReceipt.blockNumber });
    if (releaseBlock.timestamp <= BigInt(record.after.claimDeadline)) throw new Error("attempt_1_release_not_strictly_after_deadline");
  }
  return { status: record.status, checkpointReceipts: record.checkpointReceipts.length, releaseReceipt: record.releaseReceipt !== null, feesWei: fees.toString() };
}

export async function captureAttempt1ManualRelease(input: { evidencePath: string; releaseTransactionHash: Hex; merchantUrl: string; rpcUrl: string;
  vault: Address; token: Address; expectedVaultRuntimeHash: Hex; fetchImpl?: typeof fetch }): Promise<Attempt1Reconciliation> {
  const record = Attempt1ReconciliationSchema.parse(JSON.parse(await readFile(input.evidencePath, "utf8")));
  if (record.status !== "close_accepted_pending_settlement" || record.ownerReleaseExecuted) throw new Error("attempt_1_addendum_not_waiting_for_manual_release");
  const client = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(input.rpcUrl, { timeout: 10_000, retryCount: 0 }) });
  const config = { chainId: 44005, rpcUrl: input.rpcUrl, vaultAddress: input.vault, tokenAddress: input.token, tokenDecimals: 6,
    signerKeyPath: "unused", databasePath: "unused", rpcTimeoutMs: 10_000, requestBodyLimitBytes: 32768, firstAevumBlock: 0n,
    checkpointAmount: 10_000n, broadcastEnabled: false, expectedRuntimeCodeHash: input.expectedVaultRuntimeHash } satisfies MerchantConfig;
  await verifyDeployment(client, config);
  const receipt = await client.getTransactionReceipt({ hash: input.releaseTransactionHash });
  const transaction = await client.getTransaction({ hash: input.releaseTransactionHash });
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  const closes = parseEventLogs({ abi: settleLayerVaultAbi, logs: receipt.logs, eventName: "SessionClosed", strict: false })
    .filter((event) => event.args.sessionId?.toLowerCase() === ATTEMPT_1.sessionId.toLowerCase());
  const release = closes.at(-1);
  if (receipt.status !== "success" || transaction.to?.toLowerCase() !== input.vault.toLowerCase() || transaction.from.toLowerCase() !== record.before.owner.toLowerCase() || !release || release.args.reason !== 2 ||
      release.args.unusedReturned !== ATTEMPT_1.remainingCollateral || block.timestamp <= BigInt(record.after.claimDeadline)) {
    throw new Error("attempt_1_manual_release_receipt_invalid_or_before_strict_deadline");
  }
  const live = await readOnchainSession(client, config, ATTEMPT_1.sessionId);
  if (live.session.status !== 2 || live.session.redeemed !== ATTEMPT_1.redeemed || live.session.maxAmount !== ATTEMPT_1.reservation) {
    throw new Error("attempt_1_after_release_state_mismatch");
  }
  const releaseState = await readOnchainSession(client, config, ATTEMPT_1.sessionId, receipt.blockNumber);
  const base = input.merchantUrl.replace(/\/$/, ""); const fetchImpl = input.fetchImpl ?? fetch;
  const [pricingResponse, statusResponse] = await Promise.all([fetchImpl(`${base}/v1/pricing`), fetchImpl(`${base}/v1/sessions/${ATTEMPT_1.sessionId}`)]);
  const pricing = z.object({ settlement: z.object({ broadcastEnabled: z.boolean() }).strict() }).passthrough().parse(await pricingResponse.json());
  const status = z.object({ status: z.string(), redeemed: z.string(), highestCumulativeAmount: z.string(), maxAmount: z.string(), claimDeadline: z.string() }).passthrough().parse(await statusResponse.json());
  if (!pricingResponse.ok || !statusResponse.ok || pricing.settlement.broadcastEnabled !== false || status.status !== "closed" ||
      status.redeemed !== "10000" || status.highestCumulativeAmount !== "10000" || status.maxAmount !== "20000") throw new Error("attempt_1_merchant_after_release_state_mismatch");
  const releaseReceipt = TxEvidenceSchema.parse({ transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber.toString(), from: transaction.from,
    gasUsed: receipt.gasUsed.toString(), effectiveGasPrice: receipt.effectiveGasPrice.toString(), cumulativeRedeemed: "10000", incrementalPayment: "0",
    releasedCollateral: "10000", transactionType: transaction.type, kind: "release" });
  const fees = [...record.checkpointReceipts, releaseReceipt].reduce((sum, item) => sum + BigInt(item.gasUsed) * BigInt(item.effectiveGasPrice), 0n);
  const [ownerFreeBalance, mandate] = await Promise.all([client.readContract({ address: input.vault, abi: vaultFreeBalanceAbi, functionName: "free",
    args: [releaseState.session.owner], blockNumber: receipt.blockNumber }), readOnchainMandate(client, config, releaseState.session.mandateId, receipt.blockNumber)]);
  const finalized = Attempt1ReconciliationSchema.parse({ ...record, status: "completed", releaseReceipt,
    pendingCollateralRelease: false,
    after: SnapshotSchema.parse({ ...record.after, observedAt: new Date().toISOString(), blockNumber: receipt.blockNumber.toString(), chainTimestamp: block.timestamp.toString(),
      onchainStatus: releaseState.session.status, owner: releaseState.session.owner, redeemed: releaseState.session.redeemed.toString(), claimDeadline: releaseState.session.claimDeadline.toString(),
      ownerFreeBalance: ownerFreeBalance.toString(), mandateUsed: mandate.used.toString(),
      remainingReserved: "0", merchantStatus: status.status, merchantHighestAccepted: status.highestCumulativeAmount, pendingSettlementCount: 0 }),
    accounting: { ...record.accounting, remainingReserved: "0", releasedCollateral: "10000", feesWei: fees.toString() }, ownerReleaseExecuted: true });
  validateAttempt1ReconciliationAccounting(finalized);
  const temp = `${input.evidencePath}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temp, JSON.stringify(finalized, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
  await rename(temp, input.evidencePath);
  return finalized;
}

export async function captureAttempt1ReleaseFirst(input: { artifactPath: string; outputPath: string; releaseTransactionHash: Hex; merchantUrl: string;
  rpcUrl: string; vault: Address; token: Address; expectedVaultRuntimeHash: Hex; fetchImpl?: typeof fetch }): Promise<Attempt1Reconciliation> {
  let stage = "release_hash";
  try {
  if (input.releaseTransactionHash.toLowerCase() !== ATTEMPT_1.releaseTransactionHash.toLowerCase()) throw new Error("attempt_1_release_transaction_hash_mismatch");
  stage = "output_absence";
  try { await readFile(input.outputPath); throw new Error("attempt_1_reconciliation_addendum_already_exists"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  stage = "original_artifact";
  const artifactBytes = await readFile(input.artifactPath);
  if (createHash("sha256").update(artifactBytes).digest("hex").toUpperCase() !== ATTEMPT_1.artifactSha256) throw new Error("attempt_1_original_artifact_hash_mismatch");
  const artifact = RunArtifactSchema.parse(JSON.parse(artifactBytes.toString("utf8")));
  if (!artifact.session || artifact.lifecycleStatus !== "failed" || artifact.session.sessionId.toLowerCase() !== ATTEMPT_1.sessionId.toLowerCase()) {
    throw new Error("attempt_1_original_failed_classification_or_session_changed");
  }
  stage = "attempt_index";
  const indexPath = join(dirname(dirname(dirname(input.artifactPath))), "attempts-index.json");
  const index = AttemptIndexSchema.parse(JSON.parse(await readFile(indexPath, "utf8")));
  const attempt = index.attempts.find((row) => row.attemptId === artifact.metadata.attemptId);
  if (!attempt || attempt.status !== "failed") throw new Error("attempt_1_original_index_classification_changed");
  stage = "voucher_authorization";
  let authorized = 0n;
  const payments = [...artifact.evidence.map((item) => ({ price: item.price, cumulativeAmount: item.cumulativeAmount, signature: item.voucherSignature })),
    ...artifact.financialObligations.map((item) => ({ price: item.price, cumulativeAmount: item.cumulativeAmount, signature: item.voucherSignature }))]
    .sort((a, b) => BigInt(a.cumulativeAmount) < BigInt(b.cumulativeAmount) ? -1 : 1);
  for (const payment of payments) {
    authorized += BigInt(payment.price);
    if (authorized.toString() !== payment.cumulativeAmount || (await recoverVoucherSigner({ verifyingContract: input.vault },
      { sessionId: ATTEMPT_1.sessionId, cumulativeAmount: authorized }, payment.signature as Hex)).toLowerCase() !== artifact.metadata.agent.toLowerCase()) {
      throw new Error("attempt_1_payment_evidence_not_authorized");
    }
  }
  if (authorized !== ATTEMPT_1.highestAccepted || artifact.budget.acceptedSpend !== "10000") throw new Error("attempt_1_locally_authorized_amount_mismatch");

  stage = "deployment_verification";
  const client = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(input.rpcUrl, { timeout: 10_000, retryCount: 0 }) });
  const config = { chainId: 44005, rpcUrl: input.rpcUrl, vaultAddress: input.vault, tokenAddress: input.token, tokenDecimals: 6,
    signerKeyPath: "unused", databasePath: "unused", rpcTimeoutMs: 10_000, requestBodyLimitBytes: 32768, firstAevumBlock: 0n,
    checkpointAmount: 10_000n, broadcastEnabled: false, expectedRuntimeCodeHash: input.expectedVaultRuntimeHash } satisfies MerchantConfig;
  await verifyDeployment(client, config);
  stage = "merchant_pricing";
  const base = input.merchantUrl.replace(/\/$/, ""); const fetchImpl = input.fetchImpl ?? fetch;
  const pricingResponse = await fetchImpl(`${base}/v1/pricing`);
  const pricing = z.object({ merchant: z.string().regex(/^0x[\da-fA-F]{40}$/), settlement: z.object({ broadcastEnabled: z.boolean() }).strict() }).passthrough().parse(await pricingResponse.json());
  if (!pricingResponse.ok || pricing.settlement.broadcastEnabled !== false || getAddress(pricing.merchant).toLowerCase() !== artifact.metadata.merchant.toLowerCase()) {
    throw new Error("attempt_1_merchant_or_broadcast_state_unverified");
  }
  const merchant = getAddress(pricing.merchant);
  stage = "merchant_terminal_status";
  const statusResponse = await fetchImpl(`${base}/v1/sessions/${ATTEMPT_1.sessionId}`);
  const status = z.object({ sessionId: z.string(), status: z.string(), onchainStatus: z.enum(["open", "closed"]), redeemed: z.string(),
    highestCumulativeAmount: z.string(), maxAmount: z.string(), claimDeadline: z.string(), settlementTransactions: z.array(z.object({ state: z.string() }).passthrough()) }).passthrough().parse(await statusResponse.json());
  if (!statusResponse.ok || status.sessionId.toLowerCase() !== ATTEMPT_1.sessionId.toLowerCase() || status.status !== "closed" || status.onchainStatus !== "closed" ||
      status.redeemed !== "10000" || status.highestCumulativeAmount !== "10000" || status.maxAmount !== "20000" ||
      BigInt(status.claimDeadline) !== ATTEMPT_1.claimDeadline) throw new Error(`attempt_1_post_release_merchant_state_mismatch expected=${JSON.stringify({ status: "closed", onchainStatus: "closed", redeemed: "10000", highestCumulativeAmount: "10000", maxAmount: "20000", claimDeadline: ATTEMPT_1.claimDeadline.toString() })} actual=${JSON.stringify({ httpOk: statusResponse.ok, sessionIdMatches: status.sessionId.toLowerCase() === ATTEMPT_1.sessionId.toLowerCase(), status: status.status, onchainStatus: status.onchainStatus, redeemed: status.redeemed, highestCumulativeAmount: status.highestCumulativeAmount, maxAmount: status.maxAmount, claimDeadline: status.claimDeadline })}`);

  stage = "release_receipt";
  const releaseReceipt = await client.getTransactionReceipt({ hash: ATTEMPT_1.releaseTransactionHash });
  const releaseTx = await client.getTransaction({ hash: ATTEMPT_1.releaseTransactionHash });
  if (releaseReceipt.status !== "success" || releaseReceipt.blockNumber !== 5_348_754n || releaseTx.type !== "legacy" ||
      releaseReceipt.gasUsed !== 65_837n || releaseReceipt.effectiveGasPrice !== 1_000_000_000n || releaseTx.to?.toLowerCase() !== input.vault.toLowerCase()) {
    throw new Error(`attempt_1_release_receipt_metadata_mismatch expected=${JSON.stringify({ status: "success", blockNumber: "5348754", type: "legacy", gasUsed: "65837", effectiveGasPrice: "1000000000", to: input.vault.toLowerCase() })} actual=${JSON.stringify({ status: releaseReceipt.status, blockNumber: releaseReceipt.blockNumber.toString(), type: releaseTx.type, gasUsed: releaseReceipt.gasUsed.toString(), effectiveGasPrice: releaseReceipt.effectiveGasPrice.toString(), to: releaseTx.to?.toLowerCase() ?? null })}`);
  }
  stage = "historical_release_state";
  const beforeBlockNumber = releaseReceipt.blockNumber - 1n;
  const beforeChain = await readOnchainSession(client, config, ATTEMPT_1.sessionId, beforeBlockNumber);
  const afterChain = await readOnchainSession(client, config, ATTEMPT_1.sessionId, releaseReceipt.blockNumber);
  const beforeBlock = await client.getBlock({ blockNumber: beforeBlockNumber });
  const afterBlock = await client.getBlock({ blockNumber: releaseReceipt.blockNumber });
  const [beforeBalance, afterBalance, beforeMandate, afterMandate] = await Promise.all([
    client.readContract({ address: input.vault, abi: vaultFreeBalanceAbi, functionName: "free", args: [beforeChain.session.owner], blockNumber: beforeBlockNumber }),
    client.readContract({ address: input.vault, abi: vaultFreeBalanceAbi, functionName: "free", args: [afterChain.session.owner], blockNumber: releaseReceipt.blockNumber }),
    readOnchainMandate(client, config, beforeChain.session.mandateId, beforeBlockNumber),
    readOnchainMandate(client, config, afterChain.session.mandateId, releaseReceipt.blockNumber),
  ]);
  if (beforeChain.session.status !== 1 || beforeChain.session.maxAmount !== ATTEMPT_1.reservation || beforeChain.session.redeemed !== ATTEMPT_1.redeemed ||
      afterChain.session.status !== 2 || afterChain.session.maxAmount !== ATTEMPT_1.reservation || afterChain.session.redeemed !== ATTEMPT_1.redeemed ||
      afterBlock.timestamp <= ATTEMPT_1.claimDeadline || releaseTx.from.toLowerCase() !== beforeChain.session.owner.toLowerCase()) {
    throw new Error(`attempt_1_release_historical_state_mismatch expected=${JSON.stringify({ beforeStatus: 1, beforeReservation: ATTEMPT_1.reservation.toString(), beforeRedeemed: ATTEMPT_1.redeemed.toString(), afterStatus: 2, afterReservation: ATTEMPT_1.reservation.toString(), afterRedeemed: ATTEMPT_1.redeemed.toString(), releaseTimestampGreaterThan: ATTEMPT_1.claimDeadline.toString(), releaseFromOwner: beforeChain.session.owner.toLowerCase() })} actual=${JSON.stringify({ beforeStatus: beforeChain.session.status, beforeReservation: beforeChain.session.maxAmount.toString(), beforeRedeemed: beforeChain.session.redeemed.toString(), afterStatus: afterChain.session.status, afterReservation: afterChain.session.maxAmount.toString(), afterRedeemed: afterChain.session.redeemed.toString(), releaseTimestamp: afterBlock.timestamp.toString(), claimDeadline: ATTEMPT_1.claimDeadline.toString(), releaseFrom: releaseTx.from.toLowerCase() })}`);
  }

  stage = "checkpoint_receipt";
  const checkpointReceipt = await client.getTransactionReceipt({ hash: ATTEMPT_1.checkpointTransactionHash });
  const checkpointTx = await client.getTransaction({ hash: ATTEMPT_1.checkpointTransactionHash });
  const checkpointBlock = await client.getBlock({ blockNumber: checkpointReceipt.blockNumber });
  const checkpointChain = await readOnchainSession(client, config, ATTEMPT_1.sessionId, checkpointReceipt.blockNumber);
  const checkpointEvent = parseEventLogs({ abi: settleLayerVaultAbi, logs: checkpointReceipt.logs, eventName: "Redeemed", strict: false })
    .find((event) => event.args.sessionId?.toLowerCase() === ATTEMPT_1.sessionId.toLowerCase());
  if (checkpointReceipt.status !== "success" || checkpointReceipt.blockNumber >= releaseReceipt.blockNumber || checkpointChain.session.status !== 1 ||
      checkpointChain.session.maxAmount !== ATTEMPT_1.reservation || checkpointChain.session.redeemed !== ATTEMPT_1.redeemed ||
      checkpointTx.to?.toLowerCase() !== input.vault.toLowerCase() || checkpointTx.from.toLowerCase() !== merchant.toLowerCase() ||
      !checkpointEvent || checkpointEvent.args.merchant?.toLowerCase() !== merchant.toLowerCase() || checkpointEvent.args.cumulativeAmount !== ATTEMPT_1.redeemed ||
      checkpointEvent.args.payment !== ATTEMPT_1.redeemed) throw new Error("attempt_1_checkpoint_receipt_or_historical_state_mismatch");
  const releaseEvent = parseEventLogs({ abi: settleLayerVaultAbi, logs: releaseReceipt.logs, eventName: "SessionClosed", strict: false })
    .find((event) => event.args.sessionId?.toLowerCase() === ATTEMPT_1.sessionId.toLowerCase());
  if (!releaseEvent || releaseEvent.args.reason !== 2 || releaseEvent.args.unusedReturned !== ATTEMPT_1.remainingCollateral) {
    throw new Error("attempt_1_release_event_mismatch");
  }
  stage = "evidence_validation_and_write";
  const snapshot = (chain: typeof beforeChain, block: typeof beforeBlock, ownerFreeBalance: bigint, mandateUsed: bigint,
    merchantStatus: string | null, broadcast: boolean | null, pending: number | null) => SnapshotSchema.parse({
    observedAt: new Date().toISOString(), blockNumber: block.number.toString(), chainTimestamp: block.timestamp.toString(), onchainStatus: chain.session.status,
    owner: chain.session.owner, agent: chain.session.agent, merchant: chain.session.merchant, mandateId: chain.session.mandateId,
    reservation: chain.session.maxAmount.toString(), redeemed: chain.session.redeemed.toString(), claimDeadline: chain.session.claimDeadline.toString(),
    ownerFreeBalance: ownerFreeBalance.toString(), mandateUsed: mandateUsed.toString(),
    remainingReserved: (chain.session.status === 1 ? chain.session.maxAmount - chain.session.redeemed : 0n).toString(),
    merchantStatus, merchantHighestAccepted: "10000", merchantBroadcastEnabled: broadcast, pendingSettlementCount: pending });
  const checkpointEvidence = TxEvidenceSchema.parse({ transactionHash: checkpointReceipt.transactionHash, blockNumber: checkpointReceipt.blockNumber.toString(), from: checkpointTx.from,
    gasUsed: checkpointReceipt.gasUsed.toString(), effectiveGasPrice: checkpointReceipt.effectiveGasPrice.toString(), cumulativeRedeemed: "10000", incrementalPayment: "10000",
    releasedCollateral: "0", transactionType: checkpointTx.type, kind: "checkpoint" });
  const releaseEvidence = TxEvidenceSchema.parse({ transactionHash: releaseReceipt.transactionHash, blockNumber: releaseReceipt.blockNumber.toString(), from: releaseTx.from,
    gasUsed: releaseReceipt.gasUsed.toString(), effectiveGasPrice: releaseReceipt.effectiveGasPrice.toString(), cumulativeRedeemed: "10000", incrementalPayment: "0",
    releasedCollateral: "10000", transactionType: releaseTx.type, kind: "release" });
  const feeTotal = [checkpointEvidence, releaseEvidence].reduce((total, item) => total + BigInt(item.gasUsed) * BigInt(item.effectiveGasPrice), 0n);
  const record = Attempt1ReconciliationSchema.parse({ schemaVersion: "1.0.0", sessionId: ATTEMPT_1.sessionId,
    originalArtifactPath: "evidence/attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json", originalArtifactSha256: ATTEMPT_1.artifactSha256,
    status: "completed_release_first", authenticatedCloseStatus: "not_established_after_onchain_closure", closeRequest: null,
    before: snapshot(beforeChain, beforeBlock, beforeBalance, beforeMandate.used, null, null, null), after: snapshot(afterChain, afterBlock, afterBalance, afterMandate.used, status.status, false,
      status.settlementTransactions.filter((tx) => tx.state !== "confirmed").length), checkpointReceipts: [checkpointEvidence], releaseReceipt: releaseEvidence,
    pendingCollateralRelease: false, accounting: { reservation: "20000", highestAccepted: "10000", redeemed: "10000", remainingReserved: "0",
      releasedCollateral: "10000", feesWei: feeTotal.toString() }, ownerReleaseExecuted: true });
  validateAttempt1ReconciliationAccounting(record);
  await writeFile(input.outputPath, JSON.stringify(record, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
  return record;
  } catch (error) {
    throw formatReconciliationFailure(stage, error);
  }
}

async function main(): Promise<void> {
  const authorize = process.argv.includes("--authorize-attempt-1-reconciliation");
  const root = process.env.SETTLELAYER_EVIDENCE_DIR ?? "evidence";
  const required = (name: string) => { const value = process.env[name]; if (!value?.trim()) throw new Error(`missing_configuration_${name}`); return value.trim(); };
  const captureIndex = process.argv.indexOf("--capture-manual-release");
  const releaseFirstIndex = process.argv.indexOf("--capture-release-first");
  if (releaseFirstIndex >= 0) {
    const hash = process.argv[releaseFirstIndex + 1]; if (!hash || !/^0x[\da-fA-F]{64}$/.test(hash)) throw new Error("release_transaction_hash_required");
    const result = await captureAttempt1ReleaseFirst({ artifactPath: `${root}/attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json`,
      outputPath: `${root}/attempts/attempt-1-reconciliation.json`, releaseTransactionHash: hash as Hex, merchantUrl: required("SETTLELAYER_MERCHANT_URL"),
      rpcUrl: required("SETTLELAYER_RPC_URL"), vault: getAddress(required("SETTLELAYER_VAULT_ADDRESS")), token: getAddress(required("SETTLELAYER_TOKEN_ADDRESS")),
      expectedVaultRuntimeHash: required("SETTLELAYER_EXPECTED_VAULT_RUNTIME_HASH") as Hex });
    process.stdout.write(`Release-first reconciliation evidence captured: ${result.status}; authenticated close remains not established.\n`); return;
  }
  if (captureIndex >= 0) {
    const hash = process.argv[captureIndex + 1]; if (!hash || !/^0x[\da-fA-F]{64}$/.test(hash)) throw new Error("manual_release_transaction_hash_required");
    const result = await captureAttempt1ManualRelease({ evidencePath: `${root}/attempts/attempt-1-reconciliation.json`, releaseTransactionHash: hash as Hex,
      merchantUrl: required("SETTLELAYER_MERCHANT_URL"), rpcUrl: required("SETTLELAYER_RPC_URL"), vault: getAddress(required("SETTLELAYER_VAULT_ADDRESS")),
      token: getAddress(required("SETTLELAYER_TOKEN_ADDRESS")), expectedVaultRuntimeHash: required("SETTLELAYER_EXPECTED_VAULT_RUNTIME_HASH") as Hex });
    process.stdout.write(`Manual release receipt captured; addendum status ${result.status}.\n`); return;
  }
  if (!authorize) throw new Error("Pass --authorize-attempt-1-reconciliation only after operator review.");
  const outputPath = `${root}/attempts/attempt-1-reconciliation.json`;
  const result = await executeAttempt1Reconciliation({ authorize, artifactPath: `${root}/attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json`, outputPath,
    merchantUrl: required("SETTLELAYER_MERCHANT_URL"), rpcUrl: required("SETTLELAYER_RPC_URL"), vault: getAddress(required("SETTLELAYER_VAULT_ADDRESS")),
    token: getAddress(required("SETTLELAYER_TOKEN_ADDRESS")), expectedVaultRuntimeHash: required("SETTLELAYER_EXPECTED_VAULT_RUNTIME_HASH") as Hex,
    agentPrivateKey: required("SETTLELAYER_AGENT_PRIVATE_KEY") });
  process.stdout.write(`Attempt 1 close accepted; reconciliation addendum saved with status ${result.status}. Owner release remains manual.\n`);
}
// This file is the package script entrypoint (reconcile:attempt-1). Keep the
// guard aligned with its actual filename so package-manager invocations run main.
if (process.argv[1]?.toLowerCase().endsWith("attempt-1-reconciliation.ts")) void main().catch((error: unknown) => {
  const message = error instanceof Error ? sanitizeReconciliationDiagnostic(error.message) : "unknown_error";
  process.stderr.write(`Attempt 1 reconciliation stopped safely: ${message}\n`); process.exitCode = 1;
});
