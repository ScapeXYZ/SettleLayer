import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { ATTEMPT_1, Attempt1ReconciliationSchema, captureAttempt1ReleaseFirst, executeAttempt1Reconciliation, formatReconciliationFailure, sanitizeReconciliationDiagnostic, validateAttempt1ReconciliationAccounting, validateAttempt1Snapshot } from "../src/attempt-1-reconciliation.js";

const snapshot = {
  observedAt: "2026-12-09T00:00:00.000Z", blockNumber: "100", chainTimestamp: "1796851385", onchainStatus: 1,
  owner: "0x3333333333333333333333333333333333333333", agent: "0x1111111111111111111111111111111111111111", merchant: "0x2222222222222222222222222222222222222222",
  mandateId: `0x${"a".repeat(64)}`, reservation: "20000", redeemed: "10000", claimDeadline: "1796851386",
  ownerFreeBalance: "0", mandateUsed: "20000", remainingReserved: "10000", merchantStatus: "open", merchantHighestAccepted: "10000", merchantBroadcastEnabled: false as const, pendingSettlementCount: 0,
};

test("Attempt 1 reconciliation preconditions accept exact state and stop on changed or pending settlement", () => {
  assert.equal(ATTEMPT_1.sessionId, "0x083dfce8b8a5367ce333c529ebc0678828fa1189f3264048005ac6ac7de966f0");
  assert.doesNotThrow(() => validateAttempt1Snapshot(snapshot));
  assert.throws(() => validateAttempt1Snapshot({ ...snapshot, redeemed: "9000" }), /state_changed/);
  assert.throws(() => validateAttempt1Snapshot({ ...snapshot, merchantStatus: "closed_offchain" }), /state_changed/);
  assert.throws(() => validateAttempt1Snapshot({ ...snapshot, pendingSettlementCount: 1 }), /state_changed/);
});

test("reconciliation evidence cannot claim completion without a release receipt", () => {
  const pending = {
    schemaVersion: "1.0.0", sessionId: ATTEMPT_1.sessionId,
    originalArtifactPath: "evidence/attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json", originalArtifactSha256: ATTEMPT_1.artifactSha256,
    status: "completed", authenticatedCloseStatus: "accepted", before: snapshot, after: snapshot,
    closeRequest: { requestId: `0x${"b".repeat(64)}`, finalCumulativeAmount: "10000", expiresAt: "1796851600", signature: `0x${"c".repeat(130)}`,
      httpStatus: 202, response: "accepted" }, checkpointReceipts: [], releaseReceipt: null,
    pendingCollateralRelease: false,
    accounting: { reservation: "20000", highestAccepted: "10000", redeemed: "10000", remainingReserved: "10000", releasedCollateral: "0", feesWei: "0" }, ownerReleaseExecuted: false,
  };
  assert.equal(Attempt1ReconciliationSchema.safeParse(pending).success, false);
});

test("reconciliation verifier enforces checkpoint, fees, and owner-only manual release accounting", () => {
  const checkpoint = { transactionHash: ATTEMPT_1.checkpointTransactionHash, blockNumber: "5310483", from: snapshot.merchant, gasUsed: "21000", effectiveGasPrice: "2",
    cumulativeRedeemed: "10000", incrementalPayment: "10000", releasedCollateral: "0", transactionType: "legacy" as const, kind: "checkpoint" as const };
  const pending = Attempt1ReconciliationSchema.parse({ schemaVersion: "1.0.0", sessionId: ATTEMPT_1.sessionId,
    originalArtifactPath: "evidence/attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json", originalArtifactSha256: ATTEMPT_1.artifactSha256,
    status: "close_accepted_pending_settlement", authenticatedCloseStatus: "accepted", before: snapshot,
    closeRequest: { requestId: `0x${"b".repeat(64)}`, finalCumulativeAmount: "10000", expiresAt: "1796851600", signature: `0x${"c".repeat(130)}`,
      httpStatus: 202, response: "accepted" }, after: { ...snapshot, merchantStatus: "closed_offchain" }, checkpointReceipts: [checkpoint], releaseReceipt: null,
    pendingCollateralRelease: true,
    accounting: { reservation: "20000", highestAccepted: "10000", redeemed: "10000", remainingReserved: "10000", releasedCollateral: "0", feesWei: "42000" }, ownerReleaseExecuted: false });
  assert.doesNotThrow(() => validateAttempt1ReconciliationAccounting(pending));
  assert.throws(() => validateAttempt1ReconciliationAccounting({ ...pending, accounting: { ...pending.accounting, feesWei: "1" } }), /accounting_mismatch/);
  assert.throws(() => validateAttempt1ReconciliationAccounting({ ...pending, checkpointReceipts: [] }), /accounting_mismatch/);
});

