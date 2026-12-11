import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrchestratorDatabase } from "../src/database.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "settlelayer-claim-"));
  const path = join(dir, "jobs.sqlite");
  const a = new OrchestratorDatabase(path);
  const b = new OrchestratorDatabase(path);
  const now = Date.now();

  function enqueue(owner: string) {
    const id = randomUUID();
    const at = new Date(now).toISOString();
    a.admitJob({
      id, owner,
      idempotencyKey: randomUUID(),
      requestHash: randomUUID(),
      createdDay: at.slice(0, 10),
      now,
      job: {
        id, state: "queued",
        createdAt: at, updatedAt: at,
        events: []
      },
      request: {}
    });
    return id;
  }

  function cleanup() {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  }

  return { a, b, now, enqueue, cleanup };
}

test("claim requires a valid worker lease", () => {
  const f = fixture();
  try {
    f.enqueue("owner-a");
    assert.equal(f.a.claimQueuedJob("worker-a", f.now), undefined);
    assert.equal(f.a.acquireWorkerLease("worker-a", f.now, 30000), true);
    assert.equal(f.b.claimQueuedJob("worker-b", f.now), undefined);
    assert.equal(f.a.claimQueuedJob("worker-a", f.now + 30000), undefined);
  } finally { f.cleanup(); }
});

test("atomic claim persists preflight and prevents duplicate execution", () => {
  const f = fixture();
  try {
    const id = f.enqueue("owner-a");
    assert.equal(f.a.acquireWorkerLease("worker-a", f.now, 30000), true);

    const claimed = f.a.claimQueuedJob("worker-a", f.now);
    assert.ok(claimed);
    assert.equal((claimed.job as { state: string }).state, "preflight");

    const stored = f.b.getJob("owner-a", id);
    assert.ok(stored);
    assert.equal((stored.job as { state: string }).state, "preflight");

    assert.equal(f.a.claimQueuedJob("worker-a", f.now), undefined);
    assert.equal(f.b.acquireWorkerLease("worker-b", f.now, 30000), false);
  } finally { f.cleanup(); }
});

test("expired lease takeover preserves interrupted job for recovery", () => {
  const f = fixture();
  try {
    f.enqueue("owner-a");
    f.enqueue("owner-b");

    assert.equal(f.a.acquireWorkerLease("worker-a", f.now, 30000), true);
    assert.ok(f.a.claimQueuedJob("worker-a", f.now));

    const later = f.now + 30001;

    assert.equal(f.b.acquireWorkerLease("worker-b", later, 30000), true);
    assert.equal(f.a.claimQueuedJob("worker-a", later), undefined);
    assert.equal(f.b.claimQueuedJob("worker-b", later), undefined);

    const recovery = f.b.jobsInRecovery();
    assert.equal(recovery.length, 1);
    assert.equal(recovery[0]?.state, "preflight");
  } finally { f.cleanup(); }
});


test("expired worker cannot renew its lease", () => {
  const f = fixture();
  try {
    assert.equal(f.a.acquireWorkerLease("worker-a", f.now, 30000), true);
    assert.equal(f.a.ownsWorkerLease("worker-a", f.now), true);
    assert.equal(f.a.renewWorkerLease("worker-a", f.now + 30000, 30000), false);
    assert.equal(f.a.ownsWorkerLease("worker-a", f.now + 30000), false);
  } finally { f.cleanup(); }
});

test("lease renewal excludes another worker", () => {
  const f = fixture();
  try {
    assert.equal(f.a.acquireWorkerLease("worker-a", f.now, 30000), true);
    assert.equal(f.a.renewWorkerLease("worker-a", f.now + 10000, 30000), true);
    assert.equal(f.b.acquireWorkerLease("worker-b", f.now + 30001, 30000), false);
    assert.equal(f.b.ownsWorkerLease("worker-b", f.now + 30001), false);
  } finally { f.cleanup(); }
});

test("stale worker cannot renew or release successor lease", () => {
  const f = fixture();
  try {
    assert.equal(f.a.acquireWorkerLease("worker-a", f.now, 30000), true);
    const later = f.now + 30001;
    assert.equal(f.b.acquireWorkerLease("worker-b", later, 30000), true);
    assert.equal(f.a.renewWorkerLease("worker-a", later, 30000), false);
    f.a.releaseWorkerLease("worker-a");
    assert.equal(f.b.ownsWorkerLease("worker-b", later), true);
  } finally { f.cleanup(); }
});

test("stale worker cannot modify a claimed job", () => {
  const f = fixture();
  try {
    const id = f.enqueue("owner-a");

    assert.equal(
      f.a.acquireWorkerLease("worker-a", f.now, 30000), true
    );

    const claimed = f.a.claimQueuedJob("worker-a", f.now);
    assert.ok(claimed);

    const later = f.now + 30001;

    assert.equal(
      f.b.acquireWorkerLease("worker-b", later, 30000), true
    );

    assert.throws(() => f.a.updateJob({
      id,
      owner: "owner-a",
      workerId: "worker-a",
      job: { state: "failed" },
      state: "failed",
      now: later
    }), /job_update_lease_or_identity_invalid/);

    const stored = f.b.getJob("owner-a", id);
    assert.ok(stored);
    assert.equal(
      (stored.job as { state: string }).state,
      "preflight"
    );

    f.b.updateJob({
      id,
      owner: "owner-a",
      workerId: "worker-b",
      job: claimed.job,
      state: "preflight",
      now: later
    });
  } finally {
    f.cleanup();
  }
});