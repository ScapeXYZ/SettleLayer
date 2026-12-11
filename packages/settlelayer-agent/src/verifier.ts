import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createPublicClient, http, parseEventLogs, type Address, type Hex } from "viem";
import { recoverCloseRequestSigner, recoverVoucherSigner, settleLayerVaultAbi, type CloseRequest } from "@settlelayer/offchain";
import { aevumTestnet, readOnchainSession } from "@settlelayer/merchant/src/chain.js";
import { AttemptIndexSchema, RunArtifactSchema, type RunArtifact } from "./index.js";

export function verifySettlementEvents(input: { logs: readonly any[]; vault: Address; merchant: Address; sessionId: Hex;
  expected: { kind: "checkpoint" | "redemption" | "release"; closeStatus: "open" | "closed"; cumulativeRedeemedAmount: string; incrementalPayment: string; releasedCollateral: string } }): { cumulativeRedeemed: bigint; released: bigint } {
  const parsed = parseEventLogs({ abi: settleLayerVaultAbi, logs: input.logs as never, strict: false });
  const events = parsed.filter((event) => event.eventName === "Redeemed" || event.eventName === "SessionClosed");
  for (const event of events) {
    if (event.address.toLowerCase() !== input.vault.toLowerCase()) throw new Error("settlement_event_emitter_mismatch");
    if (event.args.sessionId?.toLowerCase() !== input.sessionId.toLowerCase()) throw new Error("settlement_event_session_mismatch");
  }
  const redeemed = events.filter((event) => event.eventName === "Redeemed");
  const closed = events.filter((event) => event.eventName === "SessionClosed");
  const wantsRedeem = input.expected.kind !== "release";
  const wantsClose = input.expected.closeStatus === "closed";
  if (redeemed.length !== Number(wantsRedeem) || closed.length !== Number(wantsClose)) throw new Error("settlement_event_set_mismatch");
  if (input.expected.kind === "checkpoint" && (wantsClose || input.expected.incrementalPayment === "0")) throw new Error("settlement_checkpoint_status_mismatch");
  if (input.expected.kind === "release" && (!wantsClose || input.expected.incrementalPayment !== "0")) throw new Error("settlement_release_status_mismatch");
  let cumulativeRedeemed = 0n;
  if (redeemed.length) {
    const event = redeemed[0]!;
    if (event.eventName !== "Redeemed" || event.args.cumulativeAmount === undefined || event.args.payment === undefined || event.args.merchant === undefined) throw new Error("redemption_event_fields_missing");
    if (event.args.merchant.toLowerCase() !== input.merchant.toLowerCase()) throw new Error("redemption_event_merchant_mismatch");
    if (event.args.cumulativeAmount.toString() !== input.expected.cumulativeRedeemedAmount || event.args.payment.toString() !== input.expected.incrementalPayment) throw new Error("redemption_event_mismatch");
    cumulativeRedeemed = event.args.cumulativeAmount;
  } else if (input.expected.kind !== "release") throw new Error("redemption_event_missing");
  let released = 0n;
  if (closed.length) {
    const event = closed[0]!;
    if (event.eventName !== "SessionClosed" || event.args.reason === undefined || event.args.unusedReturned === undefined) throw new Error("session_closed_event_fields_missing");
    const expectedReason = input.expected.kind === "release" ? 2 : 1;
    if (event.args.reason !== expectedReason) throw new Error("session_closed_kind_mismatch");
    if (event.args.unusedReturned.toString() !== input.expected.releasedCollateral) throw new Error("closed_event_release_mismatch");
    released = event.args.unusedReturned;
  } else if (input.expected.releasedCollateral !== "0") throw new Error("session_closed_event_missing");
  if (input.expected.kind === "release") cumulativeRedeemed = BigInt(input.expected.cumulativeRedeemedAmount);
  return { cumulativeRedeemed, released };
}

