import assert from "node:assert/strict";
import { test } from "node:test";
import { ANVIL_UPSTREAM_RETRIES, ANVIL_UPSTREAM_TIMEOUT_MS, buildAnvilArgs, resolveAnvilExecutable, sanitizeAnvilDiagnostic } from "../src/fork-anvil.js";

test("Anvil spawn args match the verified fork command and omit unsupported flags", () => {
  const args = buildAnvilArgs({ port: "18546", mnemonic: "disposable mnemonic" });
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(value("--host"), "127.0.0.1");
  assert.equal(value("--port"), "18546");
  assert.equal(value("--chain-id"), "44005");
  assert.equal(value("--fork-url"), "https://rpc-test.qday.info");
  assert.equal(value("--fork-block-number"), "5224939");
  assert.equal(value("--hardfork"), "shanghai");
  assert.equal(value("--timeout"), String(ANVIL_UPSTREAM_TIMEOUT_MS));
  assert.equal(value("--retries"), String(ANVIL_UPSTREAM_RETRIES));
  assert.equal(args.includes("--no-fork-node-info"), false);
  assert.equal(value("--mnemonic"), "disposable mnemonic");
});

test("Windows executable lookup resolves anvil.exe before spawning", () => {
  const calls: string[][] = [];
  const executable = resolveAnvilExecutable("win32", (command, args) => {
    calls.push([command, ...args]);
    return "C:\\Users\\tester\\.foundry\\bin\\anvil.exe\r\n";
  });
  assert.equal(executable, "C:\\Users\\tester\\.foundry\\bin\\anvil.exe");
  assert.deepEqual(calls, [["where.exe", "anvil.exe"]]);
});

test("Anvil diagnostics redact mnemonic, keys and upstream URL while retaining useful text", () => {
  const mnemonic = "disposable secret phrase";
  const privateKey = `0x${"a".repeat(64)}`;
  const barePrivateKey = "b".repeat(64);
  const raw = `fork failed\nMnemonic=${mnemonic}\nhttps://rpc-test.qday.info\nPRIVATE_KEY=${privateKey}\n${barePrivateKey}\nOPENAI_API_KEY=sk-test-credential\nAuthorization: Bearer bearer-test-token\nrefresh_token=refresh-test-token\nupstream timeout`;
  const safe = sanitizeAnvilDiagnostic(raw, mnemonic);
  assert.match(safe, /fork failed/);
  assert.match(safe, /upstream timeout/);
  assert.doesNotMatch(safe, /disposable secret phrase|rpc-test\.qday\.info|0x[a-f\d]{64}|\b[a-f\d]{64}\b|sk-test-credential|bearer-test-token|refresh-test-token/i);
});
