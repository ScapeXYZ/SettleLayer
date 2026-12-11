import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { ApiErrorSchema, CreateJobRequestSchema, CreateJobResponseSchema, FinancialResultSchema, GetJobResponseSchema,
  JobSchema, ListJobsQuerySchema, ListJobsResponseSchema, PublicConfigSchema } from "@settlelayer/orchestration-contract";
import type { ApiConfig } from "./config.js";
import { AuthService, CSRF_HEADER, CSRF_VALUE, SESSION_COOKIE } from "./auth.js";
import { AdmissionError, OrchestratorDatabase } from "./database.js";

const BODY_LIMIT = 16 * 1024;
const ADDRESS = (value: string) => value;
type ApiContext = Context;

export function createApiApp(config: ApiConfig, db = new OrchestratorDatabase(config.databasePath), clock = () => Date.now()) {
  const app = new Hono(); const auth = new AuthService(db, config, clock);
  app.use("*", async (c, next) => {
    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
    await next();
  });
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/healthz/live", (c) => c.json({ status: "ok" }));
  app.get("/healthz/ready", async (c) => {
    const readiness = await checkWorkerReadiness(config.workerHealthUrl);
    return c.json({ ...readiness, checkedAt: new Date(clock()).toISOString() }, readiness.ready ? 200 : 503);
  });
  app.get("/config", async (c) => {
    const readiness = await checkWorkerReadiness(config.workerHealthUrl);
    return c.json(PublicConfigSchema.parse({
    chainId: 44005, network: "QDay Aevum Testnet", rpcUrl: "https://rpc-test.qday.info",
    vaultAddress: "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13", tokenAddress: "0x456569838f1d43009A91ebA4263147Afd7233483",
    tokenSymbol: "tUSD8", tokenDecimals: 6, managedAgentAddress: ADDRESS(config.managedAgentAddress), merchantAddress: ADDRESS(config.merchantAddress),
    reservationAtomic: "20000", spendingBudgetAtomic: "15000", serviceAvailable: config.serviceAvailable,
    readiness: { ...readiness, checkedAt: new Date(clock()).toISOString() },
  }));
  });

  const validatePost = (c: ApiContext): "origin" | "csrf" | undefined => {
    const origin = c.req.header("origin");
    if (!origin || !config.allowedOrigins.has(origin)) return "origin";
    if (c.req.header(CSRF_HEADER) !== CSRF_VALUE) return "csrf";
    return undefined;
  };
  const readJson = async (request: Request): Promise<unknown> => {
    const length = Number(request.headers.get("content-length") ?? 0);
    if (length > BODY_LIMIT) throw new RangeError("request_body_too_large");
    if (!request.body) throw new TypeError("invalid_json");
    const reader = request.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
    for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > BODY_LIMIT) { await reader.cancel(); throw new RangeError("request_body_too_large"); } chunks.push(part.value); }
    const all = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(all)) as unknown; } catch { throw new TypeError("invalid_json"); }
  };
  const fail = (_c: ApiContext, code: "INVALID_REQUEST" | "CSRF_REQUIRED" | "UNAUTHENTICATED" | "FORBIDDEN" | "RATE_LIMITED" | "NOT_FOUND" | "SERVICE_UNAVAILABLE" | "IDEMPOTENCY_CONFLICT" | "ACTIVE_JOB_EXISTS" | "DAILY_LIMIT", message: string, status: number): Response =>
    Response.json(ApiErrorSchema.parse({ error: { code, message, requestId: randomUUID() } }), { status });
  const gate = (c: ApiContext, ip: string): Response | undefined => {
    const issue = validatePost(c);
    if (issue === "origin") return fail(c, "INVALID_REQUEST", "Origin is not approved", 400);
    if (issue === "csrf") return fail(c, "CSRF_REQUIRED", "Required CSRF header is missing", 400);
    if (!auth.rateIp(ip)) return Response.json(ApiErrorSchema.parse({ error: { code: "RATE_LIMITED", message: "Rate limit exceeded", requestId: randomUUID() } }), { status: 429 });
    return undefined;
  };
  app.post("/auth/challenge", async (c) => {
    const ip = c.req.header("x-orchestrator-client-ip") ?? "unknown";
    const blocked = gate(c, ip); if (blocked) return blocked;
    let body: unknown; try { body = await readJson(c.req.raw); } catch (e) { return fail(c, "INVALID_REQUEST", e instanceof RangeError ? "Request body too large" : "Invalid JSON body", e instanceof RangeError ? 413 : 400); }
    const result = auth.challenge(body, c.req.header("origin")!); return c.json(result.body, result.status as 200 | 400 | 401 | 403 | 429);
  });
  app.post("/auth/verify", async (c) => {
    const ip = c.req.header("x-orchestrator-client-ip") ?? "unknown";
    const blocked = gate(c, ip); if (blocked) return blocked;
    let body: unknown; try { body = await readJson(c.req.raw); } catch (e) { return fail(c, "INVALID_REQUEST", e instanceof RangeError ? "Request body too large" : "Invalid JSON body", e instanceof RangeError ? 413 : 400); }
    const result = await auth.verify(body, c.req.header("origin")!);
    if (result.cookie) setCookie(c, SESSION_COOKIE, result.cookie.value, { httpOnly: true, secure: true, sameSite: "Strict", path: "/", maxAge: result.cookie.maxAge });
    return c.json(result.body, result.status as 200 | 400 | 401 | 403 | 429);
  });
  app.post("/auth/logout", (c) => {
    const ip = c.req.header("x-orchestrator-client-ip") ?? "unknown";
    const blocked = gate(c, ip); if (blocked) return blocked;
    const token = getCookie(c, SESSION_COOKIE); const result = auth.logout(token);
    deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true, sameSite: "Strict", httpOnly: true });
    return c.json(result.body, result.status as 200 | 400 | 401 | 403 | 429);
  });
  const requireOwner = (c: ApiContext) => auth.session(getCookie(c, SESSION_COOKIE));
  const requestIp = (c: ApiContext) => c.req.header("x-orchestrator-client-ip") ?? "unknown";
  const limitedOwner = (c: ApiContext): { ok: true; owner: NonNullable<ReturnType<typeof requireOwner>> } | { ok: false; response: Response } => {
    const owner = requireOwner(c);
    if (!owner) return { ok: false, response: fail(c, "UNAUTHENTICATED", "Authentication required", 401) };
    if (!auth.rateWallet(owner.address)) return { ok: false, response: fail(c, "RATE_LIMITED", "Rate limit exceeded", 429) };
    return { ok: true, owner };
  };

  app.post("/jobs", async (c) => {
    const blocked = gate(c, requestIp(c)); if (blocked) return blocked;
    const authResult = limitedOwner(c); if (!authResult.ok) return authResult.response;
    let body: unknown;
    try { body = await readJson(c.req.raw); }
    catch (e) { return fail(c, "INVALID_REQUEST", e instanceof RangeError ? "Request body too large" : "Invalid JSON body", e instanceof RangeError ? 413 : 400); }
    const parsed = CreateJobRequestSchema.safeParse(body);
    if (!parsed.success || parsed.data.idempotencyKey !== c.req.header("Idempotency-Key")) {
      return fail(c, "INVALID_REQUEST", "Job request or idempotency header is invalid", 400);
    }
    if (!config.serviceAvailable) return fail(c, "SERVICE_UNAVAILABLE", "Orchestration is not ready", 503);
    const now = clock(); const createdAt = new Date(now).toISOString(); const owner = authResult.owner.address;
    const requestHash = createHash("sha256").update(JSON.stringify({ owner, ...parsed.data })).digest("hex");
    const job = JobSchema.parse({
      id: randomUUID(), state: "queued", createdAt, updatedAt: createdAt, report: null,
      financial: FinancialResultSchema.parse({ reservationAtomic: "20000", spendingBudgetAtomic: "15000", acceptedSpendAtomic: "0",
        confirmedPaymentAtomic: "0", reservedFundsAtomic: "0", releasedCollateralAtomic: "0", sessionId: null, openTransactionHash: null,
        settlementTransactionHash: null, receiptRefs: [], reconciled: false, status: "pending" }),
      events: [{ state: "queued", at: createdAt, message: "Accepted into durable queue; worker execution remains disabled" }],
    });
    try {
      const result = db.admitJob({ id: job.id, owner: owner.toLowerCase(), idempotencyKey: parsed.data.idempotencyKey, requestHash,
        createdDay: createdAt.slice(0, 10), job, request: parsed.data, now });
      const response = CreateJobResponseSchema.parse({ job: result.job, replayed: result.replayed });
      return c.json(response, result.replayed ? 200 : 202);
    } catch (error) {
      if (error instanceof AdmissionError) {
        const status = error.code === "DAILY_LIMIT" ? 429 : 409;
        return fail(c, error.code, error.code === "DAILY_LIMIT" ? "Daily job limit reached" : "Job conflicts with existing work", status);
      }
      throw error;
    }
  });

  app.get("/jobs/:id", (c) => {
    if (!auth.rateIp(requestIp(c))) return fail(c, "RATE_LIMITED", "Rate limit exceeded", 429);
    const authResult = limitedOwner(c); if (!authResult.ok) return authResult.response;
    const row = db.getJob(authResult.owner.address.toLowerCase(), c.req.param("id"));
    if (!row) return fail(c, "NOT_FOUND", "Job not found", 404);
    return c.json(GetJobResponseSchema.parse({ job: row.job }));
  });

  app.get("/jobs", (c) => {
    if (!auth.rateIp(requestIp(c))) return fail(c, "RATE_LIMITED", "Rate limit exceeded", 429);
    const authResult = limitedOwner(c); if (!authResult.ok) return authResult.response;
    const query = ListJobsQuerySchema.safeParse(c.req.query());
    if (!query.success) return fail(c, "INVALID_REQUEST", "Invalid job list query", 400);
    const cursor = decodeCursor(query.data.cursor);
    if (query.data.cursor && !cursor) return fail(c, "INVALID_REQUEST", "Invalid job cursor", 400);
    const rows = db.listJobs(authResult.owner.address.toLowerCase(), query.data.limit + 1, cursor).map((row) => JobSchema.parse(row));
    const hasMore = rows.length > query.data.limit; const jobs = rows.slice(0, query.data.limit);
    const last = jobs.at(-1);
    const nextCursor = hasMore && last ? encodeCursor(Date.parse(last.createdAt), last.id) : null;
    return c.json(ListJobsResponseSchema.parse({ jobs, nextCursor }));
  });
  app.onError((_error, c) => c.json({ error: { code: "INTERNAL_ERROR", message: "Internal server error", requestId: randomUUID() } }, 500));
  return { app, db, auth };
}

