import { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16_384;
const noStore = { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" };
const EXPECTED = { chainId: 44005, tokenDecimals: 6, tokenAddress: "0x456569838f1d43009a91eba4263147afd7233483", vaultAddress: "0xe04fc3639b0c0f4f30ea87237d82d9389bc6be13", runtimeHash: "0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214" };

function configuredBase() {
  const raw = process.env.SETTLELAYER_ORCHESTRATION_URL?.trim();
  if (process.env.SETTLELAYER_ORCHESTRATION_APPROVED !== "true") return null;
  if (!raw) return null;
  const serviceToken = process.env.SETTLELAYER_ORCHESTRATION_SERVICE_TOKEN?.trim();
  if (!serviceToken || serviceToken.length < 32) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1") return null;
    return url.toString().replace(/\/$/, "");
  } catch { return null; }
}

function allowed(path: string[], method: string) {
  const key = path.join("/");
  if (key === "status") return method === "GET";
  if (key === "v1/auth/challenges" || key === "v1/auth/sessions") return method === "POST";
  if (key === "v1/auth/session" || key === "v1/mandates") return method === "GET";
  if (key === "v1/runs") return method === "POST";
  if (/^v1\/runs\/[A-Za-z0-9_-]{1,80}$/.test(key)) return method === "GET";
  if (/^v1\/runs\/[A-Za-z0-9_-]{1,80}\/(report|events)$/.test(key)) return method === "GET";
  if (/^v1\/runs\/[A-Za-z0-9_-]{1,80}\/cancel$/.test(key)) return method === "POST";
  return false;
}

async function handle(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  if (!allowed(path, request.method)) return Response.json({ error: "NOT_FOUND", message: "Unsupported orchestration operation." }, { status: 404, headers: noStore });
  if (path.join("/") === "status") {
    const base = configuredBase();
    if (!base) return Response.json({ configured: false, ready: false }, { headers: noStore });
    try {
      const response = await fetch(`${base}/healthz/ready`, { cache: "no-store", signal: AbortSignal.timeout(4_000), redirect: "error" });
      const health = await response.json();
      const ready = response.ok && health && health.ready === true && health.chainId === EXPECTED.chainId && health.tokenDecimals === EXPECTED.tokenDecimals && typeof health.tokenAddress === "string" && health.tokenAddress.toLowerCase() === EXPECTED.tokenAddress && typeof health.vaultAddress === "string" && health.vaultAddress.toLowerCase() === EXPECTED.vaultAddress && typeof health.vaultRuntimeHash === "string" && health.vaultRuntimeHash.toLowerCase() === EXPECTED.runtimeHash && health.workerAvailable === true && health.signingServiceAvailable === true;
      return Response.json({ configured: true, ready }, { headers: noStore });
    } catch { return Response.json({ configured: true, ready: false }, { headers: noStore }); }
  }

  const base = configuredBase();
  if (!base) return Response.json({ error: "ORCHESTRATION_UNAVAILABLE", message: "Managed execution is not configured." }, { status: 503, headers: noStore });
  if (request.method === "POST") {
    if (request.headers.get("origin") !== request.nextUrl.origin) return Response.json({ error: "INVALID_ORIGIN", message: "This request origin could not be verified." }, { status: 403, headers: noStore });
    const length = Number(request.headers.get("content-length") ?? 0);
    if (length > MAX_BODY_BYTES) return Response.json({ error: "REQUEST_TOO_LARGE", message: "The request is too large." }, { status: 413, headers: noStore });
  }

  const target = `${base}/${path.map(encodeURIComponent).join("/")}${request.nextUrl.search}`;
  const headers = new Headers({ Accept: "application/json" });
  headers.set("Authorization", `Bearer ${process.env.SETTLELAYER_ORCHESTRATION_SERVICE_TOKEN!.trim()}`);
  const origin = request.headers.get("origin");
  if (origin) headers.set("Origin", origin);
  const sessionCookie = request.cookies.get("__Host-settlelayer-session")?.value;
  if (sessionCookie) headers.set("Cookie", `__Host-settlelayer-session=${sessionCookie}`);
  const idempotencyKey = request.headers.get("idempotency-key");
  if (idempotencyKey && /^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) headers.set("Idempotency-Key", idempotencyKey);
  let body: string | undefined;
  if (request.method === "POST") {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return Response.json({ error: "REQUEST_TOO_LARGE", message: "The request is too large." }, { status: 413, headers: noStore });
    try { JSON.parse(raw); } catch { return Response.json({ error: "INVALID_JSON", message: "Expected a JSON request body." }, { status: 400, headers: noStore }); }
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