export function verifySettlementLedgerEntry(input: { row: { session_id: string; state: string; kind: string; cumulative_amount: string;
  previous_redeemed: string | null; close: string | number; outcome_valid: string | number }; expected: { kind: "checkpoint" | "redemption" | "release";
  cumulativeRedeemedAmount: string; incrementalPayment: string; closeStatus: "open" | "closed" }; sessionId: Hex; previouslyConfirmedRedeemed: bigint }): bigint {
  const { row, expected } = input;
  const rowCumulative = BigInt(row.cumulative_amount);
  const rowPreviousRedeemed = row.previous_redeemed === null ? 0n : BigInt(row.previous_redeemed);
  const expectedKind = expected.kind === "release" ? "release" : "redeem";
  const closeFlag = Number(row.close);
  const expectedCloseFlag = expected.kind === "redemption" && expected.closeStatus === "closed" ? 1 : 0;
  const rowIncremental = expected.kind === "release" ? 0n : rowCumulative - rowPreviousRedeemed;
  if (row.session_id.toLowerCase() !== input.sessionId.toLowerCase() || row.state !== "confirmed" || row.kind !== expectedKind ||
      rowCumulative.toString() !== expected.cumulativeRedeemedAmount || rowPreviousRedeemed !== input.previouslyConfirmedRedeemed ||
      rowIncremental.toString() !== expected.incrementalPayment || ![0, 1].includes(closeFlag) ||
      closeFlag !== expectedCloseFlag || Number(row.outcome_valid) !== 1) throw new Error("settlement_ledger_receipt_mismatch");
  return rowCumulative;
}

export function verifySettlementTransactionSender(input: { from: Address; merchant: Address; kind: "checkpoint" | "redemption" | "release" }): void {
  if (input.kind !== "release" && input.from.toLowerCase() !== input.merchant.toLowerCase()) throw new Error("settlement_transaction_sender_mismatch");
}

export function verifyFinalSettlementAccounting(input: { completed: boolean; liveStatus: number; liveRedeemed: bigint; acceptedSpend: bigint;
  confirmedRedeemed: bigint; artifactRedeemed: bigint; released: bigint; artifactReleased: bigint; reservation: bigint }): void {
  if (input.completed && (input.liveStatus !== 2 || input.liveRedeemed !== input.acceptedSpend || input.confirmedRedeemed !== input.artifactRedeemed ||
      input.liveRedeemed !== input.confirmedRedeemed || input.released !== input.artifactReleased || input.released !== input.reservation - input.liveRedeemed)) {
    throw new Error("final_onchain_accounting_mismatch");
  }
}

export interface AgentVerificationOptions {
  artifactPath: string;
  attemptIndexPath: string;
  rpcUrl: string;
  vault: Address;
  expectedVaultRuntimeHash: Hex;
  merchantLedgerPath: string;
}
export interface AgentVerificationResult {
  schemaValid: true;
  chainVerified: true;
  merchantLedgerVerified: true;
  lifecycle: string;
  acceptedPaidCalls: number;
  rejectedIntelligenceObligations: number;
  validatedFindings: number;
  transcriptClaimsCryptographicallyVerified: false;
  facts: string[];
}

function rows(db: DatabaseSync, sql: string, ...params: string[]): Array<Record<string, string>> {
  return db.prepare(sql).all(...params) as Array<Record<string, string>>;
}

