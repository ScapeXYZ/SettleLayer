import { createServer } from "node:http";
import { loadWorkerConfig, openWorkerDatabase, OrchestratorWorker } from "./worker.js";

async function start(): Promise<void> {
  const config = loadWorkerConfig();
  const db = await openWorkerDatabase(config.databasePath);
  const worker = new OrchestratorWorker(config, db);
  await worker.start();
  const server = createServer((request, response) => {
    response.setHeader("cache-control", "no-store");
    response.setHeader("content-type", "application/json; charset=utf-8");
    if (request.method === "GET" && request.url === "/healthz/live") {
      response.writeHead(200).end('{"status":"ok"}');
      return;
    }
    if (request.method === "GET" && request.url === "/healthz/ready") {
      void worker.readiness().then(result => response.writeHead(result.ready ? 200 : 503).end(JSON.stringify(result)))
        .catch(() => response.writeHead(503).end('{"ready":false,"recoveryComplete":false,"leaseOwned":false,"executionEnabled":false,"killSwitchClear":false,"credentialsAvailable":false,"reasons":["readiness_check_failed"]}'));
      return;
    }
    if (request.method === "POST" && request.url === "/operator/activate-execution") {
      if (request.socket.remoteAddress !== "127.0.0.1" && request.socket.remoteAddress !== "::1" && request.socket.remoteAddress !== "::ffff:127.0.0.1") {
        response.writeHead(403).end('{"error":"local_operator_access_required"}');
        return;
      }
      let body = "";
      request.on("data", chunk => { body += String(chunk); if (body.length > 4096) { response.writeHead(413).end('{"error":"request_too_large"}'); request.destroy(); } });
      request.on("end", () => {
        try {
          const parsed = JSON.parse(body) as { authorization?: unknown };
          if (typeof parsed.authorization !== "string") throw new Error("execution_activation_authorization_invalid");
          void worker.activateExecution(parsed.authorization).then(() => response.writeHead(204).end()).catch(() => response.writeHead(403).end('{"error":"activation_rejected"}'));
        } catch { response.writeHead(400).end('{"error":"invalid_request"}'); }
      });
      return;
    }
    response.writeHead(404).end('{"error":"not_found"}');
  });
  server.listen(config.port, config.host, () => process.stdout.write(`orchestrator_worker_listening host=${config.host} port=${config.port}\n`));
  let stopping = false;

  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;

    try {
      const serverClosed = new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });

      await Promise.all([worker.stop(), serverClosed]);

      db.close();
      process.exitCode = 0;
    } catch {
      process.stderr.write("Worker shutdown failed closed.\n");
      process.exitCode = 1;
    }
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

void start().catch(() => {
  process.stderr.write("Orchestration worker startup failed closed.\n");
  process.exitCode = 1;
});
