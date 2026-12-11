import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadMerchantConfig } from "../src/config.js";

test("merchant config permits HTTP only for explicit exact-loopback Anvil rehearsals", async () => {
  const folder = await mkdtemp(join(tmpdir(), "settlelayer-config-isolation-"));
  const path = join(folder, "config.json");
  const base = { chainId: 44005, rpcUrl: "http://127.0.0.1:18545", vaultAddress: "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13",
    tokenAddress: "0x456569838f1d43009A91ebA4263147Afd7233483", tokenDecimals: 6, signerKeyFile: "merchant.key", databasePath: "merchant.sqlite",
    firstAevumBlock: "5000000", expectedRuntimeCodeHash: "0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214" };
  try {
    await writeFile(path, JSON.stringify({ ...base, forkRehearsal: true }));
    assert.equal((await loadMerchantConfig(path)).forkRehearsal, true);
    await writeFile(path, JSON.stringify({ ...base, forkRehearsal: false }));
    await assert.rejects(loadMerchantConfig(path));
    await writeFile(path, JSON.stringify({ ...base, rpcUrl: "http://rpc.example", forkRehearsal: true }));
    await assert.rejects(loadMerchantConfig(path));
    await writeFile(path, JSON.stringify({ ...base, rpcUrl: "https://other-rpc.example", broadcastEnabled: true }));
    await assert.rejects(loadMerchantConfig(path));
    await writeFile(path, JSON.stringify({ ...base, rpcUrl: "https://rpc-test.qday.info", broadcastEnabled: true }));
    assert.equal((await loadMerchantConfig(path)).broadcastEnabled, true);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
