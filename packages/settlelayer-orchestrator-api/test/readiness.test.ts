import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { createApiApp } from "../src/app.js";
import { OrchestratorDatabase } from "../src/database.js";
import { loadApiConfig } from "../src/config.js";

test("API readiness follows worker health and fails closed for non-ready workers", async () => {
  let ready = true;
  let credentialsAvailable = true;
  const worker = createServer((_request, response) => {
    const body = { ready, recoveryComplete: true, leaseOwned: true, executionEnabled: ready, killSwitchClear: true, credentialsAvailable,
      reasons: !credentialsAvailable ? ["worker_credentials_unavailable_or_invalid"] : ready ? [] : ["execution_not_authorized_or_enabled"] };
    response.writeHead(ready ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  worker.listen(0, "127.0.0.1");
  await once(worker, "listening");
  const address = worker.address();
  assert.ok(address && typeof address !== "string");
  const config = loadApiConfig({ ORCH_ALLOWED_ORIGINS: "http://localhost:3000", ORCH_ALLOWED_WALLETS: `0x${"1".repeat(40)}`,
    ORCH_WORKER_PORT: String(address.port) });
  const db = new OrchestratorDatabase(":memory:");
  const { app } = createApiApp(config, db);
  try {
    const success = await app.request("/healthz/ready");
    assert.equal(success.status, 200);
    assert.equal((await success.json() as { ready: boolean }).ready, true);
    credentialsAvailable = false;
    const missingCredentials = await app.request("/healthz/ready");
    assert.equal(missingCredentials.status, 503);
    assert.deepEqual((await missingCredentials.json() as { reasons: string[] }).reasons, ["worker_credentials_unavailable_or_invalid"]);
    credentialsAvailable = true;
    ready = false;
    const unavailable = await app.request("/healthz/ready");
    assert.equal(unavailable.status, 503);
    const body = await unavailable.json() as { reasons: string[] };
    assert.deepEqual(body.reasons, ["execution_not_authorized_or_enabled"]);
  } finally {
    db.close();
    worker.close();
  }
});
