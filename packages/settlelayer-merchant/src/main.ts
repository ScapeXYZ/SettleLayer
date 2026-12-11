import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { createAevumClient, verifyDeployment } from "./chain.js";
import { createMerchantApp } from "./app.js";
import { loadMerchantConfig } from "./config.js";
import { MerchantLedger } from "./ledger.js";
import { createSettler } from "./settlement/settler.js";
import { createMerchantHttpServer } from "./http-server.js";

async function start(): Promise<void> {
  const config = await loadMerchantConfig();
  if (config.broadcastEnabled && !config.forkRehearsal && process.env.SETTLELAYER_LIVE_RUN_CONFIRM !== "I_REVIEWED_PREFLIGHT_AND_AUTHORIZE_LIVE_EXECUTION") {
    throw new Error("live_execution_requires_explicit_preflight_confirmation");
  }
  await mkdir(dirname(config.databasePath), { recursive: true });
  const ledger = new MerchantLedger(config.databasePath);
  const client = createAevumClient(config);
  await verifyDeployment(client, config);
  const settler = await createSettler(config, client, ledger);
  const app = createMerchantApp({ config, client, ledger, settler });
  try { await settler.reconcile(); }
  catch { ledger.recordOperationalFailure("startup_reconciliation", null, "reconciliation_failed"); }

  const server = createMerchantHttpServer(app, config.requestBodyLimitBytes);
  const bindHost = process.env.SETTLELAYER_MERCHANT_BIND_HOST?.trim() || "127.0.0.1";
  if (bindHost !== "127.0.0.1" && bindHost !== "0.0.0.0") throw new Error("merchant_bind_host_invalid");
  server.listen(8787, bindHost);
  const reconciliation = setInterval(() => {
    void settler.reconcile().catch(() => ledger.recordOperationalFailure("background_reconciliation", null, "reconciliation_failed"));
  }, 30_000);
  reconciliation.unref();
}

void start().catch(() => {
  process.stderr.write("SettleLayer merchant startup failed; details suppressed.\n");
  process.exitCode = 1;
});
