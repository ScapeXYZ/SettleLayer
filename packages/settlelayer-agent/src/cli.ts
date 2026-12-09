import { getAddress } from "viem";
import { dirname, resolve } from "node:path";
import { accountFromAgentPrivateKey, assertCredentialIsolation, createProductionSessionPort, finalizeAgentAttempt, reconcilePendingPayment, recoverRunningAgentAttempts, runAgentAttempt } from "./runner.js";
import { createResponsesModel, MODEL_ID } from "./model.js";

const LIVE_CONFIRM = "I_REVIEWED_PREFLIGHT_AND_AUTHORIZE_LIVE_EXECUTION";

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`missing_configuration_${name}`);
  return value.trim();
}

async function runAttempt(): Promise<void> {
  assertCredentialIsolation(process.env);
  const agentKey = required("SETTLELAYER_AGENT_PRIVATE_KEY");
  const openaiKey = required("OPENAI_API_KEY");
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
  const localFork = process.env.SETTLELAYER_ALLOW_LOCAL_FORK === "1" && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(rpcUrl);
  const liveAuthorized = process.env.SETTLELAYER_LIVE_EXECUTION === LIVE_CONFIRM && process.env.SETTLELAYER_OPENAI_KEY_ROTATED === "YES";
  if (!localFork && !liveAuthorized) throw new Error("live_execution_disabled_or_openai_key_rotation_unconfirmed");
  const agent = accountFromAgentPrivateKey(agentKey);
  const sessionPort = await createProductionSessionPort({ clientUrl: merchantUrl, vault, rpcUrl });
  const result = await runAgentAttempt({ rootDir: process.env.SETTLELAYER_EVIDENCE_DIR || "evidence", runId, owner, mandateId,
    targetAddress, goal, merchantUrl, vault, token, rpcUrl, expectedVaultRuntimeHash, agent,
    model: createResponsesModel(openaiKey, MODEL_ID), sessionPort, liveAuthorized, allowLocalFork: localFork });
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

const command = process.argv[2];
void (command === "run" ? runAttempt() : command === "finalize" ? finalize() : command === "reconcile" ? reconcile() : command === "recover" ? recover() : Promise.reject(new Error("usage: run | recover | finalize | reconcile <artifact-path>"))).catch(() => {
  process.stderr.write("Agent runner stopped safely. Inspect the attempt artifact and pending-payment journal; no credentials or provider response was logged.\n");
  process.exitCode = 1;
});
