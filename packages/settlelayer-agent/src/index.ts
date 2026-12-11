import { z } from "zod";

export const SCHEMA_VERSION = "1.0.0" as const;
const decimal = z.string().regex(/^(0|[1-9][0-9]*)$/, "expected canonical unsigned decimal string");
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const signature = z.string().regex(/^0x[0-9a-fA-F]{130}$/);
const isoDate = z.string().datetime({ offset: true });
const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const safeAttemptId = z.string().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/).refine((v) => v !== "." && v !== "..", "invalid attempt id");
const positiveSafeInt = z.number().int().positive().safe();
const SAFE_TEXT = /(-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~+/-]+=*|\b(?:sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b|\b(?:[A-Z0-9_]*(?:API[_-]?KEY|PRIVATE[_-]?KEY|AUTHORIZATION|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|PASSWORD|SECRET))\s*[:=]\s*\S+)/i;
const safeText = (max: number) => z.string().max(max).refine((v) => !SAFE_TEXT.test(v), "credential-like content is not permitted");
const boundedText = (max: number, min = 1) => safeText(max).min(min);

export const RunMetadataSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION), runId: id, attemptId: safeAttemptId,
  chainId: positiveSafeInt, vault: address, agent: address, merchant: address,
  targetAddress: address, goal: boundedText(4000), modelId: boundedText(200),
  sourceCommitHash: z.string().regex(/^[0-9a-f]{40}$/).nullable().optional(), sourceTreeClean: z.boolean().nullable().optional(),
  createdAt: isoDate, startedAt: isoDate, finishedAt: isoDate.nullable(),
}).strict();
export type RunMetadata = z.infer<typeof RunMetadataSchema>;

export const SessionMetadataSchema = z.object({
  mandateId: bytes32, sessionId: bytes32, reservation: decimal, runBudget: decimal,
  serviceDeadline: isoDate, claimDeadline: isoDate,
}).strict().superRefine((v, ctx) => {
  if (BigInt(v.runBudget) > BigInt(v.reservation)) ctx.addIssue({ code: "custom", path: ["runBudget"], message: "runBudget exceeds reservation" });
});
export type SessionMetadata = z.infer<typeof SessionMetadataSchema>;

export const ToolNameSchema = z.enum(["address_summary", "token_flows", "contract_check", "get_budget"]);
const AddressToolArgsSchema = z.object({ address }).strict();
const FlowToolArgsSchema = z.object({ address, fromBlock: decimal.optional(), toBlock: decimal.optional() }).strict();
const BudgetToolArgsSchema = z.object({}).strict();
export const ValidatedArgumentsSchema = z.discriminatedUnion("toolName", [
  z.object({ toolName: z.literal("address_summary"), arguments: AddressToolArgsSchema }).strict(),
  z.object({ toolName: z.literal("token_flows"), arguments: FlowToolArgsSchema }).strict(),
  z.object({ toolName: z.literal("contract_check"), arguments: AddressToolArgsSchema }).strict(),
  z.object({ toolName: z.literal("get_budget"), arguments: BudgetToolArgsSchema }).strict(),
]);
export type ValidatedArguments = z.infer<typeof ValidatedArgumentsSchema>;

const SummaryResultSchema = z.object({
  kind: z.literal("address_summary"), address, chainId: z.number().int().positive().safe(),
  observedAtBlock: decimal, observedAtBlockHash: bytes32, accountClassification: z.enum(["contract", "eoa"]),
  accountClassificationBasis: boundedText(500), range: z.object({ fromBlock: decimal, toBlock: decimal }).strict(),
  outgoingTransactionCount: decimal, nativeBalanceWei: decimal,
  tusd8: z.object({ address, decimals: z.number().int().min(0).max(255), balanceBaseUnits: decimal,
    balanceDisplay: boundedText(100, 0), inboundBaseUnitsInRange: decimal, outboundBaseUnitsInRange: decimal,
    transferCountInRange: decimal }).strict(), observation: boundedText(300),
}).strict();
const TokenFlowsResultSchema = z.object({
  kind: z.literal("token_flows"), address, chainId: z.number().int().positive().safe(), tokenAddress: address,
  tokenDecimals: z.number().int().min(0).max(255), fromBlock: decimal, toBlock: decimal,
  observedAtBlockHash: bytes32, observedAtBlock: decimal, inboundBaseUnits: decimal, outboundBaseUnits: decimal,
  transferCount: decimal, topCounterparties: z.array(z.object({ address, inboundBaseUnits: decimal,
    outboundBaseUnits: decimal, transferCount: decimal }).strict()).max(10),
}).strict();
const ContractCheckResultSchema = z.object({
  kind: z.literal("contract_check"), address, chainId: z.number().int().positive().safe(),
  observedAtBlock: decimal, observedAtBlockHash: bytes32, isContract: z.boolean(), bytecodeLength: decimal,
  bytecodeHash: bytes32, indicators: z.array(boundedText(200)).max(32), interpretation: boundedText(300),
}).strict();
export const ServiceResultSchema = z.discriminatedUnion("kind", [SummaryResultSchema, TokenFlowsResultSchema, ContractCheckResultSchema]);
export type ServiceResult = z.infer<typeof ServiceResultSchema>;
export const BudgetSnapshotSchema = z.object({ reservation: decimal, runBudget: decimal, acceptedSpend: decimal,
  remainingRunBudget: decimal, redeemedAmount: decimal, releasedCollateral: decimal }).strict();
