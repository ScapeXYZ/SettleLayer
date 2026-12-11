import assert from "node:assert/strict";
import test from "node:test";
import { loadApiConfig } from "../src/config.js";

const valid = {
  ORCH_ALLOWED_ORIGINS: "http://localhost:3000",
  ORCH_ALLOWED_WALLETS: `0x${"1".repeat(40)}`,
  ORCH_MANAGED_AGENT_ADDRESS: `0x${"2".repeat(40)}`,
  ORCH_MERCHANT_ADDRESS: `0x${"3".repeat(40)}`,
};

test("API defaults to loopback, accepts durable queued submissions, and does not report execution readiness", () => {
  const config = loadApiConfig({ ...valid, ORCH_API_READINESS: "ready" });
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 8788);
  assert.equal(config.serviceAvailable, true);
  assert.equal(config.workerHealthUrl, "http://127.0.0.1:8790/healthz/ready");
  assert.equal(loadApiConfig({ ...valid, ORCH_WORKER_HOST: "orchestrator-worker", ORCH_WORKER_PORT: "8791" }).workerHealthUrl,
    "http://orchestrator-worker:8791/healthz/ready");
});

test("wildcard binding requires explicit container authorization", () => {
  assert.throws(() => loadApiConfig({ ...valid, ORCH_API_HOST: "0.0.0.0" }), /explicit_authorization/);
  assert.equal(loadApiConfig({ ...valid, ORCH_API_HOST: "0.0.0.0", ORCH_CONTAINER_BINDING_AUTHORIZED: "1" }).host, "0.0.0.0");
});

test("API refuses signing and model credentials", () => {
  assert.throws(() => loadApiConfig({ ...valid, OPENAI_API_KEY: "redacted" }), /credential_isolation/);
  assert.throws(() => loadApiConfig({ ...valid, SETTLELAYER_AGENT_PRIVATE_KEY: "redacted" }), /credential_isolation/);
});

test("production API accepts only its explicit environment allowlist", () => {
  assert.throws(() => loadApiConfig({ ...valid, NODE_ENV: "production", UNRELATED_SETTING: "present" }), /environment_allowlist/);
  assert.throws(() => loadApiConfig({ ...valid, NODE_ENV: "production", ORCH_API_READINESS: "ready" }), /environment_allowlist/);
});
