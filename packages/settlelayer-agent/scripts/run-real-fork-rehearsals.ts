import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bytesToHex, createPublicClient, createWalletClient, encodeFunctionData, http, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { english, generateMnemonic, mnemonicToAccount } from "viem/accounts";
import { settleLayerVaultAbi } from "@settlelayer/offchain";
import { aevumTestnet, assertAnvilForkEndpoint, assertDisposableAnvilActors, verifyDeployment } from "@settlelayer/merchant/src/chain.js";
import { createMerchantApp } from "@settlelayer/merchant/src/app.js";
import { loadMerchantConfig } from "@settlelayer/merchant/src/config.js";
import { createMerchantHttpServer } from "@settlelayer/merchant/src/http-server.js";
import { MerchantLedger } from "@settlelayer/merchant/src/ledger.js";
import { createSettler } from "@settlelayer/merchant/src/settlement/settler.js";
import { createProductionSessionPort, finalizeAgentAttempt, runAgentAttempt } from "../src/runner.js";
import { createResponsesModel, MODEL_ID } from "../src/model.js";
import { verifyAgentRunArtifact } from "../src/verifier.js";
import { RunArtifactSchema } from "../src/index.js";
import { settleFullyRedeemedRehearsalClose } from "../src/fork-rehearsal-settlement.js";
import { assertRehearsalOutputAvailable, preserveFailedRehearsalDatabase, selectRehearsals, shouldResetForkBeforeRun } from "../src/rehearsal-selection.js";
import { startDisposableAnvilFork, stopDisposableAnvilFork } from "../src/fork-anvil.js";

const rpcUrl = process.env.SETTLELAYER_LOCAL_FORK_RPC ?? "http://127.0.0.1:18545";
const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey?.trim()) throw new Error("real_rehearsal_requires_openai_api_key_in_environment");
if (process.env.SETTLELAYER_AGENT_PRIVATE_KEY || process.env.SETTLELAYER_OWNER_PRIVATE_KEY || process.env.SETTLELAYER_MERCHANT_PRIVATE_KEY) {
  throw new Error("rehearsal_rejects_external_signing_key_environment");
}
const vault = "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13" as Address;
const token = "0x456569838f1d43009A91ebA4263147Afd7233483" as Address;
const runtimeHash = "0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214" as Hex;
const fundedWallet = "0xfb156464412d4FB0b87802c9cfDb5833dd7C648d" as Address;
let mnemonic = "";
const repoRoot = resolve(".");
const client = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(rpcUrl, { timeout: 10_000, retryCount: 0 }) });

async function anvil(method: string, params: unknown[] = []): Promise<any> {
  const response = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = await response.json() as { result?: unknown; error?: unknown };
  if (!response.ok || body.error) throw new Error(`local_anvil_${method}_failed`);
  return body.result;
}

async function assertBeforeBroadcast(actors: readonly Address[]): Promise<void> {
  const identity = await assertAnvilForkEndpoint(rpcUrl);
  assertDisposableAnvilActors(identity, actors);
}