export const RunSpendLimitSchema = z.object({ acceptedSpend: decimal, runBudget: decimal }).strict().superRefine((v, ctx) => {
  if (BigInt(v.acceptedSpend) > BigInt(v.runBudget)) ctx.addIssue({ code: "custom", path: ["acceptedSpend"], message: "acceptedSpend exceeds runBudget" });
});

const JsonValueSchema: z.ZodType<unknown> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number().finite(), safeText(2000),
  z.array(JsonValueSchema).max(100), z.record(z.string().max(128), JsonValueSchema).refine((v) => Object.keys(v).length <= 100),
]));
const jsonDepthOkay = (value: unknown, depth = 0): boolean => {
  if (depth > 8) return false;
  if (Array.isArray(value)) return value.length <= 100 && value.every((v) => jsonDepthOkay(v, depth + 1));
  if (value !== null && typeof value === "object") return Object.keys(value).length <= 100 && Object.entries(value).every(([k, v]) => !["__proto__", "prototype", "constructor"].includes(k) && jsonDepthOkay(v, depth + 1));
  return typeof value === "string" ? !SAFE_TEXT.test(value) && value.length <= 2000 : true;
};
export const CitationSchema = z.object({
  evidenceId: id,
  field: z.string().min(1).max(256).regex(/^(?:[A-Za-z][A-Za-z0-9]*|[0-9]+)(?:\.(?:[A-Za-z][A-Za-z0-9]*|[0-9]+))*$/)
    .refine((v) => !v.split(".").some((p) => ["__proto__", "prototype", "constructor"].includes(p)), "unsafe citation path"),
  value: JsonValueSchema,
}).strict().refine((v) => jsonDepthOkay(v.value), "citation value exceeds limits or contains forbidden keys");
export const FindingSchema = z.object({ findingId: id, title: boundedText(300), statement: boundedText(4000), citations: z.array(CitationSchema).min(1).max(30) }).strict();
const RejectionReasonSchema = z.enum(["missing_citation", "unknown_evidence", "unknown_field", "value_mismatch", "unsupported_claim", "malformed_citation", "invalid_arguments", "unsupported_tool"]);
export const RejectedFindingSchema = z.object({ finding: JsonValueSchema, rejectionReasons: z.array(RejectionReasonSchema).min(1).max(8) }).strict().refine((v) => jsonDepthOkay(v.finding), "rejected finding exceeds limits or contains forbidden keys");
export const ReportSchema = z.object({ summary: boundedText(8000), findings: z.array(FindingSchema).max(100), rejectedFindings: z.array(RejectedFindingSchema).max(100) }).strict();

export interface ReportValidationResult { accepted: z.infer<typeof FindingSchema>[]; rejected: z.infer<typeof RejectedFindingSchema>[] }
export interface EvidenceFieldCatalogEntry { evidenceId: string; fields: Array<{ field: string; value: unknown }> }
/** Bounded catalog of primitive leaves, using the validator's canonical dot paths. */
export function buildEvidenceFieldCatalog(evidence: readonly z.infer<typeof EvidenceRecordSchema>[]): EvidenceFieldCatalogEntry[] {
  const walk = (value: unknown, path: string, out: Array<{ field: string; value: unknown }>) => {
    if (Array.isArray(value)) { value.forEach((item, i) => walk(item, path ? `${path}.${i}` : String(i), out)); return; }
    if (value !== null && typeof value === "object") { for (const [key, item] of Object.entries(value)) walk(item, path ? `${path}.${key}` : key, out); return; }
    if (path) out.push({ field: path, value });
  };
  return evidence.map((record) => { const fields: Array<{ field: string; value: unknown }> = []; walk(record.result, "", fields);
    if (fields.length > 512) throw new Error("evidence_field_catalog_limit_exceeded"); return { evidenceId: record.evidenceId, fields }; });
}
export function validateReportAgainstEvidence(input: unknown, evidence: readonly z.infer<typeof EvidenceRecordSchema>[]): ReportValidationResult {
  const parsed = ReportSchema.safeParse(input);
  if (!parsed.success) return { accepted: [], rejected: [{ finding: "[malformed report omitted]", rejectionReasons: ["malformed_citation"] }] };
  const accepted: z.infer<typeof FindingSchema>[] = [];
  const rejected = [...parsed.data.rejectedFindings];
  for (const candidate of parsed.data.findings as unknown[]) {
    const finding = FindingSchema.safeParse(candidate);
    if (!finding.success) {
      rejected.push({ finding: "[malformed finding omitted]", rejectionReasons: ["malformed_citation"] });
      continue;
    }
    let reason: z.infer<typeof RejectionReasonSchema> | undefined;
    for (const citation of finding.data.citations) {
      const record = evidence.find((item) => item.evidenceId === citation.evidenceId);
      if (!record) { reason = "unknown_evidence"; break; }
      let value: unknown = record.result;
      for (const segment of citation.field.split(".")) {
        if (["__proto__", "prototype", "constructor"].includes(segment)) { reason = "unknown_field"; value = undefined; break; }
        if (value === null || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, segment)) { reason = "unknown_field"; value = undefined; break; }
        value = (value as Record<string, unknown>)[segment];
      }
      if (reason) break;
      if (!structuralEqual(value, citation.value)) { reason = "value_mismatch"; break; }
    }
    if (reason) rejected.push({ finding: finding.data, rejectionReasons: [reason] });
    else accepted.push(finding.data);
  }
  return { accepted, rejected: rejected.slice(0, 100) };
}

