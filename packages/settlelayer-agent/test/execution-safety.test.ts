import assert from "node:assert/strict";
import test from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { assertExecutionMode, assertLiveActorsNotAnvilAccounts, assertAnvilForkEndpoint, assertDisposableAnvilActors } from "../src/execution-safety.js";
import { createProductionSessionPort, DEFAULT_LIMITS } from "../src/runner.js";

const actors = ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222",
  "0x3333333333333333333333333333333333333333"] as const;
const response = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });

test("fork rehearsal rejects public RPC URLs before making any RPC request", async () => {
  let called = false;
  await assert.rejects(assertAnvilForkEndpoint("https://rpc-test.qday.info", async () => { called = true; return response("0xab69"); }), /exact_127_0_0_1/);
  assert.equal(called, false);
});

test("fork rehearsal rejects incorrect chain IDs and chain-ID-only endpoints", async () => {
  const wrongChain = async (_input: RequestInfo | URL, init?: RequestInit) => {
    const call = JSON.parse(String(init?.body)) as { method: string };
    return response(call.method === "eth_chainId" ? "0x1" : []);
  };
  await assert.rejects(assertAnvilForkEndpoint("http://127.0.0.1:18545", wrongChain), /chain_id_mismatch/);
  let index = 0;
  const plainAnvil = async (_input: RequestInfo | URL, init?: RequestInit) => {
    const call = JSON.parse(String(init?.body)) as { method: string };
    if (call.method === "eth_chainId") return response("0xabe5");
    if (call.method === "eth_accounts") return response([...actors]);
    index++;
    return response({ environment: { chainId: 44005 }, forkConfig: { forkUrl: null, forkBlockNumber: null } });
  };
  await assert.rejects(assertAnvilForkEndpoint("http://127.0.0.1:18545", plainAnvil), /not_anvil_forked/);
  assert.equal(index, 1);
});

test("fork actor identities must be distinct accounts controlled by the Anvil node", async () => {
  const fetchFork = async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { method } = JSON.parse(String(init?.body)) as { method: string };
    if (method === "eth_chainId") return response("0xabe5");
    if (method === "eth_accounts") return response([...actors]);
    return response({ environment: { chainId: 44005 }, forkConfig: { forkUrl: "https://rpc-test.qday.info", forkBlockNumber: 5_224_939 } });
  };
  const identity = await assertAnvilForkEndpoint("http://127.0.0.1:18545", fetchFork);
  assert.doesNotThrow(() => assertDisposableAnvilActors(identity, actors));
  assert.throws(() => assertDisposableAnvilActors(identity, [actors[0], actors[0]]), /distinct_anvil/);
  assert.throws(() => assertDisposableAnvilActors(identity, [actors[0], "0x4444444444444444444444444444444444444444"]), /distinct_anvil/);
});

test("fork rehearsal requires the exact Aevum upstream URL and pinned fork block", async () => {
  const endpoint = (forkUrl: string, forkBlockNumber: number) => async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { method } = JSON.parse(String(init?.body)) as { method: string };
    if (method === "eth_chainId") return response("0xabe5");
    if (method === "eth_accounts") return response([...actors]);
    return response({ environment: { chainId: 44005 }, forkConfig: { forkUrl, forkBlockNumber } });
  };
  await assert.rejects(assertAnvilForkEndpoint("http://127.0.0.1:18545", endpoint("https://other-rpc.example", 5_224_939)),
    /anvil_fork_upstream_mismatch_expected_aevum_rpc/);
  await assert.rejects(assertAnvilForkEndpoint("http://127.0.0.1:18545", endpoint("https://rpc-test.qday.info", 5_224_940)),
    /anvil_fork_block_mismatch_expected_5224939/);
  const identity = await assertAnvilForkEndpoint("http://127.0.0.1:18545", endpoint("https://rpc-test.qday.info", 5_224_939));
  assert.equal(identity.forkUrl, "https://rpc-test.qday.info");
  assert.equal(identity.forkBlockNumber, 5_224_939n);
});

test("live mode requires explicit Attempt 2 authorization and rejects fork settings", () => {
  const live = { mode: "live", liveAuthorized: true, localForkAuthorized: false, rpcUrl: "https://rpc.example", evidenceDir: "evidence/attempts" };
  assert.equal(assertExecutionMode(live), "live");
  assert.throws(() => assertExecutionMode({ ...live, liveAuthorized: false }), /explicit_authorization/);
  assert.throws(() => assertExecutionMode({ ...live, localForkAuthorized: true }), /explicit_authorization/);
  assert.throws(() => assertExecutionMode({ ...live, rpcUrl: "http://127.0.0.1:8545" }), /explicit_authorization/);
  assert.throws(() => assertExecutionMode({ ...live, rpcUrl: "https://127.0.0.1:8545" }), /explicit_authorization/);
  assert.throws(() => assertExecutionMode({ ...live, rpcUrl: "http://localhost:8545" }), /explicit_authorization/);
  assert.throws(() => assertExecutionMode({ ...live, evidenceDir: "rehearsals/rehearsal-1" }), /explicit_authorization/);
  assert.equal(assertExecutionMode({ mode: "anvil_fork", liveAuthorized: false, localForkAuthorized: true,
    rpcUrl: "http://127.0.0.1:18545", evidenceDir: "rehearsals/rehearsal-1/evidence" }), "anvil_fork");
  assert.throws(() => assertExecutionMode({ mode: "anvil_fork", liveAuthorized: true, localForkAuthorized: true,
    rpcUrl: "http://127.0.0.1:18545", evidenceDir: "rehearsals/rehearsal-1/evidence" }), /explicit_authorization/);
});

test("live mode rejects disposable Anvil accounts", () => {
  assert.throws(() => assertLiveActorsNotAnvilAccounts([actors[0]], [actors[0]]), /disposable_anvil_account/);
  assert.doesNotThrow(() => assertLiveActorsNotAnvilAccounts([actors[0]], [actors[1]]));
});

test("production session opener rejects a public RPC before it can broadcast", async () => {
  const port = await createProductionSessionPort({ clientUrl: "http://127.0.0.1:8787", vault: actors[0],
    rpcUrl: "https://rpc-test.qday.info", forkRehearsal: true });
  await assert.rejects(port.openAndRegister({ mandateId: `0x${"a".repeat(64)}`, owner: actors[0], merchant: actors[2],
    merchantUrl: "http://127.0.0.1:8787", agent: privateKeyToAccount(generatePrivateKey()), limits: DEFAULT_LIMITS,
    emit: async () => undefined, onOpened: async () => undefined }), /exact_127_0_0_1/);
});
