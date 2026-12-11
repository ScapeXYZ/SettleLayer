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
      response.writeHead(503).end('{"ready":false,"reasons":["mandatory_acceptance_not_complete","execution_disabled"]}');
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
