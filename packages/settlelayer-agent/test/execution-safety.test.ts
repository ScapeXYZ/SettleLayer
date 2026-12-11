import assert from "node:assert/strict";
import test from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { assertExecutionMode, assertLiveActorsNotAnvilAccounts, assertAnvilForkEndpoint, assertDisposableAnvilActors,
  assertSessionOpeningPreflight, simulateEstimateAndBroadcastSessionOpening } from "../src/execution-safety.js";
import { createProductionSessionPort, DEFAULT_LIMITS } from "../src/runner.js";
import { assertOfficialLiveRpcEndpoint, assertExpectedLiveDeployment, fetchNoRpcRedirects,
  EXPECTED_AEVUM_VAULT_ADDRESS, EXPECTED_TUSD8_ADDRESS, EXPECTED_AEVUM_VAULT_RUNTIME_HASH } from "@settlelayer/merchant/src/execution-safety.js";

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
  const live = { mode: "live", liveAuthorized: true, localForkAuthorized: false, rpcUrl: "https://rpc-test.qday.info", evidenceDir: "evidence/attempts" };
  assert.equal(assertExecutionMode(live), "live");
  assert.throws(() => assertExecutionMode({ ...live, liveAuthorized: false }), /explicit_authorization/);
  assert.throws(() => assertExecutionMode({ ...live, localForkAuthorized: true }), /explicit_authorization/);
  assert.throws(() => assertExecutionMode({ ...live, rpcUrl: "http://127.0.0.1:8545" }), /official_https_endpoint/);
  assert.throws(() => assertExecutionMode({ ...live, rpcUrl: "https://rpc-test.qday.info:443" }), /official_https_endpoint/);
  assert.throws(() => assertExecutionMode({ ...live, rpcUrl: "https://user:pass@rpc-test.qday.info" }), /official_https_endpoint/);
  assert.throws(() => assertExecutionMode({ ...live, rpcUrl: "https://rpc-test.qday.info/redirect" }), /official_https_endpoint/);
  assert.throws(() => assertExecutionMode({ ...live, rpcUrl: "http://localhost:8545" }), /official_https_endpoint/);
  assert.throws(() => assertExecutionMode({ ...live, evidenceDir: "rehearsals/rehearsal-1" }), /explicit_authorization/);
  assert.equal(assertExecutionMode({ mode: "anvil_fork", liveAuthorized: false, localForkAuthorized: true,
    rpcUrl: "http://127.0.0.1:18545", evidenceDir: "rehearsals/rehearsal-1/evidence" }), "anvil_fork");
  assert.throws(() => assertExecutionMode({ mode: "anvil_fork", liveAuthorized: true, localForkAuthorized: true,
    rpcUrl: "http://127.0.0.1:18545", evidenceDir: "rehearsals/rehearsal-1/evidence" }), /explicit_authorization/);
});

test("official live RPC endpoint accepts only the exact canonical HTTPS URL", () => {
  assert.doesNotThrow(() => assertOfficialLiveRpcEndpoint("https://rpc-test.qday.info"));
  for (const url of ["https://other.example", "http://rpc-test.qday.info", "https://rpc-test.qday.info:8443",
    "https://rpc-test.qday.info/", "https://user@rpc-test.qday.info", "https://127.0.0.1"]) {
    assert.throws(() => assertOfficialLiveRpcEndpoint(url), /official_https_endpoint/);
  }
});

test("live execution requires the pinned vault, tUSD8 address, and runtime hash", () => {
  const good = { vault: EXPECTED_AEVUM_VAULT_ADDRESS as `0x${string}`, token: EXPECTED_TUSD8_ADDRESS as `0x${string}`,
    runtimeHash: EXPECTED_AEVUM_VAULT_RUNTIME_HASH };
  assert.doesNotThrow(() => assertExpectedLiveDeployment(good));
  assert.throws(() => assertExpectedLiveDeployment({ ...good, token: actors[0] }), /token_address_mismatch/);
  assert.throws(() => assertExpectedLiveDeployment({ ...good, vault: actors[0] }), /vault_address_mismatch/);
  assert.throws(() => assertExpectedLiveDeployment({ ...good, runtimeHash: `0x${"0".repeat(64)}` }), /runtime_hash_configuration_mismatch/);
});