const EventBase = { eventId: id, sequence: positiveSafeInt, timestamp: isoDate, runId: id, attemptId: safeAttemptId };
const event = <T extends string, S extends z.ZodRawShape>(type: T, payload: S) => z.object({ ...EventBase, type: z.literal(type), ...payload }).strict();
const ReceiptSchema = z.object({ transactionHash: bytes32, status: z.literal("confirmed"), kind: z.enum(["checkpoint", "redemption", "release"]),
  blockNumber: decimal, cumulativeRedeemedAmount: decimal, incrementalPayment: decimal, closeStatus: z.enum(["open", "closed"]),
  releasedCollateral: decimal, confirmedAt: isoDate }).strict();
export const RunEventSchema = z.discriminatedUnion("type", [
  event("run_started", {}),
  event("session_opened", { sessionId: bytes32, reservation: decimal, transactionHash: bytes32.optional(), blockNumber: decimal.optional(), acceptedOffchain: z.literal(false), settlementConfirmed: z.literal(false) }),
  event("session_registered", { sessionId: bytes32, registeredAtBlock: decimal, acceptedOffchain: z.literal(false), settlementConfirmed: z.literal(false) }),
  event("model_response", { responseId: id, modelId: boundedText(200).optional(), outputText: safeText(32000), tokenUsage: z.object({ input: decimal, output: decimal, total: decimal }).strict() }),
  event("tool_requested", { toolCallId: id, request: ValidatedArgumentsSchema }),
  event("tool_rejected", { toolCallId: id, requestedToolName: safeText(100), rejectionCode: z.enum(["unknown_tool", "malformed_arguments", "target_mismatch", "budget_exceeded", "merchant_rejected", "transport_ambiguous"]), reason: boundedText(500) }),
  event("tool_retry", { toolCallId: id, requestId: id, retryOfRequestId: id, reason: boundedText(300) }),
  event("payment_pending", { toolCallId: id, toolName: z.enum(["address_summary", "token_flows", "contract_check"]), requestId: id,
    arguments: ValidatedArgumentsSchema, price: decimal, cumulativeAmount: decimal, voucherSignature: signature, createdAt: isoDate }),
  event("tool_completed", { toolCallId: id, toolName: ToolNameSchema, requestId: id, result: z.union([ServiceResultSchema, BudgetSnapshotSchema]),
    paid: z.boolean(), acceptedOffchain: z.boolean(), settlementConfirmed: z.literal(false), evidenceId: id.nullable(),
    arguments: ValidatedArgumentsSchema, observedBlock: decimal.nullable(), price: decimal, cumulativeAmount: decimal.nullable(), voucherSignature: signature.nullable() }),
  event("paid_result_rejected", { toolCallId: id, toolName: z.enum(["address_summary", "token_flows", "contract_check"]), requestId: id,
    arguments: ValidatedArgumentsSchema, price: decimal, cumulativeAmount: decimal, voucherSignature: signature,
    responseDigest: bytes32, rejectionReason: boundedText(500), acceptedOffchain: z.literal(true), settlementConfirmed: z.literal(false) }),
  event("budget_updated", { accounting: z.object({ reservation: decimal, acceptedSpend: decimal, remainingRunBudget: decimal, redeemedAmount: decimal, releasedCollateral: decimal }).strict() }),
  event("report_validation", { accepted: z.array(FindingSchema).max(100), rejected: z.array(RejectedFindingSchema).max(100) }),
  event("close_requested", { closeAuthorization: z.object({ requestId: bytes32, finalCumulativeAmount: decimal, expiresAt: isoDate, expiresAtUnix: positiveSafeInt.optional(), signature }).strict(), acceptedOffchain: z.literal(false), settlementConfirmed: z.literal(false) }),
  event("close_accepted", { requestId: bytes32, acceptedAt: isoDate, acceptedOffchain: z.literal(true), settlementConfirmed: z.literal(false) }),
  event("settlement_pending", { intentId: id, kind: z.enum(["checkpoint", "redemption", "release"]), cumulativeRedeemedAmount: decimal, transactionHash: bytes32.nullable(), acceptedOffchain: z.literal(true), settlementConfirmed: z.literal(false) }),
  event("settlement_confirmed", { receipt: ReceiptSchema, acceptedOffchain: z.literal(true), settlementConfirmed: z.literal(true) }),
  event("run_completed", { report: ReportSchema }),
  event("run_failed", { code: id, message: boundedText(1000) }),
  event("run_interrupted", { reason: boundedText(500) }),
]);
export type RunEvent = z.infer<typeof RunEventSchema>;

