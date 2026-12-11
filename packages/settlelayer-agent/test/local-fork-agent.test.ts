import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPublicClient, createWalletClient, encodeFunctionData, http, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { bytesToHex } from "viem";
import { settleLayerVaultAbi } from "@settlelayer/offchain";
import { aevumTestnet, assertAnvilForkEndpoint, assertDisposableAnvilActors } from "@settlelayer/merchant/src/chain.js";
import { createMerchantApp } from "@settlelayer/merchant/src/app.js";
import type { MerchantConfig } from "@settlelayer/merchant/src/config.js";
import { createMerchantHttpServer } from "@settlelayer/merchant/src/http-server.js";
import { MerchantLedger } from "@settlelayer/merchant/src/ledger.js";
import { createSettler } from "@settlelayer/merchant/src/settlement/settler.js";
import { createProductionSessionPort, finalizeAgentAttempt, runAgentAttempt } from "../src/runner.js";
import type { ModelAdapter, ModelReply } from "../src/model.js";
import { verifyAgentRunArtifact } from "../src/verifier.js";
import { settleFullyRedeemedRehearsalClose } from "../src/fork-rehearsal-settlement.js";

const enabled = process.env.SETTLELAYER_LOCAL_FORK_TEST === "1";
const rpcUrl = process.env.SETTLELAYER_LOCAL_FORK_RPC ?? "http://127.0.0.1:18545";
const vault = "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13" as Address;
const token = "0x456569838f1d43009A91ebA4263147Afd7233483" as Address;
const funded = "0xfb156464412d4FB0b87802c9cfDb5833dd7C648d" as Address;
const runtimeHash = "0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214" as Hex;

async function anvil(method: string, params: unknown[] = []): Promise<unknown> {
  const response = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = await response.json() as { result?: unknown; error?: unknown };
  if (!response.ok || body.error) throw new Error("local_fork_rpc_error"); return body.result;
}
async function wait(client: ReturnType<typeof createPublicClient>, hash: Hex) { return client.waitForTransactionReceipt({ hash, timeout: 20_000, pollingInterval: 100 }); }

class ForkFakeModel implements ModelAdapter {
  private calls = ["address_summary", "token_flows", "contract_check"];
  async request(input: unknown[]): Promise<ModelReply> {
    const name = this.calls.shift();
    if (name) return { calls: [{ name, callId: `fork-call-${this.calls.length}`, argumentsJson: JSON.stringify({ address: vault }) }],
      outputItems: [{ type: "function_call", call_id: `fork-call-${this.calls.length}`, name, arguments: JSON.stringify({ address: vault }) }], finalText: null,
      usage: { input: 20, output: 5, total: 25 } };
    const ids = input.filter((item) => typeof item === "object" && item !== null && (item as { type?: string }).type === "function_call_output")
      .flatMap((item) => { try { const parsed = JSON.parse((item as { output: string }).output) as { evidenceId?: string }; return parsed.evidenceId ? [parsed.evidenceId] : []; } catch { return []; } });
    return { calls: [], outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "synthetic report" }] }],
      finalText: JSON.stringify({ summary: "Synthetic local-fork due-diligence report.", findings: ids.map((evidenceId, i) => ({ findingId: `fork-finding-${i + 1}`, title: `Recorded address ${i + 1}`,
        statement: `The normalized result records address ${vault}.`, citations: [{ evidenceId, field: "address", value: vault }] })), rejectedFindings: [] }),
      usage: { input: 30, output: 10, total: 40 } };
  }
}

