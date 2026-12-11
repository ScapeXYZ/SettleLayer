import { createServer } from "node:http";
import { loadApiConfig } from "./config.js";
import { createApiApp, openApiDatabase } from "./app.js";

async function main(): Promise<void> {
  const config = loadApiConfig(); const db = await openApiDatabase(config.databasePath);
  const { app } = createApiApp(config, db);
  createServer(async (incoming, outgoing) => {
    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(incoming.headers)) {
        if (value !== undefined && key.toLowerCase() !== "x-forwarded-for" && key.toLowerCase() !== "x-orchestrator-client-ip") {
          headers.set(key, Array.isArray(value) ? value.join(", ") : value);
        }
      }
      headers.set("x-orchestrator-client-ip", incoming.socket.remoteAddress ?? "unknown");
      const method = incoming.method ?? "GET";
      if ((method === "GET" || method === "HEAD") && Number(incoming.headers["content-length"] ?? 0) > 0) { outgoing.writeHead(400).end(); incoming.resume(); return; }
      const chunks: Uint8Array[] = []; let size = 0;
      if (method !== "GET" && method !== "HEAD") for await (const chunk of incoming) {
        const part = new Uint8Array(chunk); size += part.byteLength;
        if (size > 16 * 1024) { outgoing.writeHead(413).end(); incoming.resume(); return; }
        chunks.push(part);
      }
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      const body = size ? new Blob([bytes.buffer as ArrayBuffer]) : undefined;
      const request = new Request(`http://127.0.0.1${incoming.url ?? "/"}`, { method, headers, body });
      const response = await app.fetch(request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers.entries())).end(Buffer.from(await response.arrayBuffer()));
    } catch { outgoing.writeHead(500).end(); }
  }).listen(config.port, config.host, () => process.stdout.write(`orchestrator_api_listening host=${config.host} port=${config.port}\n`));
}
void main().catch(() => { process.stderr.write("Orchestration API startup failed closed.\n"); process.exitCode = 1; });
