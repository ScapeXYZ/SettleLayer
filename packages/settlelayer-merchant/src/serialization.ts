import { randomUUID } from "node:crypto";
import type { MerchantLedger } from "./ledger.js";

const localTails = new Map<string, Promise<void>>();

export interface PersistentLockLease {
  readonly lockId: string;
  assertOwned(): void;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** FIFO within this process plus an expiring SQLite lease across processes/restarts. */
export async function withPersistentLock<T>(
  ledger: MerchantLedger,
  lockName: string,
  action: (lease: PersistentLockLease) => Promise<T>,
  options: { leaseMs?: number; acquireTimeoutMs?: number } = {},
): Promise<T> {
  const leaseMs = options.leaseMs ?? 120_000;
  const acquireTimeoutMs = options.acquireTimeoutMs ?? 30_000;
  const previous = localTails.get(lockName) ?? Promise.resolve();
  let releaseLocal!: () => void;
  const current = new Promise<void>((resolve) => { releaseLocal = resolve; });
  const tail = previous.then(() => current);
  localTails.set(lockName, tail);
  await previous;

  const lockId = randomUUID();
  const acquiredBy = Date.now();
  const tryAcquire = () => ledger.transaction(() => {
    const existing = ledger.db.prepare("SELECT lock_id, expires_at FROM session_locks WHERE session_id=?").get(lockName) as
      { lock_id: string; expires_at: number } | undefined;
    if (existing && existing.expires_at > Date.now()) return false;
    ledger.db.prepare(`INSERT INTO session_locks(session_id,lock_id,expires_at) VALUES(?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET lock_id=excluded.lock_id, expires_at=excluded.expires_at`)
      .run(lockName, lockId, Date.now() + leaseMs);
    return true;
  });

  try {
    let acquired = false;
    while (!acquired) {
      try { acquired = tryAcquire(); }
      catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
        const errcode = typeof error === "object" && error !== null && "errcode" in error ? Number(error.errcode) : 0;
        if (code !== "ERR_SQLITE_BUSY" && code !== "SQLITE_BUSY" && code !== "SQLITE_LOCKED" && errcode !== 5 && errcode !== 6) throw error;
      }
      if (Date.now() - acquiredBy > acquireTimeoutMs) throw new Error("session_lock_timeout");
      if (!acquired) await delay(20);
    }
    let leaseLost = false;
    const heartbeat = setInterval(() => {
      try {
        const result = ledger.db.prepare("UPDATE session_locks SET expires_at=? WHERE session_id=? AND lock_id=? AND expires_at>? ")
          .run(Date.now() + leaseMs, lockName, lockId, Date.now());
        if (result.changes !== 1) leaseLost = true;
      } catch { leaseLost = true; }
    }, Math.floor(leaseMs / 3));
    heartbeat.unref();
    const lease: PersistentLockLease = {
      lockId,
      assertOwned() {
        if (leaseLost) throw new Error("persistent_lock_lease_lost");
        const current = ledger.db.prepare("SELECT lock_id, expires_at FROM session_locks WHERE session_id=?").get(lockName) as
          { lock_id: string; expires_at: number } | undefined;
        if (!current || current.lock_id !== lockId || current.expires_at <= Date.now()) {
          leaseLost = true;
          throw new Error("persistent_lock_lease_lost");
        }
      },
    };
    try {
      lease.assertOwned();
      return await action(lease);
    } finally {
      clearInterval(heartbeat);
      ledger.db.prepare("DELETE FROM session_locks WHERE session_id=? AND lock_id=?").run(lockName, lockId);
    }
  } finally {
    releaseLocal();
    if (localTails.get(lockName) === tail) localTails.delete(lockName);
  }
}
