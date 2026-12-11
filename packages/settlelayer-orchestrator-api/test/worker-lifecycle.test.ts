import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { JobSchema, CreateJobRequestSchema } from "@settlelayer/orchestration-contract";
import { OrchestratorDatabase } from "../src/database.js";
import { OrchestratorWorker, loadWorkerConfig } from "../src/worker.js";

async function fixture(workerEnv: NodeJS.ProcessEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), "settlelayer-worker-"));
  const path = join(dir, "jobs.sqlite");
  const a = new OrchestratorDatabase(path);
  const b = new OrchestratorDatabase(path);

  const config = loadWorkerConfig({
    ORCH_DATABASE_PATH: path,
    ORCH_WORKER_EXECUTION_ENABLED: "false",
    ORCH_KILL_SWITCH_PATH: join(dir, "kill-switch"),
    SETTLELAYER_AGENT_PRIVATE_KEY_FILE: join(dir, "unused-agent.key"),
    OPENAI_API_KEY_FILE: join(dir, "unused-openai.key"),
    SETTLELAYER_EVIDENCE_DIR: join(dir, "evidence"),
    SETTLELAYER_MANAGED_AGENT_ADDRESS: `0x${"2".repeat(40)}`,
    SETTLELAYER_MERCHANT_ADDRESS: `0x${"3".repeat(40)}`,
    ...workerEnv
  });

  const first = new OrchestratorWorker(config, a);
  const second = new OrchestratorWorker(config, b);

  return {
    a, b, first, second, config,
    async cleanup() {
      await first.stop();
      await second.stop();
      a.close();
      b.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
}

test("second worker cannot start while first holds lease", async () => {
  const f = await fixture();
  try {
    await f.first.start();
    await assert.rejects(
      f.second.start(), /worker_lease_unavailable/
    );
    assert.equal(f.a.executionEnabled(), false);
  } finally {
    await f.cleanup();
  }
});

test("clean shutdown allows successor worker to start", async () => {
  const f = await fixture();
  try {
    await f.first.start();
    await f.first.stop();
    await f.second.start();
    assert.equal(f.b.executionEnabled(), false);
  } finally {
    await f.cleanup();
  }
});

test("restart quarantines interrupted job without journal", async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const at = new Date(now).toISOString();
    const id = randomUUID();
    const owner = `0x${"1".repeat(40)}`;

    const request = CreateJobRequestSchema.parse({
      task: "Local recovery test",
      targetAddress: `0x${"4".repeat(40)}`,
      mandateId: `0x${"5".repeat(64)}`,
      idempotencyKey: randomUUID()
    });

    const job = JobSchema.parse({
      id, state: "queued", createdAt: at, updatedAt: at,
      report: null,
      financial: {
        reservationAtomic: "20000",
        spendingBudgetAtomic: "15000",
        acceptedSpendAtomic: "0",
        confirmedPaymentAtomic: "0",
        reservedFundsAtomic: "0",
        releasedCollateralAtomic: "0",
        sessionId: null,
        openTransactionHash: null,
        settlementTransactionHash: null,
        receiptRefs: [],
        reconciled: false,
        status: "pending"
      },
      events: [{ state: "queued", at, message: "Test job" }]
    });

    f.a.admitJob({
      id, owner, job, request, now,
      idempotencyKey: request.idempotencyKey,
      requestHash: "local-test",
      createdDay: at.slice(0, 10)
    });

    assert.equal(f.a.acquireWorkerLease("previous-worker", now, 30000), true);
    assert.ok(f.a.claimQueuedJob("previous-worker", now));
    f.a.releaseWorkerLease("previous-worker");

    await f.first.start();

    const stored = f.a.getJob(owner, id);
    assert.ok(stored);
    assert.equal(JobSchema.parse(stored.job).state, "needs_attention");
    assert.equal(f.a.executionEnabled(), false);
  } finally {
    await f.cleanup();
  }
});

test("queued job survives restart and interrupted execution states are quarantined without reopening", async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const at = new Date(now).toISOString();
    const owner = (n: number) => `0x${String(n).repeat(40)}`;
    const request = CreateJobRequestSchema.parse({ task: "Recovery test", targetAddress: `0x${"4".repeat(40)}`,
      mandateId: `0x${"5".repeat(64)}`, idempotencyKey: randomUUID() });

    const create = (state: "queued" | "opening" | "running" | "finalizing" | "awaiting_release", ownerAddress: string) => {
      const id = randomUUID();
      const job = JobSchema.parse({ id, state, createdAt: at, updatedAt: at, report: null,
        financial: { reservationAtomic: "20000", spendingBudgetAtomic: "15000", acceptedSpendAtomic: "0", confirmedPaymentAtomic: "0",
          reservedFundsAtomic: "0", releasedCollateralAtomic: "0", sessionId: null, openTransactionHash: null,
          settlementTransactionHash: null, receiptRefs: [], reconciled: false, status: "pending" },
        events: [{ state, at, message: "Restart fixture" }] });
      f.a.admitJob({ id, owner: ownerAddress, job, request: { ...request, idempotencyKey: randomUUID() },
        idempotencyKey: `${state}-${randomUUID()}`, requestHash: randomUUID(), createdDay: at.slice(0, 10), now });
      if (state !== "queued") {
        f.a.db.prepare("UPDATE orchestration_jobs SET state=? WHERE id=?").run(state, id);
        f.a.db.prepare("UPDATE orchestration_jobs SET job_json=? WHERE id=?").run(JSON.stringify(job), id);
      }
      return id;
    };

    const queuedId = create("queued", owner(1));
    for (const [index, state] of (["opening", "running", "finalizing", "awaiting_release"] as const).entries()) create(state, owner(index + 2));
    await f.first.start();
    assert.equal(JobSchema.parse(f.a.getJob(owner(1), queuedId)!.job).state, "queued");
    const quarantined = f.a.db.prepare("SELECT owner,job_json FROM orchestration_jobs WHERE state='needs_attention'").all() as Array<{ owner: string; job_json: string }>;
    assert.equal(quarantined.length, 4);
    for (const row of quarantined) {
      assert.equal(JobSchema.parse(JSON.parse(row.job_json)).state, "needs_attention");
    }
    assert.equal((f.a.db.prepare("SELECT count(*) AS n FROM orchestration_jobs WHERE open_transaction_hash IS NOT NULL").get() as { n: number }).n, 0);
    assert.equal(f.a.executionEnabled(), false);
  } finally { await f.cleanup(); }
});

