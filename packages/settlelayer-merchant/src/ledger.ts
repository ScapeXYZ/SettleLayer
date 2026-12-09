import { DatabaseSync, type StatementSync } from "node:sqlite";

export interface StoredSession {
  sessionId: string;
  owner: string;
  agent: string;
  merchant: string;
  mandateId: string;
  maxAmount: bigint;
  redeemedOnchain: bigint;
  highestAccepted: bigint;
  status: "open" | "closed";
  lifecycleState: "open" | "closing" | "closed" | "closed_offchain";
  serviceEnd: bigint | null;
  claimDeadline: bigint;
  registeredBlock: bigint;
}

export interface StoredRequest {
  sessionId: string;
  requestId: string;
  endpoint: string;
  bindingHash: string;
  parametersJson: string;
  cumulativeAmount: bigint;
  signature: string;
  digest: string;
  responseJson: string;
}

export interface StoredCloseRequest {
  sessionId: string;
  requestId: string;
  payloadHash: string;
  merchant: string;
  finalCumulativeAmount: bigint;
  expiresAt: bigint;
  signature: string;
  digest: string;
  acceptedAt: bigint;
  responseJson: string;
}

export interface PendingSettlement {
  id: string;
  sessionId: string;
  kind: "redeem" | "release";
  cumulativeAmount: bigint;
  previousRedeemed: bigint | null;
  close: boolean;
  nonce: bigint;
  gasLimit: bigint | null;
  gasPrice: bigint | null;
  txHash: string;
  signature: string;
  state: "broadcast_unknown" | "pending" | "confirmed" | "reverted";
  outcomeValid: boolean;
  blockNumber: bigint | null;
  gasUsed: bigint | null;
  effectiveGasPrice: bigint | null;
}

/** uint128/uint256 values are persisted as canonical decimal TEXT, never SQLite INTEGER. */
export class MerchantLedger {
  readonly db: DatabaseSync;
  private readonly statements: Record<string, StatementSync>;

