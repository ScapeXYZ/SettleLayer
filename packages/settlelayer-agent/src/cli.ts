import { getAddress } from "viem";
import { createPublicClient, http } from "viem";
import { dirname, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { accountFromAgentPrivateKey, assertCredentialIsolation, createProductionSessionPort, finalizeAgentAttempt, reconcilePendingPayment, recoverAttemptCloseAuthorization, recoverRunningAgentAttempts, runAgentAttempt } from "./runner.js";
import { createResponsesModel, MODEL_ID } from "./model.js";
import { aevumTestnet, assertAnvilForkEndpoint, assertDisposableAnvilActors, verifyDeployment } from "@settlelayer/merchant/src/chain.js";
import { assertExecutionMode, assertLiveActorsNotAnvilAccounts } from "./execution-safety.js";

const LIVE_CONFIRM = "I_REVIEWED_PREFLIGHT_AND_AUTHORIZE_LIVE_EXECUTION";

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`missing_configuration_${name}`);
  return value.trim();
}

async function runAttempt(): Promise<void> {
  assertCredentialIsolation(process.env);
  const executionMode = process.env.SETTLELAYER_EXECUTION_MODE;
  const rpcUrl = required("SETTLELAYER_RPC_URL");
  const merchantUrl = required("SETTLELAYER_MERCHANT_URL");
  const vault = getAddress(required("SETTLELAYER_VAULT_ADDRESS"));
  const token = getAddress(required("SETTLELAYER_TOKEN_ADDRESS"));
  const expectedVaultRuntimeHash = required("SETTLELAYER_EXPECTED_VAULT_RUNTIME_HASH") as `0x${string}`;
  const owner = getAddress(required("SETTLELAYER_OWNER_ADDRESS"));
  const mandateId = required("SETTLELAYER_MANDATE_ID") as `0x${string}`;
  const targetAddress = getAddress(required("SETTLELAYER_TARGET_ADDRESS"));
  const runId = required("SETTLELAYER_RUN_ID");
  const goal = process.env.SETTLELAYER_RUN_GOAL?.trim() || `Prepare a due-diligence report on ${targetAddress}`;
  const liveAuthorized = executionMode === "live" && process.argv.includes("--authorize-live-attempt-2") &&
    process.env.SETTLELAYER_LIVE_EXECUTION === LIVE_CONFIRM && process.env.SETTLELAYER_OPENAI_KEY_ROTATED === "YES";
  const localForkAuthorized = process.env.SETTLELAYER_ALLOW_LOCAL_FORK === "1";
  const evidenceDir = resolve(process.env.SETTLELAYER_EVIDENCE_DIR || "evidence");
  const mode = assertExecutionMode({ mode: executionMode, liveAuthorized, localForkAuthorized, rpcUrl, evidenceDir });
  const localFork = mode === "anvil_fork";
  const agentKey = required("SETTLELAYER_AGENT_PRIVATE_KEY");
  const openaiKey = required("OPENAI_API_KEY");
  const agent = accountFromAgentPrivateKey(agentKey);
  const chain = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(rpcUrl, { timeout: 10_000, retryCount: 0 }) });
  const chainId = await chain.getChainId();
  if (chainId !== 44005) throw new Error(`execution_chain_id_mismatch expected=44005 actual=${chainId}`);
  const merchantResponse = await fetch(`${merchantUrl.replace(/\/$/, "")}/v1/pricing`);
  const pricing = await merchantResponse.json() as { merchant?: unknown; settlement?: { broadcastEnabled?: unknown; rehearsalMode?: unknown } };
  if (!merchantResponse.ok || typeof pricing.merchant !== "string") throw new Error("execution_merchant_identity_unavailable");
  const merchant = getAddress(pricing.merchant);
  await verifyDeployment(chain, { chainId: 44005, rpcUrl, vaultAddress: vault, tokenAddress: token, tokenDecimals: 6,
    signerKeyPath: "unused", databasePath: "unused", rpcTimeoutMs: 10_000, requestBodyLimitBytes: 32768, firstAevumBlock: 0n,
    checkpointAmount: 10_000n, broadcastEnabled: false, expectedRuntimeCodeHash: expectedVaultRuntimeHash });
  let forkRehearsal = false;
  if (localFork) {
    const identity = await assertAnvilForkEndpoint(rpcUrl);
    assertDisposableAnvilActors(identity, [owner, agent.address, merchant]);
    if (pricing.settlement?.rehearsalMode !== true) throw new Error("fork_rehearsal_merchant_configuration_not_isolated");
    forkRehearsal = true;
  } else {
    if (pricing.settlement?.rehearsalMode === true) throw new Error("live_execution_rejects_rehearsal_merchant_configuration");
    const response = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_accounts", params: [] }) });
    const payload = await response.json() as { result?: unknown; error?: unknown };
    if (!response.ok || payload.error || !Array.isArray(payload.result)) throw new Error("live_execution_cannot_establish_non_anvil_endpoint");
    assertLiveActorsNotAnvilAccounts(payload.result as `0x${string}`[], [owner, agent.address, merchant]);
  }
  const gitCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const cleanTree = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim().length === 0;
  process.stdout.write(`PRE_BROADCAST chainId=44005 vault=${vault} owner=${owner} agent=${agent.address} merchant=${merchant}\n`);
  const sessionPort = await createProductionSessionPort({ clientUrl: merchantUrl, vault, rpcUrl, forkRehearsal });
  const result = await runAgentAttempt({ rootDir: evidenceDir, runId, owner, mandateId,
    targetAddress, goal, merchantUrl, vault, token, rpcUrl, expectedVaultRuntimeHash, agent,
    model: createResponsesModel(openaiKey, MODEL_ID), sessionPort, liveAuthorized, allowLocalFork: localFork,
    sourceCommitHash: gitCommit, sourceTreeClean: cleanTree });
  process.stdout.write(`Attempt saved: ${result.artifactPath}\nLifecycle: ${result.lifecycleStatus}\n`);
}