test("live RPC fetch rejects redirects and propagates TLS failures", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(init?.redirect, "error");
      return new Response("redirect", { status: 302, headers: { location: "https://attacker.example" } });
    }) as typeof fetch;
    await assert.rejects(fetchNoRpcRedirects("https://rpc-test.qday.info", { method: "POST" }), /rpc_redirect_rejected/);
    globalThis.fetch = (async () => { throw new TypeError("certificate verification failed"); }) as typeof fetch;
    await assert.rejects(fetchNoRpcRedirects("https://rpc-test.qday.info"), /certificate verification failed/);
  } finally { globalThis.fetch = original; }
});

test("live mode rejects disposable Anvil accounts", () => {
  assert.throws(() => assertLiveActorsNotAnvilAccounts([actors[0]], [actors[0]]), /disposable_anvil_account/);
  assert.doesNotThrow(() => assertLiveActorsNotAnvilAccounts([actors[0]], [actors[1]]));
});

test("session opening checks mandate existence, identities, status, capacity, collateral, and deadlines", () => {
  const good = { mandate: { owner: actors[0], agent: actors[1], merchant: actors[2], limit: 50_000n, perSessionCap: 25_000n,
    used: 10_000n, expiresAt: 20_000n, revoked: false }, owner: actors[0], agent: actors[1], merchant: actors[2],
    reservation: 20_000n, ownerFreeCollateral: 20_000n, now: 1_000n, serviceEnd: 2_000n, claimDeadline: 2_900n };
  assert.doesNotThrow(() => assertSessionOpeningPreflight(good));
  const cases = [
    [{ mandate: { ...good.mandate, owner: "0x0000000000000000000000000000000000000000" as const } }, /mandate_not_found/],
    [{ owner: actors[1] }, /participant_identity_mismatch/], [{ mandate: { ...good.mandate, agent: actors[0] } }, /participant_identity_mismatch/],
    [{ mandate: { ...good.mandate, merchant: actors[1] } }, /participant_identity_mismatch/],
    [{ mandate: { ...good.mandate, revoked: true } }, /mandate_revoked/], [{ mandate: { ...good.mandate, expiresAt: 1000n } }, /mandate_expired/],
    [{ mandate: { ...good.mandate, limit: 29_999n, used: 10_000n } }, /remaining_capacity_insufficient/],
    [{ mandate: { ...good.mandate, perSessionCap: 19_999n } }, /per_session_capacity_insufficient/],
    [{ ownerFreeCollateral: 19_999n }, /collateral_insufficient/], [{ serviceEnd: 1000n }, /deadline_invalid/],
    [{ claimDeadline: 2_000n }, /deadline_invalid/],
  ] as const;
  for (const [change, error] of cases) assert.throws(() => assertSessionOpeningPreflight({ ...good, ...change } as typeof good), error);
});

test("failed exact transaction simulation prevents gas estimation and broadcast", async () => {
  let estimated = false; let broadcast = false;
  await assert.rejects(simulateEstimateAndBroadcastSessionOpening({ simulate: async () => { throw new Error("simulation_reverted"); },
    estimate: async () => { estimated = true; return 100_000n; }, gasBalance: 10n ** 18n, gasPrice: 1n,
    broadcast: async () => { broadcast = true; } }), /simulation_reverted/);
  assert.equal(estimated, false);
  assert.equal(broadcast, false);
});

test("production session opener rejects a public RPC before it can broadcast", async () => {
  const port = await createProductionSessionPort({ clientUrl: "http://127.0.0.1:8787", vault: actors[0],
    rpcUrl: "https://rpc-test.qday.info", forkRehearsal: true });
  await assert.rejects(port.openAndRegister({ mandateId: `0x${"a".repeat(64)}`, owner: actors[0], merchant: actors[2],
    merchantUrl: "http://127.0.0.1:8787", agent: privateKeyToAccount(generatePrivateKey()), limits: DEFAULT_LIMITS,
    emit: async () => undefined, onBroadcast: async () => { throw new Error("unexpected_broadcast"); }, onOpened: async () => undefined }), /exact_127_0_0_1/);
});