  constructor(path: string | DatabaseSync) {
    this.db = typeof path === "string" ? new DatabaseSync(path, { timeout: 5000 }) : path;
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        agent TEXT NOT NULL,
        merchant TEXT NOT NULL,
        mandate_id TEXT NOT NULL,
        max_amount TEXT NOT NULL,
        redeemed_onchain TEXT NOT NULL,
        highest_accepted TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('open','closed')),
        lifecycle_state TEXT NOT NULL DEFAULT 'open' CHECK(lifecycle_state IN ('open','closing','closed','closed_offchain')),
        service_end TEXT,
        claim_deadline TEXT NOT NULL,
        registered_block TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS request_records (
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        request_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        binding_hash TEXT NOT NULL,
        parameters_json TEXT NOT NULL,
        cumulative_amount TEXT NOT NULL,
        signature TEXT NOT NULL,
        digest TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(session_id, request_id),
        UNIQUE(session_id, cumulative_amount)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS close_requests (
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        request_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        merchant TEXT NOT NULL,
        final_cumulative_amount TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        signature TEXT NOT NULL,
        digest TEXT NOT NULL,
        accepted_at TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(session_id, request_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS session_locks (
        session_id TEXT PRIMARY KEY,
        lock_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS settlements (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        kind TEXT NOT NULL CHECK(kind IN ('redeem','release')),
        cumulative_amount TEXT NOT NULL,
        previous_redeemed TEXT,
        close INTEGER NOT NULL CHECK(close IN (0,1)),
        nonce TEXT NOT NULL,
        gas_limit TEXT,
        gas_price TEXT,
        tx_hash TEXT NOT NULL UNIQUE,
        signature TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('broadcast_unknown','pending','confirmed','reverted')),
        block_number TEXT,
        gas_used TEXT,
        effective_gas_price TEXT,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS settlement_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS operational_failures (
        failure_id INTEGER PRIMARY KEY,
        category TEXT NOT NULL,
        entity_id TEXT,
        code TEXT NOT NULL,
        occurred_at TEXT NOT NULL
      ) STRICT;
    `);
    const sessionColumns = this.db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[];
    if (!sessionColumns.some((column) => column.name === "lifecycle_state")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN lifecycle_state TEXT NOT NULL DEFAULT 'open'");
      this.db.exec("UPDATE sessions SET lifecycle_state=CASE WHEN status='closed' THEN 'closed' ELSE 'open' END");
    }
    if (!sessionColumns.some((column) => column.name === "service_end")) this.db.exec("ALTER TABLE sessions ADD COLUMN service_end TEXT");
    const settlementColumns = this.db.prepare("PRAGMA table_info(settlements)").all() as { name: string }[];
    if (!settlementColumns.some((column) => column.name === "gas_limit")) this.db.exec("ALTER TABLE settlements ADD COLUMN gas_limit TEXT");
    if (!settlementColumns.some((column) => column.name === "gas_price")) this.db.exec("ALTER TABLE settlements ADD COLUMN gas_price TEXT");
    if (!settlementColumns.some((column) => column.name === "previous_redeemed")) this.db.exec("ALTER TABLE settlements ADD COLUMN previous_redeemed TEXT");
    if (!settlementColumns.some((column) => column.name === "outcome_valid")) this.db.exec("ALTER TABLE settlements ADD COLUMN outcome_valid INTEGER NOT NULL DEFAULT 1");
    this.statements = {
      getSession: this.db.prepare("SELECT * FROM sessions WHERE session_id = ?"),
      putSession: this.db.prepare(`INSERT INTO sessions
        (session_id,owner,agent,merchant,mandate_id,max_amount,redeemed_onchain,highest_accepted,status,lifecycle_state,service_end,claim_deadline,registered_block,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET owner=excluded.owner, agent=excluded.agent,
        merchant=excluded.merchant, mandate_id=excluded.mandate_id, max_amount=excluded.max_amount,
        redeemed_onchain=excluded.redeemed_onchain, highest_accepted=excluded.highest_accepted,
        status=excluded.status, lifecycle_state=excluded.lifecycle_state, service_end=excluded.service_end, claim_deadline=excluded.claim_deadline,
        registered_block=excluded.registered_block, updated_at=excluded.updated_at`),
      getRequest: this.db.prepare("SELECT * FROM request_records WHERE session_id = ? AND request_id = ?"),
      insertRequest: this.db.prepare(`INSERT INTO request_records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      updateAccepted: this.db.prepare(`UPDATE sessions SET highest_accepted = ?, redeemed_onchain = ?, updated_at=?
        WHERE session_id = ? AND status='open' AND lifecycle_state='open'`),
      allPending: this.db.prepare("SELECT * FROM settlements WHERE state IN ('broadcast_unknown','pending') ORDER BY updated_at"),
      getSettlement: this.db.prepare("SELECT * FROM settlements WHERE id = ?"),
      insertSettlement: this.db.prepare(`INSERT INTO settlements
        (id,session_id,kind,cumulative_amount,previous_redeemed,close,nonce,gas_limit,gas_price,tx_hash,signature,state,block_number,gas_used,effective_gas_price,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?, ?,NULL,NULL,NULL,?)`),
      getSettlementById: this.db.prepare("SELECT * FROM settlements WHERE id = ?"),
      updateSettlement: this.db.prepare(`UPDATE settlements SET state=?, block_number=?, gas_used=?, effective_gas_price=?, outcome_valid=?, updated_at=? WHERE id=?`),
      updateSessionStatus: this.db.prepare("UPDATE sessions SET redeemed_onchain=?, status=?, lifecycle_state=?, updated_at=? WHERE session_id=?"),
      getRequestsBySession: this.db.prepare("SELECT * FROM request_records WHERE session_id=? ORDER BY created_at, request_id"),
      getAllSessions: this.db.prepare("SELECT * FROM sessions ORDER BY session_id"),
    };
  }

  transaction<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getSession(sessionId: string): StoredSession | undefined {
    const row = this.statements.getSession.get(sessionId) as Record<string, string> | undefined;
    if (!row) return undefined;
    return {
      sessionId: row.session_id,
      owner: row.owner,
      agent: row.agent,
      merchant: row.merchant,
      mandateId: row.mandate_id,
      maxAmount: BigInt(row.max_amount),
      redeemedOnchain: BigInt(row.redeemed_onchain),
      highestAccepted: BigInt(row.highest_accepted),
      status: row.status as StoredSession["status"],
      lifecycleState: (row.lifecycle_state ?? row.status) as StoredSession["lifecycleState"],
      serviceEnd: row.service_end === null ? null : BigInt(row.service_end!),
      claimDeadline: BigInt(row.claim_deadline),
      registeredBlock: BigInt(row.registered_block),
    };
  }

  saveSession(session: StoredSession): void {
    this.statements.putSession.run(
      session.sessionId, session.owner, session.agent, session.merchant, session.mandateId,
      session.maxAmount.toString(), session.redeemedOnchain.toString(), session.highestAccepted.toString(),
      session.status, session.lifecycleState, session.serviceEnd?.toString() ?? null,
      session.claimDeadline.toString(), session.registeredBlock.toString(), new Date().toISOString(),
    );
  }

  getRequest(sessionId: string, requestId: string): StoredRequest | undefined {
    const row = this.statements.getRequest.get(sessionId, requestId) as Record<string, string> | undefined;
    if (!row) return undefined;
    return {
      sessionId: row.session_id, requestId: row.request_id, endpoint: row.endpoint,
      bindingHash: row.binding_hash, parametersJson: row.parameters_json,
      cumulativeAmount: BigInt(row.cumulative_amount), signature: row.signature,
      digest: row.digest, responseJson: row.response_json,
    };
  }

  getCloseRequest(sessionId: string, requestId: string): StoredCloseRequest | undefined {
    const row = this.db.prepare("SELECT * FROM close_requests WHERE session_id=? AND request_id=?")
      .get(sessionId, requestId) as Record<string, string> | undefined;
    if (!row) return undefined;
    return { sessionId: row.session_id, requestId: row.request_id, payloadHash: row.payload_hash,
      merchant: row.merchant, finalCumulativeAmount: BigInt(row.final_cumulative_amount),
      expiresAt: BigInt(row.expires_at), signature: row.signature, digest: row.digest,
      acceptedAt: BigInt(row.accepted_at), responseJson: row.response_json };
  }

  acceptCloseRequest(request: StoredCloseRequest, assertLockOwned: () => void = () => undefined): void {
    this.transaction(() => {
      const sessionUpdate = this.db.prepare(`UPDATE sessions SET lifecycle_state='closing',updated_at=?
        WHERE session_id=? AND status='open' AND lifecycle_state='open'`)
        .run(new Date().toISOString(), request.sessionId);
      if (sessionUpdate.changes !== 1) throw new Error("session_not_open_for_close");
      this.db.prepare(`INSERT INTO close_requests
        (session_id,request_id,payload_hash,merchant,final_cumulative_amount,expires_at,signature,digest,accepted_at,response_json,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(request.sessionId, request.requestId, request.payloadHash, request.merchant,
          request.finalCumulativeAmount.toString(), request.expiresAt.toString(), request.signature,
          request.digest, request.acceptedAt.toString(), request.responseJson, new Date().toISOString());
      assertLockOwned();
    });
  }

  acceptRequest(request: StoredRequest, onchainRedeemed: bigint): void {
    this.transaction(() => {
      this.statements.insertRequest.run(
        request.sessionId, request.requestId, request.endpoint, request.bindingHash,
        request.parametersJson, request.cumulativeAmount.toString(), request.signature,
        request.digest, request.responseJson, new Date().toISOString(),
      );
      const result = this.statements.updateAccepted.run(
        request.cumulativeAmount.toString(), onchainRedeemed.toString(), new Date().toISOString(), request.sessionId,
      );
      if (result.changes !== 1) throw new Error("session_not_open_for_paid_request");
    });
  }

  addPendingSettlement(settlement: PendingSettlement): void {
    this.statements.insertSettlement.run(
      settlement.id, settlement.sessionId, settlement.kind, settlement.cumulativeAmount.toString(),
      settlement.previousRedeemed?.toString() ?? null, Number(settlement.close),
      settlement.nonce.toString(), settlement.gasLimit?.toString() ?? null, settlement.gasPrice?.toString() ?? null,
      settlement.txHash, settlement.signature, settlement.state, new Date().toISOString(),
    );
  }

  getSettlementById(id: string): PendingSettlement | undefined {
    const row = this.statements.getSettlementById.get(id) as Record<string, string | null> | undefined;
    if (!row) return undefined;
    return {
      id: row.id!, sessionId: row.session_id!, kind: row.kind as PendingSettlement["kind"],
      cumulativeAmount: BigInt(row.cumulative_amount!),
      previousRedeemed: row.previous_redeemed === null ? null : BigInt(row.previous_redeemed!),
      close: Number(row.close) === 1, nonce: BigInt(row.nonce!), outcomeValid: Number(row.outcome_valid) !== 0,
      gasLimit: row.gas_limit === null ? null : BigInt(row.gas_limit!),
      gasPrice: row.gas_price === null ? null : BigInt(row.gas_price!),
      txHash: row.tx_hash!, signature: row.signature!, state: row.state as PendingSettlement["state"],
      blockNumber: row.block_number === null ? null : BigInt(row.block_number),
      gasUsed: row.gas_used === null ? null : BigInt(row.gas_used),
      effectiveGasPrice: row.effective_gas_price === null ? null : BigInt(row.effective_gas_price),
    };
  }

  pendingSettlements(): PendingSettlement[] {
    return (this.statements.allPending.all() as Record<string, string | null>[]).map((row) => ({
      id: row.id!, sessionId: row.session_id!, cumulativeAmount: BigInt(row.cumulative_amount!),
      previousRedeemed: row.previous_redeemed === null ? null : BigInt(row.previous_redeemed!),
      kind: row.kind as PendingSettlement["kind"],
      close: Number(row.close) === 1, nonce: BigInt(row.nonce!), outcomeValid: Number(row.outcome_valid) !== 0,
      gasLimit: row.gas_limit === null ? null : BigInt(row.gas_limit!),
      gasPrice: row.gas_price === null ? null : BigInt(row.gas_price!), txHash: row.tx_hash!, signature: row.signature!,
      state: row.state as PendingSettlement["state"],
      blockNumber: row.block_number === null ? null : BigInt(row.block_number),
      gasUsed: row.gas_used === null ? null : BigInt(row.gas_used),
      effectiveGasPrice: row.effective_gas_price === null ? null : BigInt(row.effective_gas_price),
    }));
  }

  updateSettlement(settlement: PendingSettlement): void {
    this.statements.updateSettlement.run(
      settlement.state, settlement.blockNumber?.toString() ?? null, settlement.gasUsed?.toString() ?? null,
      settlement.effectiveGasPrice?.toString() ?? null, Number(settlement.outcomeValid), new Date().toISOString(), settlement.id,
    );
  }

  updateObservedSession(sessionId: string, redeemed: bigint, closed: boolean): void {
    if (closed) {
      this.statements.updateSessionStatus.run(redeemed.toString(), "closed", "closed", new Date().toISOString(), sessionId);
    } else {
      this.db.prepare("UPDATE sessions SET redeemed_onchain=?, updated_at=? WHERE session_id=?")
        .run(redeemed.toString(), new Date().toISOString(), sessionId);
    }
  }

  updateLifecycle(sessionId: string, lifecycleState: StoredSession["lifecycleState"]): void {
    this.db.prepare("UPDATE sessions SET lifecycle_state=?, status=?, updated_at=? WHERE session_id=?")
      .run(lifecycleState, lifecycleState === "closed" || lifecycleState === "closed_offchain" ? "closed" : "open", new Date().toISOString(), sessionId);
  }

  settlementsForSession(sessionId: string): Array<Record<string, string | boolean | null>> {
    const rows = this.db.prepare(`SELECT kind,cumulative_amount,close,tx_hash,state,block_number,gas_used,effective_gas_price,outcome_valid
      FROM settlements WHERE session_id=? ORDER BY updated_at`).all(sessionId) as Record<string, string | number | null>[];
    return rows.map((row) => ({ kind: row.kind as string, cumulativeAmount: row.cumulative_amount as string,
      close: Number(row.close) === 1, transactionHash: row.tx_hash as string, state: row.state as string,
      blockNumber: row.block_number as string | null, gasUsed: row.gas_used as string | null,
      effectiveGasPrice: row.effective_gas_price as string | null,
      outcomeValid: Number(row.outcome_valid) !== 0,
      gasLossWei: row.gas_used === null || row.effective_gas_price === null ? null :
        (BigInt(String(row.gas_used)) * BigInt(String(row.effective_gas_price))).toString() }));
  }

  recordOperationalFailure(category: string, entityId: string | null, code: string): void {
    const safe = /^[a-z0-9_.-]{1,64}$/i.test(code) ? code : "unspecified_failure";
    this.db.prepare("INSERT INTO operational_failures(category,entity_id,code,occurred_at) VALUES(?,?,?,?)")
      .run(category, entityId, safe, new Date().toISOString());
  }

  requestsForSession(sessionId: string): StoredRequest[] {
    return (this.statements.getRequestsBySession.all(sessionId) as Record<string, string>[]).map((row) => ({
      sessionId: row.session_id, requestId: row.request_id, endpoint: row.endpoint,
      bindingHash: row.binding_hash, parametersJson: row.parameters_json,
      cumulativeAmount: BigInt(row.cumulative_amount), signature: row.signature, digest: row.digest,
      responseJson: row.response_json,
    }));
  }

  allSessions(): StoredSession[] {
    return (this.statements.getAllSessions.all() as Record<string, string>[]).map((row) => ({
      sessionId: row.session_id, owner: row.owner, agent: row.agent, merchant: row.merchant,
      mandateId: row.mandate_id, maxAmount: BigInt(row.max_amount), redeemedOnchain: BigInt(row.redeemed_onchain),
      highestAccepted: BigInt(row.highest_accepted), status: row.status as StoredSession["status"],
      lifecycleState: (row.lifecycle_state ?? row.status) as StoredSession["lifecycleState"],
      serviceEnd: row.service_end === null ? null : BigInt(row.service_end!),
      claimDeadline: BigInt(row.claim_deadline), registeredBlock: BigInt(row.registered_block),
    }));
  }

  close(): void {
    this.db.close();
  }
}
