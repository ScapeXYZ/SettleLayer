import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { generateMnemonic, english, mnemonicToAccount } from "viem/accounts";
import { assertDisposableAnvilActors } from "@settlelayer/merchant/src/chain.js";
import { startDisposableAnvilFork, stopDisposableAnvilFork } from "../src/fork-anvil.js";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("disposable Anvil fork starts with pinned identity and shuts down cleanly without model access", async () => {
  const port = await freePort();
  assert.notEqual(port, 18545, "never attach to the operator's manually started Anvil instance");
  const mnemonic = generateMnemonic(english);
  const fork = await startDisposableAnvilFork({ rpcUrl: `http://127.0.0.1:${port}`, mnemonic });
  let exitInfo: Awaited<ReturnType<typeof stopDisposableAnvilFork>> | undefined;
  try {
    assert.equal(fork.identity.chainId, 44005);
    assert.equal(fork.identity.forkUrl, "https://rpc-test.qday.info");
    assert.equal(fork.identity.forkBlockNumber, 5_224_939n);
    assertDisposableAnvilActors(fork.identity, [0, 1, 2].map((index) => mnemonicToAccount(mnemonic, { addressIndex: index }).address));
    assert.equal(fork.diagnostic().includes(mnemonic), false);
  } finally {
    exitInfo = await stopDisposableAnvilFork(fork);
    assert.ok(exitInfo.code !== null || exitInfo.signal !== null, "child-process exit information must be retained");
  }
  await assert.rejects(fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(1_000) }));
  process.stdout.write(`ANVIL_STARTUP_SHUTDOWN_PASS port=${port} exitCode=${exitInfo.code} signal=${exitInfo.signal}\n`);
});