export async function verifyAgentRunArtifact(options: AgentVerificationOptions): Promise<AgentVerificationResult> {
  const artifact = RunArtifactSchema.parse(JSON.parse(await readFile(options.artifactPath, "utf8"))) as RunArtifact;
  const index = AttemptIndexSchema.parse(JSON.parse(await readFile(options.attemptIndexPath, "utf8")));
  if (index.runId !== artifact.metadata.runId) throw new Error("attempt_index_run_id_mismatch");
  const attempt = index.attempts.find((a) => a.attemptId === artifact.metadata.attemptId);
  if (!attempt || attempt.artifactPath.replace(/\\/g, "/") !== `evidence/attempts/${artifact.metadata.attemptId}/agent-run.json`) throw new Error("attempt_index_artifact_mismatch");
  const expectedAttemptStatus = artifact.lifecycleStatus === "completed" ? "successful" : artifact.lifecycleStatus === "failed" || artifact.lifecycleStatus === "pre_session_failure" ||
    (artifact.lifecycleStatus === "session_opened_unregistered" && artifact.events.at(-1)?.type === "run_failed") ? "failed" :
    artifact.lifecycleStatus === "interrupted" || artifact.lifecycleStatus === "pending_settlement" || artifact.lifecycleStatus === "payment_reconciliation" ||
    (artifact.lifecycleStatus === "session_opened_unregistered" && artifact.events.at(-1)?.type === "run_interrupted") ? "interrupted" : "running";
  if (attempt.status !== expectedAttemptStatus || (attempt.status === "running") !== (attempt.finishedAt === null) || attempt.startedAt !== artifact.metadata.startedAt ||
      (artifact.metadata.finishedAt !== null && attempt.finishedAt !== artifact.metadata.finishedAt)) throw new Error("attempt_index_status_mismatch");
  if (artifact.metadata.chainId !== 44005 || artifact.metadata.vault.toLowerCase() !== options.vault.toLowerCase()) throw new Error("artifact_chain_or_vault_mismatch");
  const client = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(options.rpcUrl, { timeout: 10_000, retryCount: 0 }) });
  if (await client.getChainId() !== 44005) throw new Error("unexpected_chain_id");
  const code = await client.getCode({ address: options.vault });
  if (!code || (await import("viem")).keccak256(code) !== options.expectedVaultRuntimeHash) throw new Error("vault_runtime_hash_mismatch");
  if (!artifact.session) throw new Error("agent_run_has_no_opened_session");
  const sessionId = artifact.session.sessionId as Hex;
  const opened = artifact.events.find((e) => e.type === "session_opened");
  if (opened?.type !== "session_opened" || !opened.transactionHash || !opened.blockNumber) throw new Error("session_open_receipt_reference_missing");
  const openReceipt = await client.getTransactionReceipt({ hash: opened.transactionHash as Hex });
  if (openReceipt.status !== "success" || openReceipt.blockNumber.toString() !== opened.blockNumber || openReceipt.from.toLowerCase() !== artifact.metadata.agent.toLowerCase() || openReceipt.to?.toLowerCase() !== options.vault.toLowerCase()) throw new Error("session_open_receipt_invalid");
  const openLogs = parseEventLogs({ abi: settleLayerVaultAbi, logs: openReceipt.logs, eventName: "SessionOpened", strict: true });
  const opening = openLogs.find((e) => e.args.sessionId.toLowerCase() === sessionId.toLowerCase());
  if (!opening || opening.args.mandateId.toLowerCase() !== artifact.session.mandateId.toLowerCase() ||
      opening.args.agent.toLowerCase() !== artifact.metadata.agent.toLowerCase() || opening.args.merchant.toLowerCase() !== artifact.metadata.merchant.toLowerCase() ||
      opening.args.maxAmount.toString() !== artifact.session.reservation) throw new Error("session_open_event_binding_invalid");
  const live = await readOnchainSession(client, { vaultAddress: options.vault } as never, sessionId);
  if (live.session.owner.toLowerCase() !== opening.args.owner.toLowerCase() || live.session.agent.toLowerCase() !== artifact.metadata.agent.toLowerCase() ||
      live.session.merchant.toLowerCase() !== artifact.metadata.merchant.toLowerCase() || live.session.maxAmount.toString() !== artifact.session.reservation ||
      live.session.mandateId.toLowerCase() !== artifact.session.mandateId.toLowerCase()) throw new Error("live_session_binding_invalid");

  const db = new DatabaseSync(options.merchantLedgerPath, { readOnly: true });
  try {
    const sessionRows = rows(db, "SELECT session_id,highest_accepted,max_amount,lifecycle_state FROM sessions WHERE session_id=?", sessionId.toLowerCase());
    const stored = sessionRows[0];
    if (!stored || stored.max_amount !== artifact.session.reservation || stored.highest_accepted !== artifact.budget.acceptedSpend) throw new Error("merchant_session_ledger_mismatch");
    const ledgerRequests = rows(db, "SELECT request_id,endpoint,cumulative_amount,signature,parameters_json,response_json FROM request_records WHERE session_id=? ORDER BY created_at,rowid", sessionId.toLowerCase());
    const ledgerSettlements = rows(db, "SELECT session_id,tx_hash,state,cumulative_amount,previous_redeemed,kind,close,outcome_valid FROM settlements WHERE session_id=?", sessionId.toLowerCase());
    const allPaid = [...artifact.evidence.map((x) => ({ requestId: x.requestId, toolName: x.toolName, price: x.price, cumulativeAmount: x.cumulativeAmount, signature: x.voucherSignature })),
      ...artifact.financialObligations.map((x) => ({ requestId: x.requestId, toolName: x.toolName, price: x.price, cumulativeAmount: x.cumulativeAmount, signature: x.voucherSignature }))]
      .sort((a, b) => BigInt(a.cumulativeAmount) < BigInt(b.cumulativeAmount) ? -1 : 1);
    let cumulative = 0n;
    for (const item of allPaid) {
      const price = BigInt(item.price); cumulative += price;
      if (cumulative.toString() !== item.cumulativeAmount) throw new Error("artifact_voucher_cumulative_mismatch");
      const recovered = await recoverVoucherSigner({ verifyingContract: options.vault }, { sessionId, cumulativeAmount: cumulative }, item.signature as Hex);
      if (recovered.toLowerCase() !== artifact.metadata.agent.toLowerCase()) throw new Error("voucher_signer_mismatch");
      const endpoint = { address_summary: "/v1/address-summary", token_flows: "/v1/token-flows", contract_check: "/v1/contract-check" }[item.toolName];
      const ledgerEntry = ledgerRequests.find((r) => r.request_id === item.requestId);
      if (!ledgerEntry || ledgerEntry.endpoint !== endpoint || ledgerEntry.cumulative_amount !== item.cumulativeAmount || ledgerEntry.signature.toLowerCase() !== item.signature.toLowerCase()) throw new Error("merchant_request_ledger_entry_mismatch");
      const evidence = artifact.evidence.find((e) => e.requestId === item.requestId);
      const obligation = artifact.financialObligations.find((e) => e.requestId === item.requestId);
      if (evidence) {
        const stored = JSON.parse(ledgerEntry.response_json) as { requestId?: string; sessionId?: string; price?: string; cumulativeAmount?: string; result?: Record<string, unknown> };
        const { kind: _kind, ...normalizedResult } = evidence.result;
        if (stored.requestId !== item.requestId || stored.sessionId?.toLowerCase() !== sessionId.toLowerCase() || stored.price !== item.price ||
            stored.cumulativeAmount !== item.cumulativeAmount || JSON.stringify(stored.result) !== JSON.stringify(normalizedResult)) throw new Error("merchant_response_evidence_mismatch");
        const validated = evidence.arguments;
        const args = validated.arguments as Record<string, unknown>;
        const params = JSON.parse(ledgerEntry.parameters_json) as Record<string, unknown>;
        if (params.address !== args.address || (validated.toolName === "token_flows" && ((args.fromBlock ?? null) !== (params.fromBlock ?? null) || (args.toBlock ?? null) !== (params.toBlock ?? null)))) {
          throw new Error("merchant_request_arguments_mismatch");
        }
      } else if (obligation) {
        if (!/response was lost|exceeded safe parsing limit|invalid utf8/i.test(obligation.rejectionReason)) {
          const digest = `0x${createHash("sha256").update(ledgerEntry.response_json).digest("hex")}`;
          if (digest.toLowerCase() !== obligation.responseDigest.toLowerCase()) throw new Error("rejected_service_response_digest_mismatch");
        }
      }
    }
    if (cumulative.toString() !== artifact.budget.acceptedSpend || ledgerRequests.length !== allPaid.length) throw new Error("merchant_accepted_spend_mismatch");

    const closeEvent = artifact.events.find((e) => e.type === "close_requested");
    if (closeEvent?.type === "close_requested") {
      const close = artifact.closeAuthorization;
      if (!close || closeEvent.closeAuthorization.signature !== close.signature || closeEvent.closeAuthorization.expiresAtUnix !== close.expiresAtUnix) throw new Error("close_authorization_artifact_mismatch");
      const request: CloseRequest = { sessionId, merchant: artifact.metadata.merchant as Address, finalCumulativeAmount: BigInt(close.finalCumulativeAmount), requestId: close.requestId as Hex,
        expiresAt: BigInt(close.expiresAtUnix ?? Math.floor(Date.parse(close.expiresAt) / 1000)) };
      if (request.finalCumulativeAmount.toString() !== artifact.budget.acceptedSpend) throw new Error("close_amount_does_not_match_accepted_spend");
      if ((await recoverCloseRequestSigner(options.vault, request, close.signature as Hex)).toLowerCase() !== artifact.metadata.agent.toLowerCase()) throw new Error("close_authorization_signature_invalid");
      const closeRows = rows(db, "SELECT request_id,final_cumulative_amount,expires_at,signature FROM close_requests WHERE session_id=?", sessionId.toLowerCase());
      const closeRow = closeRows.find((r) => r.request_id.toLowerCase() === request.requestId.toLowerCase());
      if (!closeRow || closeRow.final_cumulative_amount !== request.finalCumulativeAmount.toString() || closeRow.expires_at !== request.expiresAt.toString() || closeRow.signature.toLowerCase() !== close.signature.toLowerCase()) throw new Error("merchant_close_ledger_mismatch");
    }

    let confirmedRedeemed = 0n; let released = 0n;
    for (const expected of artifact.settlementReceipts) {
      const settlementRow = ledgerSettlements.find((r) => r.tx_hash.toLowerCase() === expected.transactionHash.toLowerCase());
      if (!settlementRow) throw new Error("settlement_ledger_entry_missing");
      // SQLite returns INTEGER columns as numbers; the helper normalizes both
      // numeric and textual representations while chaining persisted cumulative state.
      const nextConfirmedRedeemed = verifySettlementLedgerEntry({ row: settlementRow as { session_id: string; state: string; kind: string; cumulative_amount: string;
        previous_redeemed: string | null; close: string | number; outcome_valid: string | number }, expected, sessionId, previouslyConfirmedRedeemed: confirmedRedeemed });
      const receipt = await client.getTransactionReceipt({ hash: expected.transactionHash as Hex });
      if (receipt.status !== "success" || receipt.blockNumber.toString() !== expected.blockNumber || receipt.to?.toLowerCase() !== options.vault.toLowerCase()) throw new Error("settlement_receipt_invalid");
      verifySettlementTransactionSender({ from: receipt.from, merchant: artifact.metadata.merchant as Address, kind: expected.kind });
      const eventTotals = verifySettlementEvents({ logs: receipt.logs, vault: options.vault, merchant: artifact.metadata.merchant as Address, sessionId, expected });
      if (eventTotals.cumulativeRedeemed !== nextConfirmedRedeemed) throw new Error("settlement_event_ledger_cumulative_mismatch");
      confirmedRedeemed = nextConfirmedRedeemed;
      released += eventTotals.released;
    }
    if (artifact.settlementReceipts.length !== ledgerSettlements.filter((r) => r.state === "confirmed").length) throw new Error("settlement_ledger_receipt_count_mismatch");
    verifyFinalSettlementAccounting({ completed: artifact.lifecycleStatus === "completed", liveStatus: live.session.status, liveRedeemed: live.session.redeemed,
      acceptedSpend: BigInt(artifact.budget.acceptedSpend), confirmedRedeemed, artifactRedeemed: BigInt(artifact.budget.redeemedAmount),
      released, artifactReleased: BigInt(artifact.budget.releasedCollateral), reservation: BigInt(artifact.session.reservation) });
  } finally { db.close(); }
  return { schemaValid: true, chainVerified: true, merchantLedgerVerified: true, lifecycle: artifact.lifecycleStatus,
    acceptedPaidCalls: artifact.evidence.length, rejectedIntelligenceObligations: artifact.financialObligations.length,
    validatedFindings: artifact.report?.findings.length ?? 0, transcriptClaimsCryptographicallyVerified: false,
    facts: ["Schema relationships validated", "Session opening and settlement checked against chain receipts", "Voucher and close signatures recovered to the recorded agent", "Accepted request IDs matched the merchant SQLite ledger", "Narrative transcript claims are recorded model output and are not cryptographically verified"] };
}
