import { createServer, type Server } from "node:http";
import type { Hono } from "hono";

export function resolveMerchantBind(env: NodeJS.ProcessEnv = process.env): { host: "127.0.0.1" | "0.0.0.0"; port: number } {
  const host = env.SETTLELAYER_MERCHANT_BIND_HOST ?? "127.0.0.1";
  if (host !== "127.0.0.1" && !(host === "0.0.0.0" && env.SETTLELAYER_MERCHANT_CONTAINER_BIND_AUTHORIZED === "1")) {
    throw new Error("merchant_bind_host_requires_explicit_container_authorization");
  }
  const port = Number(env.SETTLELAYER_MERCHANT_PORT ?? "8787");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("merchant_bind_port_invalid");
  return { host, port };
}

async function readRequestBody(request: AsyncIterable<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new RangeError("request_body_too_large");
    chunks.push(chunk);
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

/** Minimal Node HTTP adapter: no request/response headers, URL or body are logged. */
export function createMerchantHttpServer(app: Hono, maxBodyBytes: number): Server {
  return createServer(async (incoming, outgoing) => {
    try {
      const method = incoming.method ?? "GET";
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (Array.isArray(value)) headers.set(name, value.join(", "));
        else if (value !== undefined) headers.set(name, value);
      }
      if ((method === "GET" || method === "HEAD") && Number(incoming.headers["content-length"] ?? 0) > 0) {
        outgoing.writeHead(400, { "content-type": "application/json" });
        outgoing.end('{"error":"body_not_allowed"}');
        incoming.resume();
        return;
      }
      const body = method === "GET" || method === "HEAD" ? undefined : await readRequestBody(incoming, maxBodyBytes);
      const request = new Request(`http://127.0.0.1${incoming.url ?? "/"}`, {
        method, headers, body: body?.length ? new Blob([Buffer.from(body)]) : undefined,
      });
      const response = await app.fetch(request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      outgoing.writeHead(error instanceof RangeError ? 413 : 500, { "content-type": "application/json" });
      outgoing.end(JSON.stringify({ error: error instanceof RangeError ? "request_body_too_large" : "internal_error" }));
    }
  });
}
