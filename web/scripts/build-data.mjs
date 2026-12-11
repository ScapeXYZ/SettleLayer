import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const evidenceDir = join(root, "evidence");
const frontendEvidenceDir = join(here, "../evidence/regression");
const output = join(here, "../src/generated/evidence.json");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const packagedRegressionEvidence = {
  testLog: {
    file: "task3-nonfork.txt",
    canonicalPath: "contracts/test/evidence/task3-nonfork.log",
    canonicalSha256: "0e836cd2be67d89bd6451f8e70c504864ded7b1a591a05da4342028aa4d9717d",
  },
  agentBudgetRegressionLog: {
    file: "agent-budget-regression.txt",
    canonicalPath: "evidence/security/agent-budget-regression.log",
    canonicalSha256: "7a2e66bd7d421ae0d826ddad0c0db6dd4e19f2f103799e6bd87788a2234f3719",
  },
};
const readPackagedRegressionEvidence = async (key) => {
  const item = packagedRegressionEvidence[key];
  const bytes = await readFile(join(frontendEvidenceDir, item.file));
  const actualSha256 = hash(bytes);
  if (actualSha256 !== item.canonicalSha256) {
    throw new Error(`${item.file}: packaged bytes do not match canonical ${item.canonicalPath} SHA-256`);
  }
  return { bytes, sha256: actualSha256 };
};
const artifacts = {};
const names = ["deployment.json", "merchant-run.json", "receipts.json", "decoded-events.generated.json", "historical-states.json", "verification-report.json", "initial-approval-receipt.json", "initial-approval-state.json", "raw-receipts.json"];

