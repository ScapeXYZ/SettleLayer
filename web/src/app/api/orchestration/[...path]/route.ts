import { NextRequest } from "next/server";
import { ChallengeRequestSchema, CreateJobRequestSchema, ListJobsQuerySchema, VerifyRequestSchema } from "@/lib/orchestration-contract";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16_384;
const noStore = { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" };
const EXPECTED = { chainId: 44005, tokenDecimals: 6, tokenAddress: "0x456569838f1d43009a91eba4263147afd7233483", vaultAddress: "0xe04fc3639b0c0f4f30ea87237d82d9389bc6be13", runtimeHash: "0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214" };

function configuredBase() {
  const raw = process.env.SETTLELAYER_ORCHESTRATION_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.search || url.hash) return null;
    const localDevelopment = process.env.NODE_ENV === "development" &&
      process.env.SETTLELAYER_ORCHESTRATION_LOCAL_DEV === "true" &&
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
    if (!localDevelopment && (process.env.SETTLELAYER_ORCHESTRATION_APPROVED !== "true" || url.protocol !== "https:" || ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname))) return null;
    return url.toString().replace(/\/$/, "");
  } catch { return null; }
}

function allowed(path: string[], method: string) {
  const key = path.join("/");
  if (key === "auth/challenge" || key === "auth/verify" || key === "auth/logout") return method === "POST";
  if (key === "config") return method === "GET";
  if (key === "jobs") return method === "GET" || method === "POST";
  if (/^jobs\/[0-9a-f-]{36}$/i.test(key)) return method === "GET";
  return false;
}

async function handle(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  if (!allowed(path, request.method)) return Response.json({ error: "NOT_FOUND", message: "Unsupported orchestration operation." }, { status: 404, headers: noStore });
  const base = configuredBase();
  if (!base) return Response.json({ error: { code: "SERVICE_UNAVAILABLE", message: "Managed execution is not configured." } }, { status: 503, headers: noStore });
  if (request.method === "POST") {
    if (request.headers.get("origin") !== request.nextUrl.origin) return Response.json({ error: "INVALID_ORIGIN", message: "This request origin could not be verified." }, { status: 403, headers: noStore });
    const length = Number(request.headers.get("content-length") ?? 0);
    if (length > MAX_BODY_BYTES) return Response.json({ error: "REQUEST_TOO_LARGE", message: "The request is too large." }, { status: 413, headers: noStore });
  }

  let search = "";
  if (request.method === "GET" && path.join("/") === "jobs") {
    const parsedQuery = ListJobsQuerySchema.safeParse(Object.fromEntries(request.nextUrl.searchParams.entries()));
    if (!parsedQuery.success) return Response.json({ error: { code: "INVALID_REQUEST", message: "Invalid task history query." } }, { status: 400, headers: noStore });
    const query = new URLSearchParams({ limit: String(parsedQuery.data.limit) });
    if (parsedQuery.data.cursor) query.set("cursor", parsedQuery.data.cursor);
    search = `?${query}`;
  }
  const target = `${base}/${path.map(encodeURIComponent).join("/")}${search}`;
  const headers = new Headers({ Accept: "application/json" });
  const origin = request.headers.get("origin");
  if (origin) headers.set("Origin", origin);
  if (request.method === "POST") {
    const csrf = request.headers.get("x-csrf-token");
    if (!csrf || csrf.length > 128) return Response.json({ error: { code: "CSRF_REQUIRED", message: "A valid request token is required." } }, { status: 400, headers: noStore });
    headers.set("X-CSRF-Token", csrf);
  }
  const sessionCookie = request.cookies.get("__Host-settlelayer-session")?.value;
  if (sessionCookie) headers.set("Cookie", `__Host-settlelayer-session=${sessionCookie}`);
  const idempotencyKey = request.headers.get("idempotency-key");
  if (idempotencyKey && /^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) headers.set("Idempotency-Key", idempotencyKey);
  let body: string | undefined;
  if (request.method === "POST") {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return Response.json({ error: "REQUEST_TOO_LARGE", message: "The request is too large." }, { status: 413, headers: noStore });
    let parsedBody: unknown;
    try { parsedBody = raw ? JSON.parse(raw) : {}; } catch { return Response.json({ error: { code: "INVALID_REQUEST", message: "Expected a JSON request body." } }, { status: 400, headers: noStore }); }
    const routeKey = path.join("/");
    if (routeKey === "auth/challenge" && !ChallengeRequestSchema.safeParse(parsedBody).success) return Response.json({ error: { code: "INVALID_REQUEST", message: "Invalid wallet challenge request." } }, { status: 400, headers: noStore });
    if (routeKey === "auth/verify" && !VerifyRequestSchema.safeParse(parsedBody).success) return Response.json({ error: { code: "INVALID_REQUEST", message: "Invalid wallet verification request." } }, { status: 400, headers: noStore });
    if (routeKey === "jobs") {
      const parsedJob = CreateJobRequestSchema.safeParse(parsedBody);
      const key = request.headers.get("idempotency-key");
      if (!parsedJob.success || !key || key !== parsedJob.data.idempotencyKey) return Response.json({ error: { code: "INVALID_REQUEST", message: "Task body and idempotency header must match the shared contract." } }, { status: 400, headers: noStore });
      headers.set("Idempotency-Key", key);
    }
    body = raw;
    headers.set("Content-Type", "application/json");
  }
  try {
    const upstream = await fetch(target, { method: request.method, headers, body, cache: "no-store", signal: AbortSignal.timeout(30_000), redirect: "error" });
    const responseHeaders = new Headers(noStore);
    const contentType = upstream.headers.get("content-type");
    if (contentType?.includes("application/json")) responseHeaders.set("Content-Type", contentType);
    const setCookies = upstream.headers.getSetCookie?.() ?? (upstream.headers.get("set-cookie") ? [upstream.headers.get("set-cookie")!] : []);
    for (const cookieValue of setCookies) responseHeaders.append("Set-Cookie", cookieValue);
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch {
    return Response.json({ error: "ORCHESTRATION_UNAVAILABLE", message: "The managed execution service could not be reached." }, { status: 502, headers: noStore });
  }
}

export const GET = handle;
export const POST = handle;