test("local Aevum fork: agent opens, registers, pays through merchant HTTP/SQLite, signs close, settles, finalizes, and verifies with fake model",
  { skip: !enabled }, async () => {
    const folder = await mkdtemp(join(tmpdir(), "settlelayer-agent-fork-"));
    const rehearsalMnemonic = process.env.SETTLELAYER_LOCAL_FORK_MNEMONIC;
    assert.ok(rehearsalMnemonic, "fork test requires the disposable Anvil mnemonic environment value");
    const owner = mnemonicToAccount(rehearsalMnemonic, { addressIndex: 0 });
    const agent = mnemonicToAccount(rehearsalMnemonic, { addressIndex: 1 });
    const merchant = mnemonicToAccount(rehearsalMnemonic, { addressIndex: 2 });
    const merchantKey = bytesToHex(merchant.getHdKey().privateKey!);
    const merchantKeyPath = join(folder, "disposable-merchant-key"); await writeFile(merchantKeyPath, merchantKey, { mode: 0o600 });
    const client = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(rpcUrl, { timeout: 10_000, retryCount: 0 }) });
    const ownerWallet = createWalletClient({ account: owner, chain: aevumTestnet, transport: http(rpcUrl, { timeout: 10_000, retryCount: 0 }) });
    let server: ReturnType<typeof createMerchantHttpServer> | undefined; let ledger: MerchantLedger | undefined;
    try {
      const forkIdentity = await assertAnvilForkEndpoint(rpcUrl);
      assertDisposableAnvilActors(forkIdentity, [owner.address, agent.address, merchant.address]);
      // The fork's historical block timestamp is far behind wall time. Keep the
      // local chain clock aligned so runner voucher policy and merchant close
      // expiry checks evaluate the same session window.
      const wallClock = BigInt(Math.floor(Date.now() / 1000));
      const forkHead = await client.getBlock({ blockTag: "latest" });
      const localStart = forkHead.timestamp >= wallClock ? forkHead.timestamp + 1n : wallClock;
      await anvil("anvil_setNextBlockTimestamp", [`0x${localStart.toString(16)}`]);
      for (const address of [owner.address, agent.address, merchant.address, funded]) await anvil("anvil_setBalance", [address, "0x56BC75E2D63100000"]);
      await anvil("anvil_impersonateAccount", [funded]);
      const tokenAbi = parseAbi(["function transfer(address to,uint256 amount) returns (bool)", "function approve(address spender,uint256 amount) returns (bool)"]);
      const data = encodeFunctionData({ abi: tokenAbi, functionName: "transfer", args: [owner.address, 100_000n] });
      const funding = await anvil("eth_sendTransaction", [{ from: funded, to: token, data, gas: "0x186A0" }]) as Hex;
      assert.equal((await wait(client, funding)).status, "success"); await anvil("anvil_stopImpersonatingAccount", [funded]);
      const approval = await ownerWallet.writeContract({ address: token, abi: tokenAbi, functionName: "approve", args: [vault, 20_000n] });
      assert.equal((await wait(client, approval)).status, "success");
      const deposit = await ownerWallet.writeContract({ address: vault, abi: parseAbi(["function deposit(uint256 amount)"]), functionName: "deposit", args: [20_000n] });
      assert.equal((await wait(client, deposit)).status, "success");
      const latest = await client.getBlock({ blockTag: "latest" }); const serviceEnd = latest.timestamp + 1800n;
      assert.ok(latest.timestamp >= wallClock && latest.timestamp <= wallClock + 30n,
        `fixture clock mismatch: runner=${wallClock} anvil=${latest.timestamp}`);
      const mandateTx = await ownerWallet.writeContract({ address: vault, abi: parseAbi(["function createMandate(address agent,address merchant,uint128 limit,uint128 perSessionCap,uint64 expiresAt) returns (bytes32)"]),
        functionName: "createMandate", args: [agent.address, merchant.address, 20_000n, 20_000n, serviceEnd + 3000n] });
      const mandateReceipt = await wait(client, mandateTx); assert.equal(mandateReceipt.status, "success");
      const mandateId = parseEventLogs({ abi: settleLayerVaultAbi, logs: mandateReceipt.logs, eventName: "MandateCreated", strict: true })[0]!.args.mandateId;
      const config: MerchantConfig = { chainId: 44005, rpcUrl, vaultAddress: vault, tokenAddress: token, tokenDecimals: 6, signerKeyPath: merchantKeyPath,
        databasePath: join(folder, "merchant.sqlite"), rpcTimeoutMs: 10_000, requestBodyLimitBytes: 32768, firstAevumBlock: 5_000_000n,
        checkpointAmount: 10_000n, broadcastEnabled: true, expectedRuntimeCodeHash: runtimeHash, forkRehearsal: true };
      ledger = new MerchantLedger(config.databasePath); const settler = await createSettler(config, client, ledger);
      server = createMerchantHttpServer(createMerchantApp({ config, client, ledger, settler }), config.requestBodyLimitBytes);
      await new Promise<void>((resolve, reject) => { server!.once("error", reject); server!.listen(0, "127.0.0.1", resolve); });
      const serverAddress = server.address(); assert.ok(serverAddress && typeof serverAddress === "object");
      const merchantUrl = `http://127.0.0.1:${serverAddress.port}`; const rootDir = join(folder, "evidence");
      const sessionPort = await createProductionSessionPort({ clientUrl: merchantUrl, vault, rpcUrl, forkRehearsal: true });
      const run = await runAgentAttempt({ rootDir, runId: "synthetic-local-fork-run", attemptId: "synthetic-local-fork-attempt", owner: owner.address, mandateId,
        targetAddress: vault, goal: "Synthetic local fork only; due diligence on vault address.", merchantUrl, vault, token, rpcUrl,
        expectedVaultRuntimeHash: runtimeHash, agent, model: new ForkFakeModel(), sessionPort, allowLocalFork: true });
      assert.equal(run.lifecycleStatus, "pending_settlement");
      const artifactPath = run.artifactPath; const attemptIndexPath = join(rootDir, "attempts-index.json");
      const initialArtifact = JSON.parse(await readFile(artifactPath, "utf8")) as { events: Array<{ type: string; transactionHash?: Hex; sessionId?: Hex }> };
      const openEvent = initialArtifact.events.find((event) => event.type === "session_opened");
      assert.ok(openEvent?.transactionHash, "session opening receipt hash must be persisted");
      const openingTransaction = await client.getTransaction({ hash: openEvent.transactionHash });
      assert.equal(openingTransaction.type, "legacy", "agent session opening must use a legacy transaction");
      process.stdout.write(`AGENT_OPEN_SESSION_TRANSACTION_TYPE=${openingTransaction.type}\n`);
      const sessionId = initialArtifact.events.find((event) => event.type === "session_opened")?.sessionId;
      assert.ok(sessionId);
      const checkpoint = ledger.settlementsForSession(sessionId.toLowerCase()).find((row) => row.cumulativeAmount === "10000");
      assert.ok(checkpoint, "the final paid call must already be checkpointed at the full close amount");
      assert.equal(checkpoint.state, "confirmed");
      assert.equal(checkpoint.close, false);
      assert.ok(initialArtifact.events.some((event) => event.type === "close_accepted"), "merchant must accept authenticated close");
      assert.equal(ledger.settlementsForSession(sessionId.toLowerCase()).filter((row) => row.kind === "redeem").length, 1,
        "close at an already checkpointed cumulative amount must not submit a second redemption");
      const release = await settleFullyRedeemedRehearsalClose({ client, config, rpcUrl, sessionId,
        cumulativeAmount: 10_000n, owner: owner.address, agent: agent.address, merchant: merchant.address,
        anvil, releaseAs: async () => {
          const result = await settler.closeHighest(sessionId);
          assert.equal(result.status, "released");
          assert.ok(result.txHash);
          return result.txHash!;
        },
        reconcile: () => settler.reconcile() });
      assert.equal(release.status, "settled",
      "when the checkpoint already redeemed the full close amount, advance claimDeadline and release the remaining reservation");
      assert.equal(release.redeemed, 10_000n);
      assert.equal(release.released, 10_000n);
      assert.equal(release.remainingReserved, 0n);
      const finalChainSession = await client.readContract({ address: vault, abi: settleLayerVaultAbi, functionName: "getSession", args: [sessionId] }) as any;
      assert.equal(finalChainSession.status, 2);
      assert.equal(finalChainSession.redeemed, 10_000n);
      assert.equal(finalChainSession.maxAmount, 20_000n);
      assert.equal(10_000n + release.released + release.remainingReserved, 20_000n);
      assert.equal(ledger.settlementsForSession(sessionId.toLowerCase()).filter((row) => row.kind === "redeem").length, 1,
        "permissionless release must not add another redemption");
      assert.ok(release.releaseTransactionHash && release.claimDeadline !== undefined && release.releaseTimestamp !== undefined);
      process.stdout.write(`FULLY_CHECKPOINTED_RELEASE_REGRESSION=${JSON.stringify({ closeAccepted: true, preReleaseStatus: "open",
        checkpointRedeemed: "10000", finalStatus: finalChainSession.status === 2 ? "closed" : "unexpected", redeemed: release.redeemed.toString(),
        released: release.released.toString(), remainingReserved: release.remainingReserved.toString(), reservation: "20000",
        releaseReason: "permissionless_releaseUnused", releaseTx: release.releaseTransactionHash,
        claimDeadline: release.claimDeadline.toString(), releaseTimestamp: release.releaseTimestamp.toString(), redemptionCount: 1 })}\n`);
      const finalized = await finalizeAgentAttempt({ artifactPath, attemptIndexPath, merchantUrl, rpcUrl, vault, token, expectedVaultRuntimeHash: runtimeHash, maxWaitMs: 30_000 });
      assert.equal(finalized, "completed");
      const artifact = JSON.parse(await readFile(artifactPath, "utf8")) as { session: { sessionId: string }; settlementReceipts: Array<{ transactionHash: string; cumulativeRedeemedAmount: string; incrementalPayment: string; closeStatus: string; kind: string }> };
      const db = new DatabaseSync(config.databasePath, { readOnly: true });
      try {
        for (const receipt of artifact.settlementReceipts) {
          const row = db.prepare("SELECT session_id,tx_hash,cumulative_amount,previous_redeemed,close,state,outcome_valid FROM settlements WHERE tx_hash=?").get(receipt.transactionHash) as
            { session_id: string; tx_hash: string; cumulative_amount: string; previous_redeemed: string | null; close: number; state: string; outcome_valid: number } | undefined;
          assert.ok(row, `missing persisted settlement ${receipt.transactionHash}`);
          assert.equal(row.session_id, artifact.session.sessionId.toLowerCase());
          assert.equal(row.tx_hash.toLowerCase(), receipt.transactionHash.toLowerCase());
          assert.equal(row.cumulative_amount, receipt.cumulativeRedeemedAmount);
          assert.equal((BigInt(row.cumulative_amount) - BigInt(row.previous_redeemed ?? "0")).toString(), receipt.incrementalPayment);
          assert.equal(row.close, receipt.kind === "redemption" && receipt.closeStatus === "closed" ? 1 : 0);
          assert.equal(row.state, "confirmed"); assert.equal(row.outcome_valid, 1);
          process.stdout.write(`SETTLEMENT LEDGER MATCH session=${row.session_id.slice(0, 10)} tx=${row.tx_hash.slice(0, 10)} cumulative=${row.cumulative_amount}/${receipt.cumulativeRedeemedAmount} incremental=${(BigInt(row.cumulative_amount) - BigInt(row.previous_redeemed ?? "0")).toString()}/${receipt.incrementalPayment} close=${row.close}/${receipt.closeStatus} state=${row.state}/${row.outcome_valid}\n`);
        }
        assert.equal((db.prepare("SELECT COUNT(*) AS n FROM request_records").get() as { n: number }).n, 3);
      } finally { db.close(); }
      const verification = await verifyAgentRunArtifact({ artifactPath, attemptIndexPath, merchantLedgerPath: config.databasePath, rpcUrl, vault, expectedVaultRuntimeHash: runtimeHash });
      assert.equal(verification.chainVerified, true); assert.equal(verification.merchantLedgerVerified, true);
      assert.equal(verification.acceptedPaidCalls, 3); assert.equal(verification.transcriptClaimsCryptographicallyVerified, false);
      process.stdout.write("SYNTHETIC LOCAL-FORK EVIDENCE PASS: 3 paid calls, accepted signed close, confirmed redemption, released remainder, verifier PASS.\n");
    } finally {
      if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
      ledger?.close(); await rm(folder, { recursive: true, force: true });
    }
  });