for (const name of names) {
  const raw = await readFile(join(evidenceDir, name), "utf8");
  let data;
  try { data = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch { throw new Error(`${name}: invalid JSON`); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`${name}: artifact root must be an object`);
  artifacts[name] = { data, sha256: hash(raw) };
}

const postSubmissionAiBytes = await readFile(join(evidenceDir, "post-submission-ai-execution.json"));
const postSubmissionAiExecution = JSON.parse(postSubmissionAiBytes.toString("utf8"));
const transactionHash = /^0x[0-9a-f]{64}$/i;
const artifactHash = /^[0-9a-f]{64}$/i;
if (postSubmissionAiExecution.schemaVersion !== "1.0.0" || postSubmissionAiExecution.status !== "successful" ||
    postSubmissionAiExecution.submissionStatus !== "post-submission" || postSubmissionAiExecution.chainId !== 44005 ||
    !postSubmissionAiExecution.sourceCommit || !postSubmissionAiExecution.attemptId ||
    !transactionHash.test(postSubmissionAiExecution.transactions?.mandate ?? "") ||
    !transactionHash.test(postSubmissionAiExecution.transactions?.sessionOpen ?? "") ||
    !transactionHash.test(postSubmissionAiExecution.transactions?.settlement ?? "") ||
    !Array.isArray(postSubmissionAiExecution.report?.findings) || postSubmissionAiExecution.report.findings.length !== 6 ||
    postSubmissionAiExecution.report.findings.some((finding) => typeof finding !== "string") ||
    !Array.isArray(postSubmissionAiExecution.limitations) || postSubmissionAiExecution.limitations.some((limitation) => typeof limitation !== "string") ||
    !/^0x[0-9a-f]{64}$/i.test(postSubmissionAiExecution.sessionId ?? "") ||
    !Object.values(postSubmissionAiExecution.sourceArtifacts ?? {}).every((value) => artifactHash.test(value)) ||
    BigInt(postSubmissionAiExecution.acceptedSpendAtomic) + BigInt(postSubmissionAiExecution.returnedAtomic) !== BigInt(postSubmissionAiExecution.reservationAtomic)) {
  throw new Error("post-submission-ai-execution.json: schema, receipt, evidence hash, or financial conservation check failed");
}

const deployment = artifacts["deployment.json"].data;
const run = artifacts["merchant-run.json"].data;
const verification = artifacts["verification-report.json"].data;
const receipts = artifacts["receipts.json"].data;
const decoded = artifacts["decoded-events.generated.json"].data;
if (deployment.project !== "SettleLayer" || !deployment.contract?.address || !deployment.contract?.deploymentTransaction || !deployment.runtimeVerification?.liveRuntimeHash) throw new Error("deployment.json: schema validation failed");
if (run.version !== 1 || run.chainId !== deployment.chainId || !run.session?.sessionId || !Array.isArray(run.paidRequests) || !Array.isArray(run.settlements)) throw new Error("merchant-run.json: schema validation failed");
for (const call of run.paidRequests) if (typeof call.endpoint !== "string" || !/^\d+$/.test(call.price) || !/^\d+$/.test(call.cumulativeAmount) || !/^0x[0-9a-f]{64}$/i.test(call.digest)) throw new Error("merchant-run.json: paid call schema validation failed");
for (const receipt of run.settlements) if (!/^0x[0-9a-f]{64}$/i.test(receipt.transactionHash) || !/^\d+$/.test(receipt.gasUsed) || !/^\d+$/.test(receipt.blockNumber)) throw new Error("merchant-run.json: settlement schema validation failed");
if (verification.status !== "PASS" || !Array.isArray(receipts.transactions)) throw new Error("verification artifacts: schema validation failed");
if (!Array.isArray(decoded.transactions)) throw new Error("decoded-events.generated.json: schema validation failed");
const testLogEvidence = await readPackagedRegressionEvidence("testLog");
const testLogBytes = testLogEvidence.bytes;
const testLogRaw = testLogBytes.toString("utf16le");
const testSummaryLine = testLogRaw.split(/\r?\n/).find((line) => line.startsWith("Ran ") && line.includes("tests passed,"));
const testSummary = testSummaryLine?.slice(testSummaryLine.indexOf(":") + 2);
if (!testSummary || !/passed, .*failed, .*skipped/.test(testSummary)) throw new Error("task3-nonfork.log: test summary schema validation failed");
const securityRegressionNames = [
  "test_redeemIncrementalAndReplayOutOfOrderRejected",
  "test_openRulesAndMandateRevokedOrExpired",
  "test_merchantCloseForfeitsUnsubmittedHigherVoucherAndIsIrreversible",
];
const securityRegressionTests = securityRegressionNames.filter((name) => testLogRaw.includes(`[PASS] ${name}()`));
const testArtifactHash = createHash("sha256").update(testLogBytes).digest("hex");

const sourceArtifactPaths = {
  attempt: "attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json",
  attemptReconciliation: "attempts/attempt-1-reconciliation.json",
  transferSummary: "benchmark/direct-transfers-summary.json",
  fullLifecycleNote: "benchmark/backend-performance-note.md",
  agentBudgetRegressionLog: "security/agent-budget-regression.log",
};
const sourceArtifacts = {};
for (const [key, path] of Object.entries(sourceArtifactPaths)) {
  if (key === "agentBudgetRegressionLog") {
    sourceArtifacts[key] = await readPackagedRegressionEvidence(key);
    continue;
  }
  try {
    const bytes = await readFile(join(evidenceDir, path));
    sourceArtifacts[key] = { bytes, sha256: hash(bytes) };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
const parseArtifact = (key) => {
  const bytes = sourceArtifacts[key]?.bytes;
  if (!bytes) return null;
  try { return JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")); }
  catch { throw new Error(`${sourceArtifactPaths[key]}: invalid JSON`); }
};
const rawAttempt = parseArtifact("attempt");
const rawAttemptReconciliation = parseArtifact("attemptReconciliation");
if (rawAttempt && (!rawAttempt.metadata?.attemptId || !rawAttempt.budget || !Array.isArray(rawAttempt.evidence) || !Array.isArray(rawAttempt.events))) throw new Error(`${sourceArtifactPaths.attempt}: attempt artifact schema validation failed`);
if (rawAttempt && rawAttemptReconciliation?.originalArtifactSha256?.toLowerCase() !== sourceArtifacts.attempt.sha256.toLowerCase()) throw new Error(`${sourceArtifactPaths.attemptReconciliation}: original Attempt 1 artifact hash mismatch`);
if (rawAttempt && (BigInt(rawAttempt.budget.acceptedSpend) > BigInt(rawAttempt.session.runBudget) || BigInt(rawAttempt.budget.remainingRunBudget) !== BigInt(rawAttempt.session.runBudget) - BigInt(rawAttempt.budget.acceptedSpend))) throw new Error(`${sourceArtifactPaths.attempt}: Attempt 1 budget accounting mismatch`);
const budgetRegressionBytes = sourceArtifacts.agentBudgetRegressionLog?.bytes;
const budgetRegressionText = budgetRegressionBytes
  ? (budgetRegressionBytes[0] === 0xff && budgetRegressionBytes[1] === 0xfe
    ? budgetRegressionBytes.toString("utf16le").replace(/^\uFEFF/, "")
    : budgetRegressionBytes.toString("utf8").replace(/^\uFEFF/, ""))
  : "";
const agentBudgetRegressionPassed = budgetRegressionText.includes("✔ uses BigInt for different-length budget values and enforces accounting equations") && /ℹ fail\s+0/.test(budgetRegressionText);

const rawTransferSummary = parseArtifact("transferSummary");
const transferMeasurements = [];
const transferReceiptHashes = {};
if (rawTransferSummary) {
  if (!Array.isArray(rawTransferSummary) || rawTransferSummary.length !== 6) throw new Error(`${sourceArtifactPaths.transferSummary}: expected six direct-transfer receipts`);
  for (const item of rawTransferSummary) {
    const rawReceiptPath = join(evidenceDir, "benchmark", item.File);
    const receiptBytes = await readFile(rawReceiptPath);
    transferReceiptHashes[`benchmark/${item.File}`] = hash(receiptBytes);
    const receipt = JSON.parse(receiptBytes.toString("utf8").replace(/^\uFEFF/, ""));
    if (receipt.status !== "0x1" || receipt.transactionHash?.toLowerCase() !== item.Transaction.toLowerCase() || BigInt(receipt.gasUsed) !== BigInt(item.GasUsed)) throw new Error(`${item.File}: direct-transfer receipt does not match its summary`);
    transferMeasurements.push({ method: "direct-transfer", receiptHash: receipt.transactionHash, gasUsed: BigInt(receipt.gasUsed).toString(), networkFeeWei: (BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString() });
  }
}

const optional = {};
for (const [name, validator] of [["attempts-index.json", (x) => x.schemaVersion === 1 && Array.isArray(x.attempts)], ["reconciliation-addendum.json", (x) => x.schemaVersion === 1 && x.attemptId && Object.hasOwn(x, "closeRequest") && x.closeRequest === null && x.authenticatedCloseStatus === "not_established_after_onchain_closure"], ["benchmark.json", (x) => x.schemaVersion === 1 && Array.isArray(x.measurements)]]) {
  try {
    const raw = await readFile(join(evidenceDir, name), "utf8");
    const data = JSON.parse(raw);
    if (!validator(data)) throw new Error(`${name}: schema validation failed`);
    optional[name] = data;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

const blocks = run.settlements.map((item) => Number(item.blockNumber));
const allSessionIds = [...new Set([run.session.sessionId, receipts.voucher?.sessionId].filter(Boolean))];
const publicRun = {
  version: run.version,
  chainId: run.chainId,
  session: run.session,
  paidRequests: run.paidRequests.map(({ requestId, endpoint, price, cumulativeAmount, digest }) => ({ requestId, endpoint, price, cumulativeAmount, digest })),
  settlements: run.settlements.map(({ transactionHash, kind, cumulativeAmount, close, blockNumber, gasUsed, effectiveGasPrice }) => ({ transactionHash, kind, cumulativeAmount, close, blockNumber, gasUsed, effectiveGasPrice })),
};
const safeVerification = {
  status: verification.status,
  totalGasUsed: verification.totalGasUsed,
  expectedRuntimeHash: verification.expectedRuntimeHash,
  runtimeVerificationWording: verification.runtimeVerificationWording,
};
const safeDecodedTransactions = decoded.transactions.map(({ step, transactionHash, blockNumber, gasUsed, events }) => ({
  step, transactionHash, blockNumber, gasUsed,
  events: (events ?? []).map((event) => ({ event: event.event, value: event.value, amount: event.amount, cumulativeAmount: event.cumulativeAmount })),
}));
const receiptsSummary = {
  transactionCount: receipts.transactionCount,
  totalGasUsed: receipts.totalGasUsed,
  totalNetworkFeeWei: receipts.totalNetworkFeeWei,
};
const attemptSource = optional["attempts-index.json"] ?? null;
const reconciliationSource = optional["reconciliation-addendum.json"] ?? null;
const attemptsIndex = attemptSource ? {
  ...attemptSource,
  attempts: attemptSource.attempts.map((attempt) => attempt.id === reconciliationSource?.attemptId ? {
    ...attempt,
    reconciliation: {
      closeRequest: reconciliationSource.closeRequest,
      authenticatedCloseStatus: reconciliationSource.authenticatedCloseStatus,
      summary: reconciliationSource.summary,
    },
  } : attempt),
} : rawAttempt ? {
  schemaVersion: 1,
  attempts: [{
    id: rawAttempt.metadata.attemptId,
    outcome: rawAttempt.lifecycleStatus === "failed" ? "failed" : "unverified",
    modelId: rawAttempt.metadata.modelId,
    budget: rawAttempt.session.runBudget,
    spent: rawAttempt.budget.acceptedSpend,
    rootCause: rawAttempt.events.some((event) => event.type === "report_validation" && event.accepted?.length === 0 && event.rejected?.length > 0)
      ? "The model report had no findings accepted by validation; the run failed."
      : rawAttempt.events.find((event) => event.type === "run_failed")?.message ?? null,
    calls: rawAttempt.evidence.map((call) => ({ service: call.toolName, price: call.price, cumulativeVoucher: call.cumulativeAmount })),
    receipts: [
      ...(rawAttemptReconciliation?.checkpointReceipts ?? []).map((receipt) => ({ kind: "redemption", transactionHash: receipt.transactionHash })),
      ...(rawAttemptReconciliation?.releaseReceipt ? [{ kind: "release", transactionHash: rawAttemptReconciliation.releaseReceipt.transactionHash }] : []),
    ],
    reconciliation: rawAttemptReconciliation ? {
      closeRequest: rawAttemptReconciliation.closeRequest,
      authenticatedCloseStatus: rawAttemptReconciliation.authenticatedCloseStatus,
      summary: `Attempt 1 was reconciled ${rawAttemptReconciliation.status.replaceAll("_", " ")}. The owner release was executed; an authenticated merchant close was not established.`,
    } : null,
  }],
} : null;
const settlementMeasurements = run.settlements.map((receipt) => ({
  method: "settlement",
  receiptHash: receipt.transactionHash,
  gasUsed: BigInt(receipt.gasUsed).toString(),
  networkFeeWei: (BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)).toString(),
}));
const normalizedBenchmark = optional["benchmark.json"] ?? (transferMeasurements.length ? { schemaVersion: 1, measurements: [...settlementMeasurements, ...transferMeasurements] } : null);
let reportedLifecycleGas = null;
const lifecycleNote = sourceArtifacts.fullLifecycleNote?.bytes.toString("utf8");
const lifecycleMatch = lifecycleNote?.match(/Task 3 setup plus settlement\s*\|\s*([\d,]+)\s*\|[^\r\n]*not independently verified/i);
if (lifecycleMatch) reportedLifecycleGas = lifecycleMatch[1].replaceAll(",", "");
const generated = {
  deployment,
  merchantRun: publicRun,
  receipts: receiptsSummary,
  decodedEvents: { transactions: safeDecodedTransactions, generatedAt: decoded.provenance?.generatedAt ?? null },
  measuredBenchmark: { gasUsedPerRedemption: run.benchmark?.gasUsedPerRedemption ?? [] },
  reportedLifecycleGas,
  attemptBudgetCheck: rawAttempt ? { runBudget: rawAttempt.session.runBudget, acceptedSpend: rawAttempt.budget.acceptedSpend, remainingRunBudget: rawAttempt.budget.remainingRunBudget, withinBudget: BigInt(rawAttempt.budget.acceptedSpend) <= BigInt(rawAttempt.session.runBudget) } : null,
  agentBudgetRegressionPassed,
  verificationTimestamp: verification.generatedAt ?? null,
  testSummary,
  securityRegressionTests,
  verification: safeVerification,
  attemptsIndex,
  postSubmissionAiExecution,
  reconciliation: optional["reconciliation-addendum.json"] ?? null,
  benchmark: normalizedBenchmark,
  directTransferBaseline: (normalizedBenchmark?.measurements ?? []).filter((measurement) => measurement.method === "direct-transfer"),
  knownSessions: allSessionIds,
  provenance: {
    commit: execFileSync("git", ["log", "-1", "--format=%H", "--", "evidence/merchant-run.json"], { cwd: root, encoding: "utf8" }).trim(),
    merchantRunHash: artifacts["merchant-run.json"].sha256,
    decodedEventsHash: artifacts["decoded-events.generated.json"].sha256,
    verificationHash: artifacts["verification-report.json"].sha256,
    receiptsHash: artifacts["receipts.json"].sha256,
    testsHash: testArtifactHash,
    decodedEventsCommit: execFileSync("git", ["log", "-1", "--format=%H", "--", "evidence/decoded-events.generated.json"], { cwd: root, encoding: "utf8" }).trim(),
    verificationCommit: execFileSync("git", ["log", "-1", "--format=%H", "--", "evidence/verification-report.json"], { cwd: root, encoding: "utf8" }).trim(),
    testsCommit: execFileSync("git", ["log", "-1", "--format=%H", "--", packagedRegressionEvidence.testLog.canonicalPath], { cwd: root, encoding: "utf8" }).trim(),
    agentBudgetRegressionCommit: execFileSync("git", ["log", "-1", "--format=%H", "--", "evidence/security/agent-budget-regression.log"], { cwd: root, encoding: "utf8" }).trim(),
    blockRange: blocks.length ? `${Math.min(...blocks)}–${Math.max(...blocks)}` : "not recorded",
    files: {
      ...Object.fromEntries(Object.entries(artifacts).map(([name, artifact]) => [name, artifact.sha256])),
      ...Object.fromEntries(Object.entries(sourceArtifacts).map(([key, artifact]) => [sourceArtifactPaths[key], artifact.sha256])),
      ...transferReceiptHashes,
    },
    attemptArtifactHash: sourceArtifacts.attempt?.sha256 ?? null,
    attemptReconciliationHash: sourceArtifacts.attemptReconciliation?.sha256 ?? null,
  },
};
await mkdir(dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(generated, null, 2)}\n`);
console.log(`Validated ${Object.keys(artifacts).length} recorded JSON artifacts; emitted ${output}`);