test("shutdown waits for active recovery before releasing lease", async () => {
  const f = await fixture();
  let release!: () => void;
  let entered!: () => void;

  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });

  const worker = f.first as unknown as {
    recoverBeforeAdmission: () => Promise<void>;
  };

  worker.recoverBeforeAdmission = async () => {
    entered();
    await gate;
  };

  try {
    const starting = f.first.start();
    await ready;

    const stopping = f.first.stop();

    assert.equal(
      f.b.acquireWorkerLease("competitor", Date.now(), 30000),
      false
    );

    release();

    await Promise.allSettled([starting, stopping]);

    assert.equal(
      f.b.acquireWorkerLease("competitor", Date.now(), 30000),
      true
    );

    f.b.releaseWorkerLease("competitor");
  } finally {
    release();
    await f.cleanup();
  }
});

test("worker rejects execution after lease ownership is lost", async () => {
  const f = await fixture();

  try {
    await f.first.start();

    const worker = f.first as unknown as {
      workerId: string;
      assertMayExecute: () => Promise<void>;
    };

    f.b.releaseWorkerLease(worker.workerId);

    assert.equal(
      f.b.acquireWorkerLease("successor", Date.now(), 30000),
      true
    );

    await assert.rejects(
      worker.assertMayExecute(),
      /worker_lease_lost/
    );

    await f.first.stop();

    assert.equal(
      f.b.ownsWorkerLease("successor", Date.now()),
      true
    );

    f.b.releaseWorkerLease("successor");
  } finally {
    await f.cleanup();
  }
});

test("readiness requires recovery, a valid lease, explicit execution activation, and a clear kill switch", async () => {
  const f = await fixture();
  try {
    await f.first.start();
    const worker = f.first as unknown as {
      readiness: () => Promise<{ ready: boolean; reasons: string[] }>;
      activateExecution: (authorization: string) => Promise<void>;
      workerId: string;
    };
    const initial = await worker.readiness();
    assert.equal(initial.ready, false);
    assert.ok(initial.reasons.includes("execution_not_authorized_or_enabled"));
    assert.ok(initial.reasons.includes("worker_credentials_unavailable_or_invalid"));
    assert.ok(initial.reasons.includes("kill_switch_engaged"));
    await assert.rejects(worker.activateExecution(""), /authorization_invalid/);
    assert.equal(f.a.executionEnabled(), false);

    f.a.releaseWorkerLease(worker.workerId);
    const lostLease = await worker.readiness();
    assert.equal(lostLease.ready, false);
    assert.ok(lostLease.reasons.includes("worker_lease_not_owned"));
  } finally { await f.cleanup(); }
});

test("authorized activation enables work only after recovery and while the kill switch is clear", async () => {
  const testAgentKey = `0x${"1".repeat(64)}` as `0x${string}`;
  const testAgentAddress = privateKeyToAccount(testAgentKey).address;
  const f = await fixture({ ORCH_WORKER_EXECUTION_ENABLED: "true",
    ORCH_LIVE_EXECUTION_AUTHORIZED: "I_REVIEWED_PREFLIGHT_AND_AUTHORIZE_LIVE_EXECUTION", ORCH_OPENAI_KEY_ROTATED: "YES",
    SETTLELAYER_SOURCE_COMMIT_HASH: "a".repeat(40), SETTLELAYER_SOURCE_TREE_CLEAN: "true",
    SETTLELAYER_MANAGED_AGENT_ADDRESS: testAgentAddress });
  try {
    await writeFile(f.config.agentKeyFile, testAgentKey, "utf8");
    await writeFile(f.config.openAiKeyFile, "test-only-placeholder", "utf8");
    await writeFile(f.config.killSwitchPath, "RUN", "utf8");
    await f.first.start();
    const worker = f.first as unknown as { activateExecution: (authorization: string) => Promise<void>; readiness: () => Promise<{ ready: boolean; reasons: string[] }> };
    await worker.activateExecution("I_REVIEWED_PREFLIGHT_AND_AUTHORIZE_LIVE_EXECUTION");
    assert.equal(f.a.executionEnabled(), true);
    assert.equal((await worker.readiness()).ready, true);
    await writeFile(f.config.killSwitchPath, "STOP", "utf8");
    const stopped = await worker.readiness();
    assert.equal(stopped.ready, false);
    assert.ok(stopped.reasons.includes("kill_switch_engaged"));
  } finally { await f.cleanup(); }
});
