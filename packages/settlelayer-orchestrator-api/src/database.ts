import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export interface ChallengeRow { id: string; nonce: string; address: string; origin: string; chainId: number; message: string; expiresAt: number; }
export interface SessionRow { address: string; expiresAt: number; }
export interface StoredJobRow { owner: string; job: unknown; request: unknown; requestHash: string; idempotencyKey: string; attemptPath: string | null; openTransactionHash: string | null; }

export class AdmissionError extends Error {
  constructor(readonly code: "IDEMPOTENCY_CONFLICT" | "ACTIVE_JOB_EXISTS" | "DAILY_LIMIT") { super(code); }
}

export class OrchestratorDatabase {
  readonly db: DatabaseSync;
  constructor(path: string | DatabaseSync) {
    this.db = typeof path === "string" ? new DatabaseSync(path, { timeout: 5000 }) : path;
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS auth_challenges (
        id TEXT PRIMARY KEY, nonce TEXT NOT NULL, address TEXT NOT NULL, origin TEXT NOT NULL,
        chain_id INTEGER NOT NULL CHECK(chain_id=44005), message TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS auth_challenges_expiry ON auth_challenges(expires_at);
      CREATE TABLE IF NOT EXISTS auth_sessions (
        token_hash TEXT PRIMARY KEY, address TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS auth_sessions_owner ON auth_sessions(address,expires_at);
      CREATE TABLE IF NOT EXISTS rate_limits (
        bucket TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL CHECK(count>=0)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS orchestration_jobs (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
        state TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, created_day TEXT NOT NULL,
        job_json TEXT NOT NULL, request_json TEXT NOT NULL DEFAULT '{}', attempt_path TEXT, open_transaction_hash TEXT,
        UNIQUE(owner,idempotency_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS orchestration_jobs_owner_created ON orchestration_jobs(owner,created_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS orchestration_jobs_daily ON orchestration_jobs(created_day);
      CREATE UNIQUE INDEX IF NOT EXISTS orchestration_jobs_one_active_owner ON orchestration_jobs(owner)
        WHERE state IN ('queued','preflight','opening','running','finalizing','awaiting_release','needs_attention');
      CREATE TABLE IF NOT EXISTS worker_lease (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), worker_id TEXT NOT NULL, expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS operator_policy (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), execution_enabled INTEGER NOT NULL CHECK(execution_enabled IN (0,1)), updated_at INTEGER NOT NULL
      ) STRICT;
      INSERT OR IGNORE INTO operator_policy(singleton,execution_enabled,updated_at) VALUES(1,0,0);
    `);
    const jobColumns = this.db.prepare("PRAGMA table_info(orchestration_jobs)").all() as Array<{ name: string }>;
    if (!jobColumns.some((column) => column.name === "request_json")) {
      this.db.exec("ALTER TABLE orchestration_jobs ADD COLUMN request_json TEXT NOT NULL DEFAULT '{}'");
    }
  }
  createChallenge(row: ChallengeRow, now: number): void {
    this.db.prepare(`INSERT INTO auth_challenges(id,nonce,address,origin,chain_id,message,created_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(row.id, row.nonce, row.address, row.origin, row.chainId, row.message, now, row.expiresAt);
  }
  getChallenge(id: string): ChallengeRow | undefined {
    const row = this.db.prepare(`SELECT id,nonce,address,origin,chain_id,message,expires_at FROM auth_challenges WHERE id=?`).get(id) as
      { id: string; nonce: string; address: string; origin: string; chain_id: number; message: string; expires_at: number } | undefined;
    return row && { id: row.id, nonce: row.nonce, address: row.address, origin: row.origin, chainId: row.chain_id, message: row.message, expiresAt: row.expires_at };
  }
  consumeChallenge(id: string, now: number): boolean {
    return this.db.prepare(`UPDATE auth_challenges SET consumed_at=? WHERE id=? AND consumed_at IS NULL AND expires_at>?`).run(now, id, now).changes === 1;
  }
  createSession(token: string, address: string, now: number, expiresAt: number): void {
    this.db.prepare(`INSERT INTO auth_sessions(token_hash,address,created_at,expires_at) VALUES(?,?,?,?)`)
      .run(hashToken(token), address, now, expiresAt);
  }
  getSession(token: string, now: number): SessionRow | undefined {
    const row = this.db.prepare(`SELECT address,expires_at FROM auth_sessions WHERE token_hash=? AND revoked_at IS NULL AND expires_at>?`)
      .get(hashToken(token), now) as { address: string; expires_at: number } | undefined;
    return row && { address: row.address, expiresAt: row.expires_at };
  }
  revokeSession(token: string, now: number): void {
    this.db.prepare(`UPDATE auth_sessions SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL`).run(now, hashToken(token));
  }
  incrementRate(bucket: string, now: number, windowMs: number): number {
    const start = Math.floor(now / windowMs) * windowMs;
    this.db.prepare(`INSERT INTO rate_limits(bucket,window_start,count) VALUES(?,?,1)
      ON CONFLICT(bucket) DO UPDATE SET window_start=excluded.window_start,
      count=CASE WHEN rate_limits.window_start=excluded.window_start THEN rate_limits.count+1 ELSE 1 END`).run(bucket, start);
    return Number((this.db.prepare(`SELECT count FROM rate_limits WHERE bucket=?`).get(bucket) as { count: number }).count);
  }
  admitJob(input: { id: string; owner: string; idempotencyKey: string; requestHash: string; createdDay: string; job: unknown; request: unknown; now: number }): { job: unknown; replayed: boolean } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.db.prepare("SELECT request_hash,job_json FROM orchestration_jobs WHERE owner=? AND idempotency_key=?")
        .get(input.owner, input.idempotencyKey) as { request_hash: string; job_json: string } | undefined;
      if (previous) {
        if (previous.request_hash !== input.requestHash) throw new AdmissionError("IDEMPOTENCY_CONFLICT");
        this.db.exec("COMMIT");
        return { job: JSON.parse(previous.job_json) as unknown, replayed: true };
      }
      const active = this.db.prepare("SELECT 1 AS found FROM orchestration_jobs WHERE owner=? AND state IN ('queued','preflight','opening','running','finalizing','awaiting_release','needs_attention') LIMIT 1")
        .get(input.owner);
      if (active) throw new AdmissionError("ACTIVE_JOB_EXISTS");
      const ownerCount = this.db.prepare("SELECT count(*) AS total FROM orchestration_jobs WHERE owner=? AND created_day=?")
        .get(input.owner, input.createdDay) as { total: number };
      const globalCount = this.db.prepare("SELECT count(*) AS total FROM orchestration_jobs WHERE created_day=?").get(input.createdDay) as { total: number };
      if (ownerCount.total >= 3 || globalCount.total >= 20) throw new AdmissionError("DAILY_LIMIT");
      this.db.prepare(`INSERT INTO orchestration_jobs(id,owner,idempotency_key,request_hash,state,created_at,updated_at,created_day,job_json,request_json)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(input.id, input.owner, input.idempotencyKey, input.requestHash, "queued", input.now, input.now,
        input.createdDay, JSON.stringify(input.job), JSON.stringify(input.request));
      this.db.exec("COMMIT");
      return { job: input.job, replayed: false };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  getJob(owner: string, id: string): StoredJobRow | undefined {
    const row = this.db.prepare("SELECT owner,job_json,request_json,request_hash,idempotency_key,attempt_path,open_transaction_hash FROM orchestration_jobs WHERE owner=? AND id=?")
      .get(owner, id) as { owner: string; job_json: string; request_json: string; request_hash: string; idempotency_key: string; attempt_path: string | null; open_transaction_hash: string | null } | undefined;
    return row && { owner: row.owner, job: JSON.parse(row.job_json) as unknown, request: JSON.parse(row.request_json) as unknown, requestHash: row.request_hash,
      idempotencyKey: row.idempotency_key, attemptPath: row.attempt_path, openTransactionHash: row.open_transaction_hash };
  }
  listJobs(owner: string, limit: number, before: { createdAt: number; id: string } | undefined): unknown[] {
    const rows = before
      ? this.db.prepare("SELECT job_json FROM orchestration_jobs WHERE owner=? AND (created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC,id DESC LIMIT ?")
        .all(owner, before.createdAt, before.createdAt, before.id, limit)
      : this.db.prepare("SELECT job_json FROM orchestration_jobs WHERE owner=? ORDER BY created_at DESC,id DESC LIMIT ?").all(owner, limit);
    return rows.map((row) => JSON.parse((row as { job_json: string }).job_json) as unknown);
  }
  updateJob(input: { id: string; owner: string; job: unknown; state: string; now: number; workerId: string; attemptPath?: string | null; openTransactionHash?: string | null }): void {
    const result = this.db.prepare(`UPDATE orchestration_jobs SET state=?,updated_at=?,job_json=?,
      attempt_path=COALESCE(?,attempt_path),open_transaction_hash=COALESCE(?,open_transaction_hash)
      WHERE id=? AND owner=? AND EXISTS (
        SELECT 1 FROM worker_lease
        WHERE singleton=1 AND worker_id=? AND expires_at>?
      )`)
      .run(input.state, input.now, JSON.stringify(input.job),
        input.attemptPath ?? null, input.openTransactionHash ?? null,
        input.id, input.owner, input.workerId, input.now);

    if (result.changes !== 1) {
      throw new Error("job_update_lease_or_identity_invalid");
    }
  }

  acquireWorkerLease(workerId: string, now: number, durationMs: number): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare("SELECT worker_id,expires_at FROM worker_lease WHERE singleton=1").get() as { worker_id: string; expires_at: number } | undefined;
      if (current && current.worker_id !== workerId && current.expires_at > now) { this.db.exec("ROLLBACK"); return false; }
      this.db.prepare(`INSERT INTO worker_lease(singleton,worker_id,expires_at) VALUES(1,?,?)
        ON CONFLICT(singleton) DO UPDATE SET worker_id=excluded.worker_id,expires_at=excluded.expires_at`).run(workerId, now + durationMs);
      this.db.exec("COMMIT"); return true;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  ownsWorkerLease(workerId: string, now: number): boolean {
    const row = this.db.prepare(
      "SELECT worker_id FROM worker_lease WHERE singleton=1 AND worker_id=? AND expires_at>?"
    ).get(workerId, now);
    return row !== undefined;
  }

  renewWorkerLease(workerId: string, now: number, durationMs: number): boolean {
    const result = this.db.prepare(
      "UPDATE worker_lease SET expires_at=? WHERE singleton=1 AND worker_id=? AND expires_at>?"
    ).run(now + durationMs, workerId, now);
    return result.changes === 1;
  }

  releaseWorkerLease(workerId: string): void { this.db.prepare("DELETE FROM worker_lease WHERE singleton=1 AND worker_id=?").run(workerId); }
  claimQueuedJob(workerId: string, now: number): StoredJobRow | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const lease = this.db.prepare("SELECT worker_id,expires_at FROM worker_lease WHERE singleton=1").get() as { worker_id: string; expires_at: number } | undefined;
      if (!lease || lease.worker_id !== workerId || lease.expires_at <= now) { this.db.exec("ROLLBACK"); return undefined; }
      const row = this.db.prepare("SELECT id,owner,job_json,request_json,request_hash,idempotency_key,attempt_path,open_transaction_hash FROM orchestration_jobs WHERE state='queued' AND NOT EXISTS (SELECT 1 FROM orchestration_jobs WHERE state IN ('preflight','opening','running','finalizing','awaiting_release','needs_attention')) ORDER BY created_at,id LIMIT 1")
        .get() as { id: string; owner: string; job_json: string; request_json: string; request_hash: string; idempotency_key: string; attempt_path: string | null; open_transaction_hash: string | null } | undefined;
      if (row) {
        const job = JSON.parse(row.job_json);
        const at = new Date(now).toISOString();
        job.state = "preflight";
        job.updatedAt = at;
        job.events.push({ state: "preflight", at, message: "Job claimed by worker" });
        const changed = this.db.prepare("UPDATE orchestration_jobs SET state='preflight',updated_at=?,job_json=? WHERE id=? AND state='queued'")
          .run(now, JSON.stringify(job), row.id);
        if (changed.changes !== 1) throw new Error("atomic_job_claim_failed");
        row.job_json = JSON.stringify(job);
      }
      this.db.exec("COMMIT");
      return row && { owner: row.owner, job: JSON.parse(row.job_json) as unknown, request: JSON.parse(row.request_json) as unknown, requestHash: row.request_hash,
        idempotencyKey: row.idempotency_key, attemptPath: row.attempt_path, openTransactionHash: row.open_transaction_hash };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  setExecutionEnabled(enabled: boolean, now: number): void {
    this.db.prepare("UPDATE operator_policy SET execution_enabled=?,updated_at=? WHERE singleton=1").run(enabled ? 1 : 0, now);
  }
  executionEnabled(): boolean {
    return (this.db.prepare("SELECT execution_enabled FROM operator_policy WHERE singleton=1").get() as { execution_enabled: number }).execution_enabled === 1;
  }
  jobsInRecovery(): Array<{ owner: string; job: unknown; request: unknown; attemptPath: string | null; openTransactionHash: string | null; state: string }> {
    return (this.db.prepare("SELECT owner,job_json,request_json,attempt_path,open_transaction_hash,state FROM orchestration_jobs WHERE state IN ('preflight','opening','running','finalizing','awaiting_release') ORDER BY created_at")
      .all() as Array<{ owner: string; job_json: string; request_json: string; attempt_path: string | null; open_transaction_hash: string | null; state: string }>).map((row) => ({ owner: row.owner,
        job: JSON.parse(row.job_json) as unknown, request: JSON.parse(row.request_json) as unknown, attemptPath: row.attempt_path,
        openTransactionHash: row.open_transaction_hash, state: row.state }));
  }
  close(): void { this.db.close(); }
}

export function hashToken(token: string): string { return createHash("sha256").update(token).digest("hex"); }