test("local Aevum fork: threshold above reservation suppresses checkpoints and close submits the redemption", { skip: !enabled }, async () => {
  const folder = await mkdtemp(join(tmpdir(), "settlelayer-agent-fork-r2-config-"));
  const rehearsalMnemonic = process.env.SETTLELAYER_LOCAL_FORK_MNEMONIC;
  assert.ok(rehearsalMnemonic, "fork test requires the disposable Anvil mnemonic environment value");
  const owner = mnemonicToAccount(rehearsalMnemonic, { addressIndex: 0 });
  const agent = mnemonicToAccount(rehearsalMnemonic, { addressIndex: 1 });
  const merchant = mnemonicToAccount(rehearsalMnemonic, { addressIndex: 2 });
  const merchantKeyPath = join(folder, "disposable-merchant-key");
  await writeFile(merchantKeyPath, bytesToHex(merchant.getHdKey().privateKey!), { mode: 0o600 });
  const client = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(rpcUrl, { timeout: 10_000, retryCount: 0 }) });
  const ownerWallet = createWalletClient({ account: owner, chain: aevumTestnet, transport: http(rpcUrl, { timeout: 10_000, retryCount: 0 }) });
  let server: ReturnType<typeof createMerchantHttpServer> | undefined;
  let ledger: MerchantLedger | undefined;
  try {
    const forkIdentity = await assertAnvilForkEndpoint(rpcUrl);
    assertDisposableAnvilActors(forkIdentity, [owner.address, agent.address, merchant.address]);
    await anvil("anvil_setBalance", [owner.address, "0x56BC75E2D63100000"]);
    await anvil("anvil_setBalance", [agent.address, "0x56BC75E2D63100000"]);
    await anvil("anvil_setBalance", [merchant.address, "0x56BC75E2D63100000"]);
    await anvil("anvil_setBalance", [funded, "0x56BC75E2D63100000"]);
    await anvil("anvil_impersonateAccount", [funded]);
    const tokenAbi = parseAbi(["function transfer(address to,uint256 amount) returns (bool)", "function approve(address spender,uint256 amount) returns (bool)"]);
    const data = encodeFunctionData({ abi: tokenAbi, functionName: "transfer", args: [owner.address, 100_000n] });
    const funding = await anvil("eth_sendTransaction", [{ from: funded, to: token, data, gas: "0x186A0" }]) as Hex;
    assert.equal((await wait(client, funding)).status, "success");
    await anvil("anvil_stopImpersonatingAccount", [funded]);
    const approval = await ownerWallet.writeContract({ address: token, abi: tokenAbi, functionName: "approve", args: [vault, 20_000n] });
    assert.equal((await wait(client, approval)).status, "success");
    const deposit = await ownerWallet.writeContract({ address: vault, abi: parseAbi(["function deposit(uint256 amount)"]), functionName: "deposit", args: [20_000n] });
    assert.equal((await wait(client, deposit)).status, "success");
    const latest = await client.getBlock({ blockTag: "latest" });
    const serviceEnd = latest.timestamp + 1800n;
    const mandateTx = await ownerWallet.writeContract({ address: vault, abi: parseAbi(["function createMandate(address agent,address merchant,uint128 limit,uint128 perSessionCap,uint64 expiresAt) returns (bytes32)"]),
      functionName: "createMandate", args: [agent.address, merchant.address, 20_000n, 20_000n, serviceEnd + 3000n] });
    const mandateReceipt = await wait(client, mandateTx);
    const mandateId = parseEventLogs({ abi: settleLayerVaultAbi, logs: mandateReceipt.logs, eventName: "MandateCreated", strict: true })[0]!.args.mandateId;
    const config: MerchantConfig = { chainId: 44005, rpcUrl, vaultAddress: vault, tokenAddress: token, tokenDecimals: 6,
      signerKeyPath: merchantKeyPath, databasePath: join(folder, "merchant.sqlite"), rpcTimeoutMs: 10_000, requestBodyLimitBytes: 32768,
      firstAevumBlock: 5_000_000n, checkpointAmount: 20_001n, broadcastEnabled: true,
      expectedRuntimeCodeHash: runtimeHash, forkRehearsal: true };
    assert.ok(config.checkpointAmount > 20_000n);
    ledger = new MerchantLedger(config.databasePath);
    const settler = await createSettler(config, client, ledger);
    server = createMerchantHttpServer(createMerchantApp({ config, client, ledger, settler }), config.requestBodyLimitBytes);
    await new Promise<void>((resolve, reject) => { server!.once("error", reject); server!.listen(0, "127.0.0.1", resolve); });
    const address = server.address(); assert.ok(address && typeof address === "object");
    const merchantUrl = `http://127.0.0.1:${address.port}`;
    const rootDir = join(folder, "evidence");
    const sessionPort = await createProductionSessionPort({ clientUrl: merchantUrl, vault, rpcUrl, forkRehearsal: true });
    const run = await runAgentAttempt({ rootDir, runId: "synthetic-r2-threshold-run", attemptId: "synthetic-r2-threshold-attempt",
      owner: owner.address, mandateId, targetAddress: vault, goal: "Synthetic fork test only; preserve scripted paid call selection.",
      merchantUrl, vault, token, rpcUrl, expectedVaultRuntimeHash: runtimeHash, agent, model: new ForkFakeModel(), sessionPort, allowLocalFork: true });
    assert.equal(run.lifecycleStatus, "pending_settlement");
    const initial = JSON.parse(await readFile(run.artifactPath, "utf8")) as { session: { sessionId: Hex } | null; events: Array<{ type: string }> };
    assert.ok(initial.session);
    assert.ok(initial.events.some((event) => event.type === "close_accepted"));
    const rows = ledger.settlementsForSession(initial.session.sessionId.toLowerCase()).filter((item) => item.kind === "redeem");
    assert.equal(rows.length, 1, "20,001 threshold must suppress the checkpoint within the 20,000 reservation");
    assert.equal(rows[0]!.cumulativeAmount, "10000");
    assert.equal(rows[0]!.close, true, "the authenticated close must submit the new cumulative voucher as a closing redemption");
    assert.equal(rows[0]!.state, "confirmed");
    const finalSession = await client.readContract({ address: vault, abi: settleLayerVaultAbi, functionName: "getSession", args: [initial.session.sessionId] }) as any;
    assert.equal(finalSession.status, 2);
    assert.equal(finalSession.redeemed, 10_000n);
    const artifactPath = run.artifactPath;
    const attemptIndexPath = join(rootDir, "attempts-index.json");
    assert.equal(await finalizeAgentAttempt({ artifactPath, attemptIndexPath, merchantUrl, rpcUrl, vault, token,
      expectedVaultRuntimeHash: runtimeHash, maxWaitMs: 30_000 }), "completed");
    const verification = await verifyAgentRunArtifact({ artifactPath, attemptIndexPath, merchantLedgerPath: config.databasePath,
      rpcUrl, vault, expectedVaultRuntimeHash: runtimeHash });
    assert.equal(verification.chainVerified, true);
    assert.equal(verification.merchantLedgerVerified, true);
    process.stdout.write(`R2_CHECKPOINT_OVERRIDE_REGRESSION=${JSON.stringify({ checkpointAmount: "20001", reservation: "20000",
      ordinaryCheckpointCount: 0, closingRedemptionCount: 1, closingAmount: "10000", closingTransactionHash: rows[0]!.transactionHash,
      finalStatus: "closed", verifier: "PASS" })}\n`);
  } finally {
    if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
    ledger?.close();
    await rm(folder, { recursive: true, force: true });
  }
});
