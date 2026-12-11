import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { AttemptIndexSchema, RunArtifactSchema, RunEventSchema, RunSpendLimitSchema, SessionMetadataSchema, ToolNameSchema } from "../src/index.js";

const parseFixture = async (name: string): Promise<Record<string, any>> => JSON.parse(await readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as Record<string, any>;
const fixture = await parseFixture("agent-run.synthetic.json");
const clone = <T>(value: T): T => structuredClone(value);
const reindex = (artifact: Record<string, any>) => artifact.events.forEach((e: Record<string, unknown>, i: number) => { e.sequence = i + 1; });

test("accepts successful synthetic lifecycle and accurately shaped merchant results", () => {
  assert.equal(RunArtifactSchema.safeParse(fixture).success, true);
  assert.deepEqual(ToolNameSchema.options, ["address_summary", "token_flows", "contract_check", "get_budget"]);
  assert.equal(fixture.evidence[0].result.nativeBalanceWei, "1000000000000000");
  assert.equal(fixture.evidence[0].result.tusd8.balanceBaseUnits, "12000");
  assert.equal(fixture.evidence[0].result.accountClassification, "eoa");
  assert.equal(fixture.evidence[1].result.topCounterparties.length, 1);
  assert.equal(fixture.evidence[2].result.indicators.length, 0);
});

test("uses BigInt for different-length budget values and enforces accounting equations", () => {
  assert.equal(RunSpendLimitSchema.safeParse({ acceptedSpend: "2000", runBudget: "15000" }).success, true);
  assert.equal(RunSpendLimitSchema.safeParse({ acceptedSpend: "15000", runBudget: "2000" }).success, false);
  const session = { ...fixture.session, runBudget: "15000", reservation: "20000" };
  assert.equal(SessionMetadataSchema.safeParse(session).success, true);
  assert.equal(RunArtifactSchema.safeParse(fixture).success, true); // acceptedSpend 10000 < runBudget 15000
  const mismatch = clone(fixture); mismatch.budget.reservation = "20001";
  assert.equal(RunArtifactSchema.safeParse(mismatch).success, false);
  const overBudget = clone(fixture); overBudget.budget.acceptedSpend = "20000";
  assert.equal(RunArtifactSchema.safeParse(overBudget).success, false);
  const overRedeemed = clone(fixture); overRedeemed.budget.redeemedAmount = "10001";
  assert.equal(RunArtifactSchema.safeParse(overRedeemed).success, false);
  const badRelease = clone(fixture); badRelease.budget.releasedCollateral = "9999";
  assert.equal(RunArtifactSchema.safeParse(badRelease).success, false);
  const remaining = clone(fixture); remaining.budget.remainingRunBudget = "5001";
  assert.equal(RunArtifactSchema.safeParse(remaining).success, false);
});

test("rejects duplicate evidence/request IDs and bad cumulative acceptance", () => {
  const duplicateEvidence = clone(fixture); duplicateEvidence.evidence[1].evidenceId = "ev-1";
  assert.equal(RunArtifactSchema.safeParse(duplicateEvidence).success, false);
  const duplicateRequest = clone(fixture); duplicateRequest.evidence[1].requestId = "req-1";
  assert.equal(RunArtifactSchema.safeParse(duplicateRequest).success, false);
  const cumulative = clone(fixture); cumulative.evidence[1].cumulativeAmount = "6999";
  assert.equal(RunArtifactSchema.safeParse(cumulative).success, false);
});

test("retry references original request ID without a second accepted obligation", () => {
  const artifact = clone(fixture);
  const completed = artifact.events.find((e: Record<string, unknown>) => e.type === "tool_completed");
  const retry = { ...completed, eventId: "retry-1", type: "tool_retry", sequence: 0, requestId: "req-1", retryOfRequestId: "req-1", reason: "retry exact idempotent request" };
  for (const key of ["toolName", "paid", "acceptedOffchain", "settlementConfirmed", "evidenceId", "arguments", "observedBlock", "price", "cumulativeAmount", "voucherSignature", "result"]) delete retry[key];
  artifact.events.splice(artifact.events.indexOf(completed) + 1, 0, retry); reindex(artifact);
  assert.equal(RunArtifactSchema.safeParse(artifact).success, true);
  retry.requestId = "req-new";
  assert.equal(RunArtifactSchema.safeParse(artifact).success, false);
});

test("permits a failed retry with no accepted evidence and enforces completed paid-call ordering", () => {
  const artifact = clone(fixture);
  const registration = artifact.events.findIndex((e: Record<string, unknown>) => e.type === "session_registered");
  const request = { ...artifact.events[0], eventId: "failed-request", sequence: 0, timestamp: artifact.events[registration].timestamp, type: "tool_requested", toolCallId: "failed-call", request: { toolName: "address_summary", arguments: { address: artifact.metadata.targetAddress } } };
  const retry = { ...artifact.events[0], eventId: "failed-retry", sequence: 0, timestamp: artifact.events[registration].timestamp, type: "tool_retry", toolCallId: "failed-call", requestId: "failed-req-id", retryOfRequestId: "failed-req-id", reason: "temporary transport failure" };
  artifact.events.splice(registration, 0, request, retry); reindex(artifact);
  assert.equal(RunArtifactSchema.safeParse(artifact).success, true);
  const beforeRegistration = clone(fixture);
  const requestIndex = beforeRegistration.events.findIndex((e: Record<string, unknown>) => e.type === "tool_requested");
  const completionIndex = beforeRegistration.events.findIndex((e: Record<string, unknown>) => e.type === "tool_completed");
  const pair = [beforeRegistration.events.splice(requestIndex, 1)[0], beforeRegistration.events.splice(completionIndex - 1, 1)[0]];
  const registrationIndex = beforeRegistration.events.findIndex((e: Record<string, unknown>) => e.type === "session_registered");
  beforeRegistration.events.splice(registrationIndex, 0, ...pair); reindex(beforeRegistration);
  assert.equal(RunArtifactSchema.safeParse(beforeRegistration).success, false);
});

test("requires the exact Unix close expiry and exact terminal/top-level report agreement", () => {
  const noIntegerExpiry = clone(fixture); delete noIntegerExpiry.closeAuthorization.expiresAtUnix;
  delete noIntegerExpiry.events.find((e: Record<string, unknown>) => e.type === "close_requested").closeAuthorization.expiresAtUnix;
  assert.equal(RunArtifactSchema.safeParse(noIntegerExpiry).success, false);
  const mismatch = clone(fixture); mismatch.events.find((e: Record<string, unknown>) => e.type === "run_completed").report.summary = "changed";
  assert.equal(RunArtifactSchema.safeParse(mismatch).success, false);
});

test("requires a registered session, three paid calls, validated report, signed close and confirmed settlement", () => {
  assert.equal(RunArtifactSchema.safeParse(fixture).success, true);
  const noSettlement = clone(fixture);
  noSettlement.events = noSettlement.events.filter((e: Record<string, unknown>) => e.type !== "settlement_confirmed");
  noSettlement.settlementReceipts = []; reindex(noSettlement);
  assert.equal(RunArtifactSchema.safeParse(noSettlement).success, false);
  const fewerCalls = clone(fixture); fewerCalls.evidence.pop(); fewerCalls.events = fewerCalls.events.filter((e: Record<string, unknown>) => e.evidenceId !== "ev-3");
  fewerCalls.budget.acceptedSpend = "7000"; fewerCalls.budget.remainingRunBudget = "8000"; fewerCalls.budget.redeemedAmount = "7000"; fewerCalls.budget.releasedCollateral = "13000";
  fewerCalls.settlementReceipts[0].cumulativeRedeemedAmount = "7000"; fewerCalls.settlementReceipts[0].incrementalPayment = "7000"; fewerCalls.settlementReceipts[0].releasedCollateral = "13000";
  const settle = fewerCalls.events.find((e: Record<string, unknown>) => e.type === "settlement_confirmed"); settle.receipt = clone(fewerCalls.settlementReceipts[0]);
  reindex(fewerCalls);
  assert.equal(RunArtifactSchema.safeParse(fewerCalls).success, false);
});

test("permits failed attempt before session opening", async () => {
  const beforeSession = await parseFixture("pre-session-failure.synthetic.json");
  assert.equal(RunArtifactSchema.safeParse(beforeSession).success, true);
});

test("records unknown and malformed tool requests without raw argument payloads", () => {
  const unknown = { eventId: "evt-unknown", sequence: 1, timestamp: "2026-01-01T00:00:00Z", runId: "r", attemptId: "a", type: "tool_rejected", toolCallId: "call-x", requestedToolName: "unknown_secret_tool", rejectionCode: "unknown_tool", reason: "unsupported tool" };
  assert.equal(RunEventSchema.safeParse(unknown).success, true);
  assert.equal(RunEventSchema.safeParse({ ...unknown, rawArguments: "{unsafe provider data}" }).success, false);
  assert.equal(RunEventSchema.safeParse({ ...unknown, reason: "Authorization: " + "Bearer " + "a".repeat(40) }).success, false);
  const malformed = { eventId: "evt-malformed", sequence: 1, timestamp: "2026-01-01T00:00:00Z", runId: "r", attemptId: "a", type: "tool_requested", toolCallId: "call-y", request: { toolName: "address_summary", arguments: { address: "bad" } } };
  assert.equal(RunEventSchema.safeParse(malformed).success, false);
});

test("get_budget is read-only and has no voucher or paid evidence obligation", () => {
  const artifact = clone(fixture);
  const started = artifact.events[0];
  const request = { ...started, eventId: "budget-request", sequence: 2, timestamp: "2026-01-01T00:00:00Z", type: "tool_requested", toolCallId: "budget-call", request: { toolName: "get_budget", arguments: {} } };
  const completed = { ...started, eventId: "budget-done", sequence: 3, timestamp: "2026-01-01T00:00:00Z", type: "tool_completed", toolCallId: "budget-call", toolName: "get_budget", requestId: "budget-read-1", result: { reservation: "20000", runBudget: "15000", acceptedSpend: "10000", remainingRunBudget: "5000", redeemedAmount: "10000", releasedCollateral: "10000" }, paid: false, acceptedOffchain: false, settlementConfirmed: false, evidenceId: null, arguments: { toolName: "get_budget", arguments: {} }, observedBlock: null, price: "0", cumulativeAmount: null, voucherSignature: null };
  artifact.events.splice(1, 0, request, completed); reindex(artifact);
  assert.equal(RunArtifactSchema.safeParse(artifact).success, true);
  completed.paid = true;
  assert.equal(RunArtifactSchema.safeParse(artifact).success, false);
});

test("supports checkpoints and final settlement receipts with cumulative and incremental amounts", () => {
  const artifact = clone(fixture);
  const first = artifact.settlementReceipts[0];
  const checkpoint = { ...first, transactionHash: `0x${"e".repeat(64)}`, kind: "checkpoint", blockNumber: "110", cumulativeRedeemedAmount: "5000", incrementalPayment: "5000", closeStatus: "open", releasedCollateral: "0", confirmedAt: "2026-01-01T00:00:10Z" };
  const final = { ...first, blockNumber: "120", cumulativeRedeemedAmount: "10000", incrementalPayment: "5000" };
  artifact.settlementReceipts = [checkpoint, final];
  const old = artifact.events.find((e: Record<string, unknown>) => e.type === "settlement_confirmed");
  old.receipt = checkpoint;
  const completion = artifact.events.find((e: Record<string, unknown>) => e.type === "run_completed");
  const finalEvent = { ...old, eventId: "settle-final", receipt: final, sequence: completion.sequence };
  artifact.events.splice(artifact.events.indexOf(completion), 0, finalEvent);
  reindex(artifact);
  assert.equal(RunArtifactSchema.safeParse(artifact).success, true);
});

test("completed run permits checkpoint redemption followed by release-only terminal receipt", () => {
  const releaseOnly = clone(fixture);
  const terminal = releaseOnly.settlementReceipts[0];
  const checkpoint = { ...terminal, transactionHash: `0x${"e".repeat(64)}`, kind: "checkpoint", blockNumber: "119",
    closeStatus: "open", releasedCollateral: "0", confirmedAt: "2026-01-01T00:00:11Z" };
  const release = { ...terminal, kind: "release", cumulativeRedeemedAmount: "10000", incrementalPayment: "0", closeStatus: "closed",
    releasedCollateral: "10000", confirmedAt: "2026-01-01T00:00:13Z" };
  releaseOnly.settlementReceipts = [checkpoint, release];
  const index = releaseOnly.events.findIndex((event: any) => event.type === "settlement_confirmed");
  const event = releaseOnly.events[index];
  releaseOnly.events.splice(index, 1, { ...event, eventId: "checkpoint-settlement", sequence: index + 1, timestamp: checkpoint.confirmedAt, receipt: checkpoint },
    { ...event, eventId: "release-settlement", sequence: index + 2, timestamp: release.confirmedAt, receipt: release });
  releaseOnly.events.forEach((item: any, i: number) => { item.sequence = i + 1; });
  releaseOnly.events.at(-1).timestamp = "2026-01-01T00:00:14Z";
  releaseOnly.metadata.finishedAt = "2026-01-01T00:00:15Z";
  assert.equal(RunArtifactSchema.safeParse(releaseOnly).success, true);
});

test("settlement recovery does not overwrite a failed report classification", () => {
  const recovered = clone(fixture);
  recovered.lifecycleStatus = "failed";
  const oldTerminal = recovered.events.pop();
  assert.equal(oldTerminal?.type, "run_completed");
  recovered.events.push({ eventId: "preserved-failure", sequence: recovered.events.length + 1, timestamp: "2026-01-01T00:00:14Z",
    runId: recovered.metadata.runId, attemptId: recovered.metadata.attemptId, type: "run_failed", code: "report_validation_failure",
    message: "The report had no validated findings." } as any);
  recovered.metadata.finishedAt = "2026-01-01T00:00:15Z";
  recovered.financialRecovery = { state: "settled", failureClassification: "failed", authorizedCumulativeAmount: "10000", merchantHighestAccepted: "10000",
    onchainRedeemed: "10000", claimDeadline: "1796851386", pendingCollateralRelease: false, closeAttempts: 1,
    closeAuthorization: null, closeHistory: [], merchantResponses: [], lastError: null };
  assert.equal(RunArtifactSchema.safeParse(recovered).success, true);
});

test("validates citations with own properties, arrays and structural JSON equality", () => {
  const artifact = clone(fixture);
  const finding = { findingId: "finding-extra", title: "Counterparty", statement: "A synthetic counterparty is recorded.", citations: [
    { evidenceId: "ev-2", field: "topCounterparties.0.address", value: "0x6666666666666666666666666666666666666666" },
    { evidenceId: "ev-1", field: "tusd8", value: { balanceDisplay: "0.012", balanceBaseUnits: "12000", address: "0x5555555555555555555555555555555555555555", decimals: 6, inboundBaseUnitsInRange: "500", outboundBaseUnitsInRange: "200", transferCountInRange: "3" } },
  ] };
  const reportValidation = artifact.events.find((e: Record<string, unknown>) => e.type === "report_validation");
  const terminal = artifact.events.find((e: Record<string, unknown>) => e.type === "run_completed");
  reportValidation.accepted.push(finding); artifact.report.findings.push(finding); terminal.report.findings.push(finding);
  assert.equal(RunArtifactSchema.safeParse(artifact).success, true);
  finding.citations[0].field = "result.__proto__.address";
  assert.equal(RunArtifactSchema.safeParse(artifact).success, false);
});

test("retains malformed rejected findings as bounded sanitized JSON with reasons", () => {
  const artifact = clone(fixture);
  const validation = artifact.events.find((e: Record<string, unknown>) => e.type === "report_validation");
  validation.rejected.push({ finding: { title: "Malformed citation", citations: [{ evidenceId: "missing", field: "constructor.prototype", value: null }] }, rejectionReasons: ["malformed_citation", "unknown_evidence"] });
  artifact.report.rejectedFindings.push(clone(validation.rejected[0]));
  artifact.events.find((e: Record<string, unknown>) => e.type === "run_completed").report.rejectedFindings.push(clone(validation.rejected[0]));
  assert.equal(RunArtifactSchema.safeParse(artifact).success, true);
  validation.rejected[0].finding.providerText = "Bearer " + "a".repeat(40);
  assert.equal(RunArtifactSchema.safeParse(artifact).success, false);
});

test("attempt index limits, IDs, paths and status timestamps", () => {
  const base = { schemaVersion: "1.0.0", runId: "r1", attempts: [
    { attemptId: "a1", index: 1, status: "failed", startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:01Z", artifactPath: "evidence/attempts/a1/agent-run.json", failureCode: "provider_timeout" },
    { attemptId: "a2", index: 2, status: "successful", startedAt: "2026-01-01T00:00:02Z", finishedAt: "2026-01-01T00:00:03Z", artifactPath: "evidence/attempts/a2/agent-run.json", failureCode: null },
  ] };
  assert.equal(AttemptIndexSchema.safeParse(base).success, true);
  const badPath = clone(base); badPath.attempts[0].artifactPath = "evidence/attempts/../agent-run.json";
  assert.equal(AttemptIndexSchema.safeParse(badPath).success, false);
  const badId = clone(base); badId.attempts[0].attemptId = "..";
  assert.equal(AttemptIndexSchema.safeParse(badId).success, false);
  const fourth = clone(base); fourth.attempts.push({ ...fourth.attempts[1], attemptId: "a3", index: 3, artifactPath: "evidence/attempts/a3/agent-run.json" }, { ...fourth.attempts[1], attemptId: "a4", index: 4, artifactPath: "evidence/attempts/a4/agent-run.json" });
  assert.equal(AttemptIndexSchema.safeParse(fourth).success, false);
  const timestamp = clone(base); (timestamp.attempts[0] as Record<string, unknown>).finishedAt = null;
  assert.equal(AttemptIndexSchema.safeParse(timestamp).success, false);
});

test("rejects unknown fields, invalid addresses, duplicate event IDs and secret-like transcript content", () => {
  const event = fixture.events[0];
  assert.equal(RunEventSchema.safeParse(event).success, true);
  assert.equal(RunEventSchema.safeParse({ ...event, mystery: true }).success, false);
  const badAddress = clone(fixture); badAddress.metadata.agent = "0x123";
  assert.equal(RunArtifactSchema.safeParse(badAddress).success, false);
  const duplicateEvent = clone(fixture); duplicateEvent.events[1].eventId = duplicateEvent.events[0].eventId;
  assert.equal(RunArtifactSchema.safeParse(duplicateEvent).success, false);
  const secret = clone(fixture); secret.transcript[0].content = "Authorization: " + "Bearer " + "a".repeat(40);
  assert.equal(RunArtifactSchema.safeParse(secret).success, false);
});
