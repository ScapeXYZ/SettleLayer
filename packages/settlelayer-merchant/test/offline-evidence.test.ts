import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { verifyAttempt1OriginalAndReconciliation, verifyOfflineTask3Evidence } from "../src/offline-evidence-verifier.js";
import { ATTEMPT_1 } from "../../settlelayer-agent/src/attempt-1-reconciliation.js";

const root = resolve(import.meta.dirname, "../../..");
const originalArtifact = resolve(root, "evidence/attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json");
const originalReconciliation = resolve(root, "evidence/attempts/attempt-1-reconciliation.json");

test("offline verifier validates Task 3 lifecycle receipts and keeps Task 2 transfer scope separate", async () => {
  const result = await verifyOfflineTask3Evidence();
  assert.deepEqual(result.task3, {
    receipts: 2,
    lifecycleGasUsed: "183581",
    checkpointGasUsed: "74437",
    closingRedemptionGasUsed: "109144",
    classification: "settlement-only redemption gas",
    accounting: "10000 checkpoint + 7000 closing redemption; 3000 unused reservation returned on close",
    setupAndSettlementGas: { value: "662346", status: "previously reported; not independently verified because local Task 3 setup receipts are unavailable" },
    reductionVsTask2DirectTransfersPercent: "32.41",
  });
  assert.deepEqual(result.task2, { scope: "six direct tUSD8 transfers", receipts: 6, gasUsed: "271626" });
  assert.equal(result.attempt1.originalArtifactSha256, ATTEMPT_1.artifactSha256);
  assert.equal(result.attempt1.reconciliationAttestedArtifactSha256, ATTEMPT_1.artifactSha256);
  assert.match(result.verificationBoundary, /cannot independently authenticate chain inclusion or finality/);
});

test("Attempt 1 original artifact and reconciliation accounting pass integrity validation", async () => {
  const result = await verifyAttempt1OriginalAndReconciliation();
  assert.equal(result.originalArtifactSha256, "E4AEFAE0FFC0E78E50C6F80DB27E33CF48D484C54A50D4119BDD1756729D7667");
  assert.equal(result.reconciliationAttestedArtifactSha256, result.originalArtifactSha256);
  assert.equal(result.feesWei, "140262000000000");
  assert.equal(result.redeemed, "10000");
  assert.equal(result.releasedCollateral, "10000");
});

test("Attempt 1 verifier rejects tampered original bytes and accounting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "settlelayer-evidence-tamper-"));
  try {
    const artifactPath = join(dir, "agent-run.json");
    const reconciliationPath = join(dir, "reconciliation.json");
    const artifact = await readFile(originalArtifact);
    const reconciliation = JSON.parse(await readFile(originalReconciliation, "utf8")) as Record<string, any>;
    await writeFile(artifactPath, Buffer.concat([artifact, Buffer.from(" ")]));
    await writeFile(reconciliationPath, JSON.stringify(reconciliation));
    await assert.rejects(verifyAttempt1OriginalAndReconciliation({ artifactPath, reconciliationPath }), /attempt_1_original_artifact_hash_mismatch/);

    await writeFile(artifactPath, artifact);
    reconciliation.accounting.feesWei = "1";
    await writeFile(reconciliationPath, JSON.stringify(reconciliation));
    await assert.rejects(verifyAttempt1OriginalAndReconciliation({ artifactPath, reconciliationPath }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Attempt 1 verifier rejects missing evidence", async () => {
  await assert.rejects(verifyAttempt1OriginalAndReconciliation({ artifactPath: join(tmpdir(), "missing-attempt1-agent-run.json") }),
    (error: NodeJS.ErrnoException) => error.code === "ENOENT");
});