async function runOne(input: { id: string; target: Address; goal: string; checkpointAmount: bigint; closingMode: "fully_checkpointed_release" | "closing_redemption" }, resetFork: boolean): Promise<void> {
  const evidenceDir = resolve(repoRoot, "rehearsals", input.id);
  await mkdir(resolve(repoRoot, "rehearsals"), { recursive: true });
  await assertRehearsalOutputAvailable(resolve(repoRoot, "rehearsals"), input.id);
  const runtimeDir = await mkdtemp(join(tmpdir(), `settlelayer-${input.id}-`));
  let server: ReturnType<typeof createMerchantHttpServer> | undefined;
  let ledger: MerchantLedger | undefined;
  let databasePath: string | undefined;
  let rehearsalSucceeded = false;
  try {
    let fork = await assertAnvilForkEndpoint(rpcUrl);
    const owner = mnemonicToAccount(mnemonic, { addressIndex: 0 });
    const agent = mnemonicToAccount(mnemonic, { addressIndex: 1 });
    const merchant = mnemonicToAccount(mnemonic, { addressIndex: 2 });
    assertDisposableAnvilActors(fork, [owner.address, agent.address, merchant.address]);
    if (resetFork) {
      await anvil("anvil_reset", [{ forking: { jsonRpcUrl: fork.forkUrl, blockNumber: Number(fork.forkBlockNumber) } }]);
      fork = await assertAnvilForkEndpoint(rpcUrl);
      assertDisposableAnvilActors(fork, [owner.address, agent.address, merchant.address]);
    }
    const wallClock = BigInt(Math.floor(Date.now() / 1000));
    await anvil("anvil_setNextBlockTimestamp", [`0x${wallClock.toString(16)}`]);
    for (const address of [owner.address, agent.address, merchant.address, fundedWallet]) await anvil("anvil_setBalance", [address, "0x56BC75E2D63100000"]);
    await verifyDeployment(client, { chainId: 44005, rpcUrl, vaultAddress: vault, tokenAddress: token, tokenDecimals: 6,
      signerKeyPath: "unused", databasePath: "unused", rpcTimeoutMs: 10_000, requestBodyLimitBytes: 32768, firstAevumBlock: 0n,
      checkpointAmount: 10_000n, broadcastEnabled: false, expectedRuntimeCodeHash: runtimeHash });

    await anvil("anvil_impersonateAccount", [fundedWallet]);
    const tokenAbi = parseAbi(["function transfer(address to,uint256 amount) returns (bool)", "function approve(address spender,uint256 amount) returns (bool)"]);
    const transfer = encodeFunctionData({ abi: tokenAbi, functionName: "transfer", args: [owner.address, 100_000n] });
    await assertBeforeBroadcast([owner.address, agent.address, merchant.address]);
    const fundingHash = await anvil("eth_sendTransaction", [{ from: fundedWallet, to: token, data: transfer, gas: "0x186A0" }]) as Hex;
    assert.equal((await client.waitForTransactionReceipt({ hash: fundingHash })).status, "success");
    await anvil("anvil_stopImpersonatingAccount", [fundedWallet]);
    const ownerWallet = createWalletClient({ account: owner, chain: aevumTestnet, transport: http(rpcUrl, { timeout: 10_000, retryCount: 0 }) });
    await assertBeforeBroadcast([owner.address, agent.address, merchant.address]);
    const approval = await ownerWallet.writeContract({ address: token, abi: tokenAbi, functionName: "approve", args: [vault, 20_000n] });
    assert.equal((await client.waitForTransactionReceipt({ hash: approval })).status, "success");
    await assertBeforeBroadcast([owner.address, agent.address, merchant.address]);
    const deposit = await ownerWallet.writeContract({ address: vault, abi: parseAbi(["function deposit(uint256 amount)"]), functionName: "deposit", args: [20_000n] });
    assert.equal((await client.waitForTransactionReceipt({ hash: deposit })).status, "success");
    const latest = await client.getBlock({ blockTag: "latest" });
    const serviceEnd = latest.timestamp + 1800n;
    await assertBeforeBroadcast([owner.address, agent.address, merchant.address]);
    const mandateTx = await ownerWallet.writeContract({ address: vault, abi: parseAbi(["function createMandate(address agent,address merchant,uint128 limit,uint128 perSessionCap,uint64 expiresAt) returns (bytes32)"]),
      functionName: "createMandate", args: [agent.address, merchant.address, 20_000n, 20_000n, serviceEnd + 3000n] });
    const mandateReceipt = await client.waitForTransactionReceipt({ hash: mandateTx });
    const mandateId = parseEventLogs({ abi: settleLayerVaultAbi, logs: mandateReceipt.logs, eventName: "MandateCreated", strict: true })[0]?.args.mandateId;
    assert.ok(mandateId, "mandate must be created on the local Anvil fork");

    const merchantKey = bytesToHex(merchant.getHdKey().privateKey!);
    const keyPath = join(runtimeDir, "merchant-disposable-key");
    databasePath = join(runtimeDir, "merchant.sqlite");
    const configPath = join(runtimeDir, "merchant-rehearsal.json");
    await writeFile(keyPath, merchantKey, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await writeFile(configPath, JSON.stringify({ chainId: 44005, rpcUrl, vaultAddress: vault, tokenAddress: token, tokenDecimals: 6,
      signerKeyFile: keyPath, databasePath, rpcTimeoutMs: 10_000, requestBodyLimitBytes: 32768, firstAevumBlock: "5000000",
      checkpointAmount: input.checkpointAmount.toString(), broadcastEnabled: true, expectedRuntimeCodeHash: runtimeHash, forkRehearsal: true }, null, 2), { mode: 0o600, flag: "wx" });
    assert.equal(input.closingMode === "closing_redemption", input.checkpointAmount > 20_000n,
      "closing-redemption rehearsal must suppress ordinary checkpoints above the maximum session reservation");
    const config = await loadMerchantConfig(configPath);
    ledger = new MerchantLedger(databasePath!);
    const settler = await createSettler(config, client, ledger);
    server = createMerchantHttpServer(createMerchantApp({ config, client, ledger, settler }), config.requestBodyLimitBytes);
    await new Promise<void>((resolveListen, reject) => { server!.once("error", reject); server!.listen(0, "127.0.0.1", resolveListen); });
    const serverAddress = server.address(); assert.ok(serverAddress && typeof serverAddress === "object");
    const merchantUrl = `http://127.0.0.1:${serverAddress.port}`;
    const sessionPort = await createProductionSessionPort({ clientUrl: merchantUrl, vault, rpcUrl, forkRehearsal: true });
    process.stdout.write(`REHEARSAL ${input.id} PRE_BROADCAST chainId=44005 vault=${vault} owner=${owner.address} agent=${agent.address} merchant=${merchant.address}\n`);
    const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const clean = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim().length === 0;
    const run = await runAgentAttempt({ rootDir: evidenceDir, runId: input.id, attemptId: input.id, owner: owner.address, mandateId,
      targetAddress: input.target, goal: input.goal, merchantUrl, vault, token, rpcUrl, expectedVaultRuntimeHash: runtimeHash,
      agent, model: createResponsesModel(apiKey!, MODEL_ID), sessionPort, allowLocalFork: true, sourceCommitHash: commit, sourceTreeClean: clean });
    assert.equal(run.lifecycleStatus, "pending_settlement");
    const artifactBeforeSettlement = RunArtifactSchema.parse(JSON.parse(await (await import("node:fs/promises")).readFile(run.artifactPath, "utf8")));
    assert.ok(artifactBeforeSettlement.session);
    let releaseEvidence: { transactionHash: Hex; released: bigint; remainingReserved: bigint } | undefined;
    if (input.closingMode === "fully_checkpointed_release") {
      const settlement = await settleFullyRedeemedRehearsalClose({ client, config, rpcUrl, sessionId: artifactBeforeSettlement.session.sessionId as Hex,
        cumulativeAmount: BigInt(artifactBeforeSettlement.budget.acceptedSpend), owner: owner.address, agent: agent.address, merchant: merchant.address,
        anvil, releaseAs: async () => {
          const result = await settler.closeHighest(artifactBeforeSettlement.session!.sessionId as Hex);
          assert.equal(result.status, "released");
          assert.ok(result.txHash);
          return result.txHash!;
        },
        reconcile: () => settler.reconcile() });
      assert.equal(settlement.status, "settled", "fully redeemed rehearsal close must release after the local fork advances past claimDeadline");
      assert.equal(settlement.redeemed + settlement.released + settlement.remainingReserved, 20_000n);
      assert.ok(settlement.releaseTransactionHash);
      releaseEvidence = { transactionHash: settlement.releaseTransactionHash, released: settlement.released, remainingReserved: settlement.remainingReserved };
    }
    const artifactPath = join(evidenceDir, "attempts", input.id, "agent-run.json");
    const attemptIndexPath = join(evidenceDir, "attempts-index.json");
    assert.equal(await finalizeAgentAttempt({ artifactPath, attemptIndexPath, merchantUrl, rpcUrl, vault, token, expectedVaultRuntimeHash: runtimeHash, maxWaitMs: 45_000 }), "completed");
    const artifact = RunArtifactSchema.parse(JSON.parse(await (await import("node:fs/promises")).readFile(artifactPath, "utf8")));
    assert.equal(artifact.metadata.modelId, MODEL_ID);
    assert.ok(artifact.report && artifact.report.findings.length >= 3, "real model must produce three validated findings");
    assert.ok(artifact.evidence.length >= 3 && artifact.events.filter((event) => event.type === "tool_completed" && event.paid).length >= 3,
      "at least three model-selected paid services must be accepted");
    assert.ok(artifact.events.some((event) => event.type === "close_accepted"), "merchant must accept the authenticated signed close");
    const redemptionRows = ledger.settlementsForSession(artifact.session!.sessionId.toLowerCase()).filter((item) => item.kind === "redeem");
    if (input.closingMode === "closing_redemption") {
      assert.equal(redemptionRows.length, 1, "checkpoint threshold above the reservation must prevent ordinary checkpointing");
      assert.equal(redemptionRows[0]!.close, true, "Rehearsal 2 must settle through a closing redemption");
      assert.equal(redemptionRows[0]!.cumulativeAmount, artifact.budget.acceptedSpend);
      assert.ok(artifact.settlementReceipts.some((receipt) => receipt.kind === "redemption" && receipt.closeStatus === "closed"), "closing redemption must be confirmed on the fork");
    } else {
      assert.equal(redemptionRows.length, 1, "fully checkpointed rehearsal must not submit an equal-cumulative close redemption");
      assert.equal(redemptionRows[0]!.close, false);
      assert.equal(artifact.settlementReceipts.some((receipt) => receipt.kind === "redemption" && receipt.closeStatus === "closed"), false,
        "the fully checkpointed rehearsal closes by permissionless release, not a closing redemption");
    }
    assert.ok(BigInt(artifact.tokenUsage.input) > 0n && BigInt(artifact.tokenUsage.output) > 0n, "real model token usage must be recorded");
    assert.ok(artifact.events.filter((event) => event.type === "model_response").every((event) => event.modelId === MODEL_ID),
      "each response must report the actual pinned model ID");
    const verified = await verifyAgentRunArtifact({ artifactPath, attemptIndexPath, merchantLedgerPath: databasePath, rpcUrl, vault, expectedVaultRuntimeHash: runtimeHash });
    assert.equal(verified.chainVerified, true); assert.equal(verified.merchantLedgerVerified, true);
    const actualModelIds = [...new Set(artifact.events.filter((event) => event.type === "model_response").map((event) => event.modelId))];
    const summary = { rehearsal: true, network: "local Anvil fork only", forkBlock: fork.forkBlockNumber.toString(), target: input.target,
      goal: input.goal, modelId: actualModelIds[0], inputTokens: artifact.tokenUsage.input, outputTokens: artifact.tokenUsage.output,
      paidServices: artifact.evidence.map((evidence) => evidence.toolName), validatedFindings: artifact.report.findings.length,
      checkpointAmount: input.checkpointAmount.toString(), closingMode: input.closingMode,
      authenticatedCloseAccepted: true, confirmedClosingRedemption: input.closingMode === "closing_redemption",
      permissionlessReleaseConfirmed: input.closingMode === "fully_checkpointed_release",
      releaseEvidence: releaseEvidence ? { transactionHash: releaseEvidence.transactionHash, released: releaseEvidence.released.toString(), remainingReserved: releaseEvidence.remainingReserved.toString() } : null,
      verification: verified };
    await writeFile(join(evidenceDir, "rehearsal-summary.json"), JSON.stringify(summary, null, 2), { mode: 0o600, flag: "wx" });
    rehearsalSucceeded = true;
    process.stdout.write(`REHEARSAL_PASS ${JSON.stringify(summary)}\n`);
  } finally {
    if (server?.listening) await new Promise<void>((resolveClose) => server!.close(() => resolveClose()));
    ledger?.close();
    if (!rehearsalSucceeded && databasePath) {
      await preserveFailedRehearsalDatabase(databasePath, evidenceDir);
    }
    await rm(runtimeDir, { recursive: true, force: true });
  }
}

const batchId = process.env.SETTLELAYER_REHEARSAL_BATCH ?? new Date().toISOString().replace(/[^0-9TZ]/g, "");
if (!/^[A-Za-z0-9_-]{1,40}$/.test(batchId)) throw new Error("rehearsal_batch_id_invalid");
const rehearsalRuns = selectRehearsals([
  { id: `rehearsal-${batchId}-01-vault-risk`, target: vault, checkpointAmount: 10_000n, closingMode: "fully_checkpointed_release" as const,
    goal: "Assess the deployed SettleLayer vault address for activity and observable bytecode risk indicators. Return at least three evidence-cited findings. Keep claims limited to the paid service observations." },
  { id: `rehearsal-${batchId}-02-token-activity`, target: token, checkpointAmount: 20_001n, closingMode: "closing_redemption" as const,
    goal: "Assess the Aevum tUSD8 token contract address for its observed activity and bytecode indicators. Return at least three distinct evidence-cited findings and separate observations from interpretations." },
], process.env.SETTLELAYER_REHEARSAL_ONLY);
for (const run of rehearsalRuns) await assertRehearsalOutputAvailable(resolve(repoRoot, "rehearsals"), run.id);
mnemonic = generateMnemonic(english);
const anvilFork = await startDisposableAnvilFork({ rpcUrl, mnemonic });
try {
  for (const [index, run] of rehearsalRuns.entries()) await runOne(run, shouldResetForkBeforeRun(index));
} finally {
  const exit = await stopDisposableAnvilFork(anvilFork);
  process.stdout.write(`ANVIL_EXIT ${JSON.stringify(exit)}\n`);
}