test("release-first record distinguishes released collateral, zero remaining reserve, and absent authenticated close", () => {
  const checkpoint = { transactionHash: ATTEMPT_1.checkpointTransactionHash, blockNumber: "5310483", from: snapshot.merchant, gasUsed: "50000", effectiveGasPrice: "1",
    cumulativeRedeemed: "10000", incrementalPayment: "10000", releasedCollateral: "0", transactionType: "legacy" as const, kind: "checkpoint" as const };
  const release = { transactionHash: ATTEMPT_1.releaseTransactionHash, blockNumber: "5348754", from: snapshot.owner, gasUsed: "65837", effectiveGasPrice: "1000000000",
    cumulativeRedeemed: "10000", incrementalPayment: "0", releasedCollateral: "10000", transactionType: "legacy" as const, kind: "release" as const };
  const released = Attempt1ReconciliationSchema.parse({ schemaVersion: "1.0.0", sessionId: ATTEMPT_1.sessionId,
    originalArtifactPath: "evidence/attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json", originalArtifactSha256: ATTEMPT_1.artifactSha256,
    status: "completed_release_first", authenticatedCloseStatus: "not_established_after_onchain_closure", closeRequest: null,
    before: { ...snapshot, blockNumber: "5348753", chainTimestamp: "1796902806", merchantStatus: null, merchantBroadcastEnabled: null, pendingSettlementCount: null },
    after: { ...snapshot, blockNumber: "5348754", chainTimestamp: "1796902818", onchainStatus: 2, ownerFreeBalance: "10000", mandateUsed: "10000", remainingReserved: "0", merchantStatus: "closed" },
    checkpointReceipts: [checkpoint], releaseReceipt: release, pendingCollateralRelease: false,
    accounting: { reservation: "20000", highestAccepted: "10000", redeemed: "10000", remainingReserved: "0", releasedCollateral: "10000", feesWei: "65837000050000" }, ownerReleaseExecuted: true });
  assert.doesNotThrow(() => validateAttempt1ReconciliationAccounting(released));
  assert.equal(released.closeRequest, null);
  assert.throws(() => validateAttempt1ReconciliationAccounting({ ...released, accounting: { ...released.accounting, remainingReserved: "10000" } }), /reservation must reconcile/);
});

test("release-first capture rejects any release hash other than the confirmed Attempt 1 receipt before I/O", async () => {
  await assert.rejects(captureAttempt1ReleaseFirst({ artifactPath: "unused", outputPath: "unused", releaseTransactionHash: `0x${"f".repeat(64)}`,
    merchantUrl: "http://localhost", rpcUrl: "http://127.0.0.1:18545", vault: "0x1111111111111111111111111111111111111111",
    token: "0x2222222222222222222222222222222222222222", expectedVaultRuntimeHash: `0x${"a".repeat(64)}` }), /release_transaction_hash_mismatch/);
});

test("reconciliation failure diagnostics retain the stage and redact credential-shaped details", () => {
  const error = formatReconciliationFailure("deployment_verification", new Error("RPC failed https://rpc.example/?token=secret Bearer abcdef sk-1234567890abcdefghijkl"));
  assert.match(error.message, /attempt_1_capture_failed stage=deployment_verification/);
  assert.doesNotMatch(error.message, /rpc\.example|secret|abcdef|sk-1234567890abcdefghijkl/);
});

test("reconciliation diagnostics redact URLs and credential-shaped values", () => {
  const detail = sanitizeReconciliationDiagnostic("request failed https://rpc.example/path?token=private Bearer abcdef sk-1234567890abcdefghijkl API_KEY=secret-value 0x" + "a".repeat(64));
  assert.doesNotMatch(detail, /rpc\.example|private|abcdef|sk-1234567890abcdefghijkl|secret-value|a{64}/);
  assert.match(detail, /\[url\].*Bearer \[redacted\].*\[redacted\].*API_KEY=\[redacted\].*\[redacted-hex\]/);
});

test("reconciliation execution requires explicit operator authorization before reading state", async () => {
  await assert.rejects(executeAttempt1Reconciliation({ authorize: false, artifactPath: "unused", outputPath: "unused", merchantUrl: "http://localhost",
    rpcUrl: "http://127.0.0.1:18545", vault: "0x1111111111111111111111111111111111111111", token: "0x2222222222222222222222222222222222222222",
    expectedVaultRuntimeHash: `0x${"a".repeat(64)}`, agentPrivateKey: "" }), /explicit_attempt_1_reconciliation_authorization_required/);
});

test("actual package CLI entrypoint executes capture argument parsing", () => {
  const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const repoRoot = resolve(packageRoot, "../..");
  const tsxCli = resolve(packageRoot, "node_modules/tsx/dist/cli.mjs");
  const entrypoint = resolve(packageRoot, "src/attempt-1-reconciliation.ts");
  const result = spawnSync(process.execPath, [tsxCli, entrypoint, "--capture-release-first", "invalid-hash"], {
    cwd: repoRoot, encoding: "utf8", env: { ...process.env,
      SETTLELAYER_MERCHANT_URL: "", SETTLELAYER_RPC_URL: "", SETTLELAYER_VAULT_ADDRESS: "",
      SETTLELAYER_TOKEN_ADDRESS: "", SETTLELAYER_EXPECTED_VAULT_RUNTIME_HASH: "" },
  });
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /Attempt 1 reconciliation stopped safely/);
});
