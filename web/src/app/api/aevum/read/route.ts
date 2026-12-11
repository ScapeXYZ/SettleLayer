import { NextRequest } from "next/server";
import { RPC_URL, TOKEN_ADDRESS, VAULT_ADDRESS } from "@/lib/protocol";

export const dynamic = "force-dynamic";
const MAX_BODY = 32_768;
const noStore = { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" };
const allowed = new Set([
  "eth_chainId", "eth_blockNumber", "eth_getBalance", "eth_getCode", "eth_call",
  "eth_getBlockByNumber", "eth_getLogs", "eth_getTransactionByHash", "eth_getTransactionReceipt",
]);
const hash = /^0x[0-9a-fA-F]{64}$/;
const address = /^0x[0-9a-fA-F]{40}$/;

function validParams(method: string, params: unknown[]): boolean {
  if (method === "eth_getBalance") return typeof params[0] === "string" && address.test(params[0]);
  if (method === "eth_getCode") return typeof params[0] === "string" && [VAULT_ADDRESS, TOKEN_ADDRESS].some((item) => item.toLowerCase() === String(params[0]).toLowerCase());
  if (method === "eth_call") return typeof params[0] === "object" && params[0] !== null && "to" in params[0] && [VAULT_ADDRESS, TOKEN_ADDRESS].some((item) => item.toLowerCase() === String((params[0] as { to: unknown }).to).toLowerCase());
  if (method === "eth_getLogs") {
    const filter = params[0];
    if (!filter || typeof filter !== "object" || !("address" in filter) || !("fromBlock" in filter) || !("toBlock" in filter)) return false;
    const query = filter as { address: unknown; fromBlock: unknown; toBlock: unknown };
    if (typeof query.address !== "string") return false;
    const queryAddress = query.address;
    if (![VAULT_ADDRESS, TOKEN_ADDRESS].some((item) => item.toLowerCase() === queryAddress.toLowerCase())) return false;
    try {
      const from = BigInt(String(query.fromBlock));
      const to = BigInt(String(query.toBlock));
      return to >= from && to - from < 1000n;
    } catch { return false; }
  }
  if (method === "eth_getTransactionByHash" || method === "eth_getTransactionReceipt") return typeof params[0] === "string" && hash.test(params[0]);
  if (method === "eth_getBlockByNumber") return params[0] === "latest" || (typeof params[0] === "string" && /^0x[0-9a-f]+$/i.test(params[0]));
  return method === "eth_chainId" || method === "eth_blockNumber";
}

export async function POST(request: NextRequest) {
  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (contentLength > MAX_BODY) return Response.json({ error: "REQUEST_TOO_LARGE" }, { status: 413, headers: noStore });
  let body: unknown;
  try { body = await request.json(); } catch { return Response.json({ error: "INVALID_JSON" }, { status: 400, headers: noStore }); }
  if (!body || typeof body !== "object" || !("method" in body)) return Response.json({ error: "INVALID_REQUEST" }, { status: 400, headers: noStore });
  const rpc = body as { jsonrpc?: unknown; id?: unknown; method: unknown; params?: unknown };
  // JSON-RPC methods without arguments (including eth_blockNumber) commonly
  // omit params. Normalize those calls before validating and forwarding.
  if (rpc.params === undefined) rpc.params = [];
  if (!Array.isArray(rpc.params)) return Response.json({ error: "INVALID_REQUEST" }, { status: 400, headers: noStore });
  if (rpc.jsonrpc !== "2.0" || (typeof rpc.id !== "string" && typeof rpc.id !== "number" && rpc.id !== null) || typeof rpc.method !== "string" || !allowed.has(rpc.method) || !validParams(rpc.method, rpc.params)) return Response.json({ error: "UNSUPPORTED_READ" }, { status: 400, headers: noStore });
  try {
    const upstream = await fetch(RPC_URL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(rpc), cache: "no-store", redirect: "error", signal: AbortSignal.timeout(12_000) });
    const result = await upstream.json();
    return Response.json(result, { status: upstream.ok ? 200 : 502, headers: noStore });
  } catch {
    return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message: "Aevum read RPC is unavailable." } }, { status: 502, headers: noStore });
  }
}