async function finalize(): Promise<void> {
  assertCredentialIsolation(process.env);
  const artifactPath = resolve(process.argv[3] ?? "");
  if (!process.argv[3]) throw new Error("missing_attempt_artifact_path");
  const result = await finalizeAgentAttempt({ artifactPath, attemptIndexPath: resolve(dirname(dirname(dirname(artifactPath))), "attempts-index.json"),
    merchantUrl: required("SETTLELAYER_MERCHANT_URL"), rpcUrl: required("SETTLELAYER_RPC_URL"), vault: getAddress(required("SETTLELAYER_VAULT_ADDRESS")),
    token: getAddress(required("SETTLELAYER_TOKEN_ADDRESS")), expectedVaultRuntimeHash: required("SETTLELAYER_EXPECTED_VAULT_RUNTIME_HASH") as `0x${string}` });
  process.stdout.write(`Finalization: ${result}\n`);
}

async function reconcile(): Promise<void> {
  assertCredentialIsolation(process.env);
  const artifactPath = resolve(process.argv[3] ?? "");
  if (!process.argv[3]) throw new Error("missing_attempt_artifact_path");
  const outcome = await reconcilePendingPayment({ artifactPath, merchantUrl: required("SETTLELAYER_MERCHANT_URL") });
  process.stdout.write(`Payment reconciliation: ${outcome}\n`);
}

async function recover(): Promise<void> {
  assertCredentialIsolation(process.env);
  const count = await recoverRunningAgentAttempts(process.env.SETTLELAYER_EVIDENCE_DIR || "evidence");
  process.stdout.write(`Recovered interrupted attempts: ${count}\n`);
}
async function recoverClose(): Promise<void> {
  assertCredentialIsolation(process.env);
  const artifactPath = resolve(process.argv[3] ?? "");
  if (!process.argv[3]) throw new Error("missing_attempt_artifact_path");
  const state = await recoverAttemptCloseAuthorization({ artifactPath, merchantUrl: required("SETTLELAYER_MERCHANT_URL"),
    rpcUrl: required("SETTLELAYER_RPC_URL"), vault: getAddress(required("SETTLELAYER_VAULT_ADDRESS")),
    token: getAddress(required("SETTLELAYER_TOKEN_ADDRESS")), expectedVaultRuntimeHash: required("SETTLELAYER_EXPECTED_VAULT_RUNTIME_HASH") as `0x${string}`,
    agent: accountFromAgentPrivateKey(required("SETTLELAYER_AGENT_PRIVATE_KEY")) });
  process.stdout.write(`Financial recovery state: ${state}\n`);
}

const command = process.argv[2];
void (command === "run" ? runAttempt() : command === "finalize" ? finalize() : command === "reconcile" ? reconcile() : command === "recover" ? recover() : command === "recover-close" ? recoverClose() : Promise.reject(new Error("usage: run | recover | recover-close <artifact-path> | finalize | reconcile <artifact-path>"))).catch(() => {
  process.stderr.write("Agent runner stopped safely. Inspect the attempt artifact and pending-payment journal; no credentials or provider response was logged.\n");
  process.exitCode = 1;
});