async function checkWorkerReadiness(url: string): Promise<{ ready: boolean; serviceAvailable: boolean; reasons: string[] }> {
  try {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(1500) });
    const body: unknown = await response.json();
    const parsed = zWorkerReadiness(body);
    if (!response.ok || !parsed.ready || !parsed.recoveryComplete || !parsed.leaseOwned || !parsed.executionEnabled || !parsed.killSwitchClear || !parsed.credentialsAvailable) {
      return { ready: false, serviceAvailable: false, reasons: parsed.reasons.length ? parsed.reasons : ["worker_not_ready"] };
    }
    return { ready: true, serviceAvailable: true, reasons: [] };
  } catch {
    return { ready: false, serviceAvailable: false, reasons: ["worker_readiness_unavailable"] };
  }
}

function zWorkerReadiness(value: unknown): { ready: boolean; recoveryComplete: boolean; leaseOwned: boolean; executionEnabled: boolean; killSwitchClear: boolean; credentialsAvailable: boolean; reasons: string[] } {
  if (!value || typeof value !== "object") throw new Error("worker_readiness_invalid");
  const row = value as Record<string, unknown>;
  if (typeof row.ready !== "boolean" || typeof row.recoveryComplete !== "boolean" || typeof row.leaseOwned !== "boolean" ||
      typeof row.executionEnabled !== "boolean" || typeof row.killSwitchClear !== "boolean" || typeof row.credentialsAvailable !== "boolean" || !Array.isArray(row.reasons) ||
      row.reasons.some((reason) => typeof reason !== "string")) throw new Error("worker_readiness_invalid");
  return { ready: row.ready, recoveryComplete: row.recoveryComplete, leaseOwned: row.leaseOwned, executionEnabled: row.executionEnabled,
    killSwitchClear: row.killSwitchClear, credentialsAvailable: row.credentialsAvailable, reasons: row.reasons as string[] };
}

function encodeCursor(createdAt: number, id: string): string {
  return Buffer.from(JSON.stringify({ createdAt, id }), "utf8").toString("base64url");
}

function decodeCursor(value: string | undefined): { createdAt: number; id: string } | undefined {
  if (!value || value.length > 256) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as { createdAt?: unknown; id?: unknown };
    if (!Number.isSafeInteger(parsed.createdAt) || typeof parsed.id !== "string" || !/^[0-9a-f-]{36}$/i.test(parsed.id)) return undefined;
    return { createdAt: parsed.createdAt as number, id: parsed.id };
  } catch { return undefined; }
}

export async function openApiDatabase(path: string): Promise<OrchestratorDatabase> {
  await mkdir(dirname(path), { recursive: true }); return new OrchestratorDatabase(path);
}