export const EvidenceRecordSchema = z.object({ evidenceId: id, toolName: z.enum(["address_summary", "token_flows", "contract_check"]),
  requestId: id, arguments: ValidatedArgumentsSchema, observedBlock: decimal, price: decimal, cumulativeAmount: decimal,
  voucherSignature: signature, result: ServiceResultSchema }).strict();
export const FinancialObligationSchema = z.object({ toolName: z.enum(["address_summary", "token_flows", "contract_check"]), requestId: id,
  arguments: ValidatedArgumentsSchema, price: decimal, cumulativeAmount: decimal, voucherSignature: signature,
  responseDigest: bytes32, rejectionReason: boundedText(500) }).strict();
export const BudgetAccountingSchema = z.object({ reservation: decimal, acceptedSpend: decimal, remainingRunBudget: decimal, redeemedAmount: decimal, releasedCollateral: decimal }).strict();
export const FinancialRecoverySchema = z.object({
  state: z.enum(["not_started", "status_checked", "close_authorized", "close_accepted", "closed_offchain", "pending_release", "settled", "blocked", "unavailable"]),
  failureClassification: z.enum(["failed", "interrupted", "successful"]).nullable(),
  authorizedCumulativeAmount: decimal.nullable(),
  merchantHighestAccepted: decimal.nullable(),
  onchainRedeemed: decimal.nullable(),
  claimDeadline: decimal.nullable(),
  pendingCollateralRelease: z.boolean(),
  closeAttempts: z.number().int().min(0).max(2),
  closeAuthorization: z.object({ requestId: bytes32, finalCumulativeAmount: decimal, expiresAtUnix: positiveSafeInt, signature }).strict().nullable(),
  closeHistory: z.array(z.object({ requestId: bytes32, finalCumulativeAmount: decimal, expiresAtUnix: positiveSafeInt, signature,
    responseStatus: z.number().int().min(100).max(599).nullable(), responseBody: safeText(4000).nullable() }).strict()).max(2),
  merchantResponses: z.array(z.object({ status: z.number().int().min(100).max(599), body: safeText(4000) }).strict()).max(4),
  lastError: safeText(300).nullable(),
}).strict();
export const TranscriptSchema = z.array(z.object({ role: z.enum(["system", "user", "assistant", "tool"]), content: safeText(8000) }).strict()).max(200);
const LifecycleStatusSchema = z.enum(["pre_session_failure", "session_opened_unregistered", "session_registered", "payment_reconciliation", "interrupted", "failed", "pending_settlement", "completed"]);
export const RunArtifactSchema = z.object({
  metadata: RunMetadataSchema, lifecycleStatus: LifecycleStatusSchema, session: SessionMetadataSchema.nullable(),
  events: z.array(RunEventSchema).min(1).max(2000), evidence: z.array(EvidenceRecordSchema).max(300), financialObligations: z.array(FinancialObligationSchema).max(100), budget: BudgetAccountingSchema,
  closeAuthorization: z.object({ requestId: bytes32, finalCumulativeAmount: decimal, expiresAt: isoDate, expiresAtUnix: positiveSafeInt.optional(), signature }).strict().nullable(),
  financialRecovery: FinancialRecoverySchema.optional(),
  settlementReceipts: z.array(ReceiptSchema).max(100), report: ReportSchema.nullable(), transcript: TranscriptSchema,
  tokenUsage: z.object({ input: decimal, output: decimal, total: decimal }).strict(),
}).strict().superRefine((a, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  const ev = a.events;
  if (ev[0]?.type !== "run_started") issue(["events", 0], "first event must be run_started");
  const terminal = ev.filter((e) => ["run_completed", "run_failed", "run_interrupted"].includes(e.type));
  if (terminal.length > 1 || (terminal.length === 1 && ev.at(-1) !== terminal[0])) issue(["events"], "at most one terminal event must occur last");
  const ids = ev.map((e) => e.eventId);
  if (new Set(ids).size !== ids.length) issue(["events"], "event IDs must be unique");
  for (let i = 0; i < ev.length; i++) {
    const e = ev[i]!;
    if (e.runId !== a.metadata.runId || e.attemptId !== a.metadata.attemptId) issue(["events", i], "event metadata must match artifact metadata");
    if (e.sequence !== i + 1) issue(["events", i, "sequence"], "sequence must be contiguous and ordered");
    if (i && Date.parse(e.timestamp) < Date.parse(ev[i - 1]!.timestamp)) issue(["events", i, "timestamp"], "event timestamps must be monotonic");
  }
  const b = a.budget;
  if (a.session === null) {
    if (a.lifecycleStatus !== "pre_session_failure" && a.lifecycleStatus !== "failed" && a.lifecycleStatus !== "interrupted") issue(["session"], "session may be absent only before opening or for failure/interruption");
    if (a.lifecycleStatus === "pre_session_failure" && !ev.some((e) => e.type === "run_failed")) issue(["events"], "pre-session failure requires run_failed");
  } else {
    const openedAt = ev.findIndex((e) => e.type === "session_opened");
    const registeredAt = ev.findIndex((e) => e.type === "session_registered");
    if (openedAt < 0) issue(["events"], "session metadata requires session_opened event");
    if (openedAt >= 0 && ev[openedAt]?.type === "session_opened" && ev[openedAt].sessionId !== a.session.sessionId) issue(["events", openedAt], "opened session ID must match session metadata");
    if (registeredAt >= 0 && registeredAt <= openedAt) issue(["events", registeredAt], "session registration must follow session opening");
    if (registeredAt >= 0 && ev[registeredAt]?.type === "session_registered" && ev[registeredAt].sessionId !== a.session.sessionId) issue(["events", registeredAt], "registered session ID must match session metadata");
    if (a.lifecycleStatus === "session_opened_unregistered" && (openedAt < 0 || registeredAt >= 0)) issue(["lifecycleStatus"], "opened-unregistered state requires open and no registration");
    if (["session_registered", "payment_reconciliation", "pending_settlement", "completed"].includes(a.lifecycleStatus) && registeredAt < 0) issue(["lifecycleStatus"], "this lifecycle state requires registered session");
    if (a.lifecycleStatus === "pending_settlement" && !ev.some((e) => e.type === "settlement_pending")) issue(["lifecycleStatus"], "pending settlement state requires a pending settlement event");
    if (a.lifecycleStatus === "payment_reconciliation" && !ev.some((e) => e.type === "payment_pending")) issue(["lifecycleStatus"], "ambiguous payment state requires a persisted payment_pending event");
    if (b.reservation !== a.session.reservation) issue(["budget", "reservation"], "budget reservation must equal session reservation");
    if (BigInt(a.session.runBudget) > BigInt(a.session.reservation)) issue(["session", "runBudget"], "runBudget exceeds reservation");
    const spendLimit = RunSpendLimitSchema.safeParse({ acceptedSpend: b.acceptedSpend, runBudget: a.session.runBudget });
    if (!spendLimit.success) issue(["budget", "acceptedSpend"], "acceptedSpend exceeds runBudget");
    if (BigInt(b.redeemedAmount) > BigInt(b.acceptedSpend)) issue(["budget", "redeemedAmount"], "redeemedAmount exceeds acceptedSpend");
    if (BigInt(b.redeemedAmount) + BigInt(b.releasedCollateral) > BigInt(a.session.reservation)) issue(["budget"], "redeemed and released exceed reservation");
    if (BigInt(b.remainingRunBudget) !== BigInt(a.session.runBudget) - BigInt(b.acceptedSpend)) issue(["budget", "remainingRunBudget"], "remainingRunBudget must equal runBudget minus acceptedSpend");
  }
  if (BigInt(a.tokenUsage.input) + BigInt(a.tokenUsage.output) !== BigInt(a.tokenUsage.total)) issue(["tokenUsage", "total"], "total token usage must equal input plus output");
  const modelUsage = ev.filter((e) => e.type === "model_response").reduce((sum, e) => ({ input: sum.input + BigInt(e.tokenUsage.input), output: sum.output + BigInt(e.tokenUsage.output), total: sum.total + BigInt(e.tokenUsage.total) }), { input: 0n, output: 0n, total: 0n });
  if (modelUsage.input !== BigInt(a.tokenUsage.input) || modelUsage.output !== BigInt(a.tokenUsage.output) || modelUsage.total !== BigInt(a.tokenUsage.total)) issue(["tokenUsage"], "top-level token usage must equal summed model response usage");
  if (JSON.stringify(a).length > 2_000_000) issue([], "artifact exceeds 2 MiB serialized payload limit");

  const paidEvents = ev.filter((e): e is Extract<RunEvent, { type: "tool_completed" }> => e.type === "tool_completed" && e.paid);
  const rejectedPaid = ev.filter((e): e is Extract<RunEvent, { type: "paid_result_rejected" }> => e.type === "paid_result_rejected");
  for (const [i, e] of ev.entries()) if (e.type === "tool_completed") {
    const isBudget = e.toolName === "get_budget";
    if (isBudget && (e.paid || e.acceptedOffchain || e.evidenceId !== null || e.price !== "0" || e.cumulativeAmount !== null || e.voucherSignature !== null || e.observedBlock !== null || !BudgetSnapshotSchema.safeParse(e.result).success)) issue(["events", i], "get_budget is read-only and cannot carry paid evidence or voucher fields");
    if (!isBudget && (!e.paid || !e.acceptedOffchain || e.evidenceId === null || e.cumulativeAmount === null || e.voucherSignature === null || e.observedBlock === null || !ServiceResultSchema.safeParse(e.result).success)) issue(["events", i], "paid merchant tool completion requires paid evidence fields");
    if (e.arguments.toolName !== e.toolName) issue(["events", i, "arguments"], "completed tool arguments must match tool name");
    const requested = ev.slice(0, i).some((prior) => prior.type === "tool_requested" && prior.toolCallId === e.toolCallId && structuralEqual(prior.request, e.arguments));
    if (!requested) issue(["events", i], "completed tool call must follow a matching validated request event");
  }
  const paymentPendingEvents = ev.filter((e) => e.type === "payment_pending");
  if (paymentPendingEvents.length > 1) issue(["events"], "only one ambiguous payment may be pending at a time");
  for (const [i, e] of ev.entries()) if (e.type === "payment_pending") {
    const alreadyAccounted = a.evidence.some((item) => item.requestId === e.requestId && item.cumulativeAmount === e.cumulativeAmount) ||
      a.financialObligations.some((item) => item.requestId === e.requestId && item.cumulativeAmount === e.cumulativeAmount);
    if (e.arguments.toolName !== e.toolName || (!alreadyAccounted && BigInt(e.cumulativeAmount) !== BigInt(b.acceptedSpend) + BigInt(e.price))) issue(["events", i], "pending payment must match its tool and next unaccepted amount, or a reconciled obligation");
  }
  const paidEvidence = a.evidence;
  const evidenceIds = paidEvidence.map((x) => x.evidenceId);
  const requestIds = paidEvidence.map((x) => x.requestId);
  if (new Set(evidenceIds).size !== evidenceIds.length) issue(["evidence"], "evidence IDs must be unique");
  if (new Set(requestIds).size !== requestIds.length) issue(["evidence"], "accepted request IDs must be unique");
  const seenEvidence = new Set<string>(); let acceptedPrices = 0n;
  for (let i = 0; i < paidEvents.length; i++) {
    const pe = paidEvents[i]!; const record = paidEvidence.find((x) => x.evidenceId === pe.evidenceId && x.requestId === pe.requestId);
    if (!record) { issue(["events"], "each accepted paid tool event must bind exactly one evidence record"); continue; }
    if (seenEvidence.has(record.evidenceId)) issue(["events"], "paid evidence must bind exactly one completed event");
    seenEvidence.add(record.evidenceId);
    const priceByTool = { address_summary: 2000n, token_flows: 5000n, contract_check: 3000n } as const;
    if (!(record.toolName in priceByTool) || BigInt(record.price) !== priceByTool[record.toolName] || BigInt(pe.price) !== BigInt(record.price)) issue(["evidence"], "merchant price mismatch");
    acceptedPrices += BigInt(record.price);
    if (record.requestId !== pe.requestId || pe.acceptedOffchain !== true || pe.evidenceId !== record.evidenceId || pe.settlementConfirmed !== false) issue(["events"], "paid call event and evidence binding mismatch");
    if (record.toolName !== pe.toolName || record.toolName !== record.arguments.toolName || record.arguments.toolName !== pe.arguments.toolName) issue(["evidence"], "tool names must agree");
    if (record.observedBlock !== pe.observedBlock || record.result.observedAtBlock !== record.observedBlock) issue(["evidence"], "observed block must match service result and event");
    if (record.result.kind !== record.toolName) issue(["evidence"], "tool result kind mismatch");
    const argAddress = record.arguments.toolName === "get_budget" ? null : record.arguments.arguments.address;
    if (argAddress !== a.metadata.targetAddress || record.result.address !== argAddress) issue(["evidence"], "tool target address mismatch");
    if (!structuralEqual(record.arguments, pe.arguments) || !structuralEqual(record.result, pe.result) || record.voucherSignature !== pe.voucherSignature) issue(["evidence"], "paid arguments, normalized result and public voucher signature must match event");
  }
  if (seenEvidence.size !== paidEvidence.length || paidEvidence.length !== paidEvents.length) issue(["evidence"], "evidence must map one-to-one to accepted paid calls");
  const obligationIds = a.financialObligations.map((o) => o.requestId);
  if (new Set(obligationIds).size !== obligationIds.length || obligationIds.length !== rejectedPaid.length) issue(["financialObligations"], "rejected intelligence obligations must be unique and match rejected paid events");
  for (const obligation of a.financialObligations) {
    const eventRecord = rejectedPaid.find((e) => e.requestId === obligation.requestId);
    if (!eventRecord || eventRecord.toolName !== obligation.toolName || !structuralEqual(eventRecord.arguments, obligation.arguments) ||
        eventRecord.price !== obligation.price || eventRecord.cumulativeAmount !== obligation.cumulativeAmount ||
        eventRecord.voucherSignature !== obligation.voucherSignature || eventRecord.responseDigest !== obligation.responseDigest ||
        eventRecord.rejectionReason !== obligation.rejectionReason) issue(["financialObligations"], "financial obligation must match its rejected intelligence event");
  }
  const rejectedPriceTotal = a.financialObligations.reduce((sum, o) => sum + BigInt(o.price), 0n);
  let cumulativePaid = 0n;
  const paidChronology: Array<{ requestId: string; toolName: keyof typeof fixedPrice; price: string; cumulativeAmount: string }> = [];
  for (const e of ev) {
    if (e.type === "tool_completed" && e.paid) paidChronology.push({ requestId: e.requestId, toolName: e.toolName as keyof typeof fixedPrice, price: e.price, cumulativeAmount: e.cumulativeAmount ?? "0" });
    else if (e.type === "paid_result_rejected") paidChronology.push({ requestId: e.requestId, toolName: e.toolName, price: e.price, cumulativeAmount: e.cumulativeAmount });
  }
  const fixedPrice = { address_summary: 2000n, token_flows: 5000n, contract_check: 3000n } as const;
  for (const entry of paidChronology) {
    const record = paidEvidence.find((x) => x.requestId === entry.requestId) ?? a.financialObligations.find((x) => x.requestId === entry.requestId);
    if (!record) continue;
    cumulativePaid += BigInt(record.price);
    if (BigInt(record.price) !== fixedPrice[record.toolName] || BigInt(record.cumulativeAmount) !== cumulativePaid || entry.cumulativeAmount !== record.cumulativeAmount) issue(["events"], "accepted cumulative payment must reconcile in event acceptance order");
  }
  const requestIdsAll = [...requestIds, ...a.financialObligations.map((o) => o.requestId)];
  if (new Set(requestIdsAll).size !== requestIdsAll.length) issue(["evidence"], "accepted request IDs must be globally unique");
  const totalAcceptedPrice = acceptedPrices + rejectedPriceTotal;
  if (a.session && totalAcceptedPrice !== BigInt(b.acceptedSpend)) issue(["budget", "acceptedSpend"], "accepted prices and rejected intelligence obligations must sum to acceptedSpend");
  const retries = ev.filter((e) => e.type === "tool_retry");
  for (const r of retries) {
    const hasOriginalRequest = ev.some((prior) => prior.type === "tool_requested" && prior.toolCallId === r.toolCallId);
    if (r.requestId !== r.retryOfRequestId || !hasOriginalRequest) issue(["events"], "retry must reuse its original request ID and refer to an existing tool request");
  }
  if (paidEvents.some((e) => e.toolName === "get_budget" || !("kind" in e.result) || e.result.kind !== e.toolName)) issue(["events"], "tool name and normalized result kind must agree");

  const citations = (findings: readonly z.infer<typeof FindingSchema>[], path: (string | number)[]) => findings.forEach((f, fi) => f.citations.forEach((c, ci) => {
    const rec = paidEvidence.find((x) => x.evidenceId === c.evidenceId);
    const issuePath = [...path, fi, "citations", ci];
    if (!rec) { issue(issuePath, "citation evidenceId is unresolved"); return; }
    let value: unknown = rec.result;
    for (const part of c.field.split(".")) {
      if (value === null || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, part)) { value = undefined; break; }
      value = (value as Record<string, unknown>)[part];
    }
    if (value === undefined || !structuralEqual(value, c.value)) issue(issuePath, "citation field/value does not resolve to recorded evidence");
  }));
  ev.forEach((e, i) => { if (e.type === "report_validation") citations(e.accepted, ["events", i, "accepted"]); });
  if (a.report) citations(a.report.findings, ["report", "findings"]);

  const receipts = ev.filter((e) => e.type === "settlement_confirmed").map((e) => e.receipt);
  if (receipts.length !== a.settlementReceipts.length || receipts.some((r, i) => !structuralEqual(r, a.settlementReceipts[i]))) issue(["settlementReceipts"], "settlement receipt list must match settlement events in order");
  let lastRedeemed = 0n;
  for (const [i, r] of a.settlementReceipts.entries()) {
    if (BigInt(r.cumulativeRedeemedAmount) - lastRedeemed !== BigInt(r.incrementalPayment)) issue(["settlementReceipts", i], "receipt incremental payment does not reconcile");
    if (i > 0 && BigInt(r.cumulativeRedeemedAmount) < lastRedeemed) issue(["settlementReceipts", i], "receipt cumulative redeemed amount cannot decrease");
    lastRedeemed = BigInt(r.cumulativeRedeemedAmount);
  }
  const receiptReleased = a.settlementReceipts.reduce((sum, r) => sum + BigInt(r.releasedCollateral), 0n);
  if (receiptReleased !== BigInt(b.releasedCollateral)) issue(["budget", "releasedCollateral"], "released collateral must equal confirmed receipt releases");
  if (a.settlementReceipts.length && BigInt(b.redeemedAmount) !== lastRedeemed) issue(["budget", "redeemedAmount"], "confirmed redeemed total must match latest receipt");

  if (a.lifecycleStatus === "completed") {
    const opened = ev.findIndex((e) => e.type === "session_opened");
    const registered = ev.findIndex((e) => e.type === "session_registered");
    const validated = ev.findIndex((e) => e.type === "report_validation" && e.accepted.length > 0);
    const closeReq = ev.findIndex((e) => e.type === "close_requested");
    const closeAccepted = ev.findIndex((e) => e.type === "close_accepted");
    const closeEvent = closeReq >= 0 ? ev[closeReq] : null;
    for (const [eventIndex, paidEvent] of ev.entries()) {
      if (paidEvent.type === "tool_completed" && paidEvent.paid && (registered < 0 || eventIndex <= registered || closeReq < 0 || eventIndex >= closeReq)) {
        issue(["events", eventIndex], "paid completion must follow registration and precede close request");
      }
    }
    if (closeEvent?.type === "close_requested" && (a.closeAuthorization === null || !structuralEqual(closeEvent.closeAuthorization, a.closeAuthorization) || closeEvent.closeAuthorization.finalCumulativeAmount !== b.acceptedSpend || closeEvent.closeAuthorization.expiresAtUnix === undefined)) issue(["closeAuthorization"], "accepted signed close request must match artifact, preserve integer expiry and equal accepted cumulative spend");
    const closeAcceptedEvent = closeAccepted >= 0 ? ev[closeAccepted] : null;
    if (closeEvent?.type !== "close_requested" || closeAcceptedEvent?.type !== "close_accepted" || closeAcceptedEvent.requestId !== closeEvent.closeAuthorization.requestId) issue(["events"], "signed close request must be accepted with the same request ID");
    const finalReceipt = a.settlementReceipts.at(-1);
    const lastPaid = ev.reduce((last, e, i) => e.type === "tool_completed" && e.paid ? i : last, -1);
    const finalSettlement = ev.reduce((last, e, i) => e.type === "settlement_confirmed" ? i : last, -1);
    if (!a.session || opened < 0 || registered <= opened || paidEvents.length < 3 || validated <= lastPaid || !a.report || closeReq < validated || closeAccepted <= closeReq || finalSettlement <= closeAccepted || !finalReceipt || !["redemption", "release"].includes(finalReceipt.kind) || finalReceipt.closeStatus !== "closed" || ev.at(-1)?.type !== "run_completed") issue(["lifecycleStatus"], "successful completion is missing required session, paid calls, report, close, or final settlement lifecycle");
    if (a.session && (BigInt(b.redeemedAmount) !== BigInt(b.acceptedSpend) || BigInt(b.releasedCollateral) !== BigInt(a.session.reservation) - BigInt(b.redeemedAmount))) issue(["budget"], "completed accounting must redeem accepted spend and release the reservation remainder");
    const lastValidation = [...ev].reverse().find((e) => e.type === "report_validation");
    if (!lastValidation || lastValidation.type !== "report_validation" || !a.report || !structuralEqual(lastValidation.accepted, a.report.findings)) issue(["report"], "final findings must match the latest validated findings");
    const terminal = ev.at(-1);
    if (terminal?.type !== "run_completed" || !a.report || !structuralEqual(terminal.report, a.report)) issue(["report"], "terminal report must exactly match top-level validated report");
    if (a.metadata.finishedAt === null || Date.parse(a.metadata.finishedAt) < Date.parse(ev.at(-1)!.timestamp)) issue(["metadata", "finishedAt"], "completed run must have a finish time after terminal event");
  }
  if (a.lifecycleStatus === "failed" && ev.at(-1)?.type !== "run_failed") issue(["lifecycleStatus"], "failed state requires terminal run_failed event");
  if (a.lifecycleStatus === "interrupted" && ev.at(-1)?.type !== "run_interrupted") issue(["lifecycleStatus"], "interrupted state requires terminal run_interrupted event");
  if (a.lifecycleStatus === "pre_session_failure" && a.session !== null) issue(["session"], "pre-session failure must not have session metadata");
});
export type RunArtifact = z.infer<typeof RunArtifactSchema>;

function structuralEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => structuralEqual(v, b[i]));
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    const ak = Object.keys(a as object).sort(); const bk = Object.keys(b as object).sort();
    return ak.length === bk.length && ak.every((k, i) => k === bk[i] && structuralEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return false;
}

export const AttemptIndexSchema = z.object({ schemaVersion: z.literal(SCHEMA_VERSION), runId: id,
  attempts: z.array(z.object({ attemptId: safeAttemptId, index: positiveSafeInt, status: z.enum(["running", "successful", "failed", "interrupted"]),
    startedAt: isoDate, finishedAt: isoDate.nullable(), artifactPath: z.string().max(256), failureCode: id.nullable() }).strict()).min(1).max(3),
}).strict().superRefine((v, ctx) => {
  const indexes = v.attempts.map((x) => x.index); const ids = v.attempts.map((x) => x.attemptId); const paths = v.attempts.map((x) => x.artifactPath);
  if (new Set(indexes).size !== indexes.length || indexes.some((n, i) => n !== i + 1)) ctx.addIssue({ code: "custom", path: ["attempts"], message: "attempt indexes must be unique, ordered, contiguous and one-based" });
  if (new Set(ids).size !== ids.length || new Set(paths).size !== paths.length) ctx.addIssue({ code: "custom", path: ["attempts"], message: "attempt IDs and artifact paths must be unique" });
  if (v.attempts.filter((x) => x.status === "successful").length > 1) ctx.addIssue({ code: "custom", path: ["attempts"], message: "only one attempt may be successful" });
  for (const [i, a] of v.attempts.entries()) {
    if (a.artifactPath !== `evidence/attempts/${a.attemptId}/agent-run.json`) ctx.addIssue({ code: "custom", path: ["attempts", i, "artifactPath"], message: "artifact path must correspond exactly to attempt ID" });
    if (a.status === "running" && a.finishedAt !== null) ctx.addIssue({ code: "custom", path: ["attempts", i], message: "running attempt cannot have finishedAt" });
    if (a.status !== "running" && a.finishedAt === null) ctx.addIssue({ code: "custom", path: ["attempts", i], message: "finished attempt requires finishedAt" });
    if ((a.status === "failed") !== (a.failureCode !== null)) ctx.addIssue({ code: "custom", path: ["attempts", i, "failureCode"], message: "only failed attempts have failureCode" });
    if (a.finishedAt && Date.parse(a.finishedAt) < Date.parse(a.startedAt)) ctx.addIssue({ code: "custom", path: ["attempts", i], message: "attempt finish precedes start" });
  }
});
export type AttemptIndex = z.infer<typeof AttemptIndexSchema>;

export * from "./model.js";
export * from "./runner.js";
export * from "./verifier.js";
export * from "./attempt-1-reconciliation.js";
