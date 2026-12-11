import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createPublicClient, createWalletClient, encodeFunctionData, http, parseAbi,
  parseEventLogs, type Address, type Hex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { bytesToHex } from "viem";
import { signCloseRequest, signVoucher } from "@settlelayer/offchain";
import { aevumTestnet, readOnchainSession, verifyDeployment } from "../src/chain.js";
import { createMerchantApp } from "../src/app.js";
import type { MerchantConfig } from "../src/config.js";
import { createMerchantHttpServer } from "../src/http-server.js";
import { MerchantLedger } from "../src/ledger.js";
import { createSettler } from "../src/settlement/settler.js";
import { settleLayerVaultAbi } from "@settlelayer/offchain";

const runForkTest = process.env.SETTLELAYER_LOCAL_FORK_TEST === "1";
const rpcUrl = process.env.SETTLELAYER_LOCAL_FORK_RPC ?? "http://127.0.0.1:18545";
const vaultAddress = "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13" as Address;
const tokenAddress = "0x456569838f1d43009A91ebA4263147Afd7233483" as Address;
const fundedWallet = "0xfb156464412d4FB0b87802c9cfDb5833dd7C648d" as Address;

async function anvilRequest(method: string, params: unknown[]): Promise<unknown> {
  const response = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const payload = await response.json() as { result?: unknown; error?: { message?: string } };
  if (!response.ok || payload.error) throw new Error("local_fork_rpc_failed");
  return payload.result;
}

async function waitReceipt(client: ReturnType<typeof createPublicClient>, hash: Hex) {
  return client.waitForTransactionReceipt({ hash, timeout: 20_000, pollingInterval: 100 });
}

test("Aevum fork HTTP/SQLite integration: registration, six paid calls, checkpoint and closing redemption",
  { skip: !runForkTest }, async () => {
    const folder = await mkdtemp(join(tmpdir(), "settlelayer-http-fork-"));
    const rehearsalMnemonic = process.env.SETTLELAYER_LOCAL_FORK_MNEMONIC;
    assert.ok(rehearsalMnemonic, "fork test requires the disposable Anvil mnemonic environment value");
    const owner = mnemonicToAccount(rehearsalMnemonic, { addressIndex: 0 });
    const agent = mnemonicToAccount(rehearsalMnemonic, { addressIndex: 1 });
    const merchant = mnemonicToAccount(rehearsalMnemonic, { addressIndex: 2 });
    const merchantKey = bytesToHex(merchant.getHdKey().privateKey!);
    const keyPath = join(folder, "merchant-signing-key");
    await writeFile(keyPath, merchantKey, { mode: 0o600 });
    const client = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(rpcUrl, { timeout: 10_000, retryCount: 0 }) });
    const ownerWallet = createWalletClient({ account: owner, chain: aevumTestnet, transport: http(rpcUrl, { timeout: 10_000, retryCount: 0 }) });
    const agentWallet = createWalletClient({ account: agent, chain: aevumTestnet, transport: http(rpcUrl, { timeout: 10_000, retryCount: 0 }) });

    let server: ReturnType<typeof createMerchantHttpServer> | undefined;
    let ledger: MerchantLedger | undefined;
    try {
      await anvilRequest("anvil_reset", [{ forking: { jsonRpcUrl: "https://rpc-test.qday.info", blockNumber: 5_224_939 } }]);
      await verifyDeployment(client, {
        chainId: 44005, rpcUrl, vaultAddress, tokenAddress, tokenDecimals: 6,
        signerKeyPath: keyPath, databasePath: join(folder, "merchant.sqlite"), rpcTimeoutMs: 10_000,
        requestBodyLimitBytes: 32768, firstAevumBlock: 5_000_000n, checkpointAmount: 10_000n,
        broadcastEnabled: true, expectedRuntimeCodeHash: "0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214", forkRehearsal: true,
      });
      for (const address of [owner.address, agent.address, merchant.address, fundedWallet]) {
        await anvilRequest("anvil_setBalance", [address, "0x56BC75E2D63100000"]);
      }
      await anvilRequest("anvil_impersonateAccount", [fundedWallet]);
      const tokenAbi = parseAbi([
        "function transfer(address to,uint256 amount) returns (bool)",
        "function approve(address spender,uint256 amount) returns (bool)",
      ]);
      const transferData = encodeFunctionData({ abi: tokenAbi, functionName: "transfer", args: [owner.address, 100_000n] });
      const fundingHash = await anvilRequest("eth_sendTransaction", [{ from: fundedWallet, to: tokenAddress,
        data: transferData, gas: "0x186A0" }]) as Hex;
      assert.equal((await waitReceipt(client, fundingHash)).status, "success");
      await anvilRequest("anvil_stopImpersonatingAccount", [fundedWallet]);

      const approve = await ownerWallet.writeContract({ address: tokenAddress, abi: tokenAbi,
        functionName: "approve", args: [vaultAddress, 20_000n] } as never) as Hex;
      assert.equal((await waitReceipt(client, approve)).status, "success");
      const depositAbi = parseAbi(["function deposit(uint256 amount)"]);
      const deposit = await ownerWallet.writeContract({ address: vaultAddress, abi: depositAbi,
        functionName: "deposit", args: [20_000n] }) as Hex;
      assert.equal((await waitReceipt(client, deposit)).status, "success");
      const block = await client.getBlock({ blockTag: "latest" });
      const serviceEnd = block.timestamp + 1_800n;
      const createMandateAbi = parseAbi(["function createMandate(address agent,address merchant,uint128 limit,uint128 perSessionCap,uint64 expiresAt) returns (bytes32)"]);
      const mandateTx = await ownerWallet.writeContract({ address: vaultAddress, abi: createMandateAbi,
        functionName: "createMandate", args: [agent.address, merchant.address, 20_000n, 20_000n, serviceEnd + 3_000n] }) as Hex;
      const mandateReceipt = await waitReceipt(client, mandateTx);
      assert.equal(mandateReceipt.status, "success");
      const mandateEvent = parseEventLogs({ abi: settleLayerVaultAbi, logs: mandateReceipt.logs, eventName: "MandateCreated", strict: true })[0];
      assert.ok(mandateEvent);
      const openAbi = parseAbi(["function openSession(address owner,bytes32 mandateId,uint128 maxAmount,uint64 serviceEnd,uint32 claimWindow) returns (bytes32)"]);
      const openTx = await agentWallet.writeContract({ address: vaultAddress, abi: openAbi,
        functionName: "openSession", args: [owner.address, mandateEvent.args.mandateId, 20_000n, serviceEnd, 900] }) as Hex;
      const openReceipt = await waitReceipt(client, openTx);
      assert.equal(openReceipt.status, "success");
      const opened = parseEventLogs({ abi: settleLayerVaultAbi, logs: openReceipt.logs, eventName: "SessionOpened", strict: true })[0];
      assert.ok(opened);
      const sessionId = opened.args.sessionId;

      const config: MerchantConfig = { chainId: 44005, rpcUrl, vaultAddress, tokenAddress, tokenDecimals: 6,
        signerKeyPath: keyPath, databasePath: join(folder, "merchant.sqlite"), rpcTimeoutMs: 10_000,
        requestBodyLimitBytes: 32768, firstAevumBlock: 5_000_000n, checkpointAmount: 10_000n,
        broadcastEnabled: true, expectedRuntimeCodeHash: "0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214" };
      ledger = new MerchantLedger(config.databasePath);
      const settler = await createSettler(config, client, ledger);
      const app = createMerchantApp({ config, client, ledger, settler });
      server = createMerchantHttpServer(app, config.requestBodyLimitBytes);
      await new Promise<void>((resolve, reject) => { server!.once("error", reject); server!.listen(0, "127.0.0.1", resolve); });
      const addressInfo = server.address();
      assert.ok(addressInfo && typeof addressInfo === "object");
      const baseUrl = `http://127.0.0.1:${addressInfo.port}`;
      const registeredSnapshot = await readOnchainSession(client, config, sessionId);
      assert.equal(registeredSnapshot.session.status, 1);
      await client.getBlock({ blockNumber: registeredSnapshot.blockNumber });
      const registered = await fetch(`${baseUrl}/v1/sessions/register`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId }) });
      assert.equal(registered.status, 201, await registered.clone().text());

      const paid = async (path: string, requestId: string, amount: bigint, query: string) => {
        const signature = await signVoucher(agent, { verifyingContract: vaultAddress }, { sessionId, cumulativeAmount: amount });
        return fetch(`${baseUrl}${path}?${query}`, { method: "GET", headers: {
          "x-settlelayer-request-id": requestId, "x-settlelayer-session-id": sessionId,
          "x-settlelayer-cumulative-amount": amount.toString(), "x-settlelayer-voucher-signature": signature,
        } });
      };
      const r1 = await paid("/v1/address-summary", "fork-paid-01", 2_000n, `address=${owner.address}`);
      assert.equal(r1.status, 200);
      const r2 = await paid("/v1/token-flows", "fork-paid-02", 7_000n,
        `address=${owner.address}&fromBlock=${openReceipt.blockNumber}&toBlock=${openReceipt.blockNumber}`);
      assert.equal(r2.status, 200);
      const r3 = await paid("/v1/contract-check", "fork-paid-03", 10_000n, `address=${vaultAddress}`);
      assert.equal(r3.status, 200);
      const afterCheckpoint = await readOnchainSession(client, config, sessionId);
      const failureRows = ledger.db.prepare("SELECT category,code FROM operational_failures").all();
      assert.equal(afterCheckpoint.session.redeemed, 10_000n, JSON.stringify({ failureRows, settlements: ledger.settlementsForSession(sessionId.toLowerCase()) }));
      const checkpoint = ledger.settlementsForSession(sessionId.toLowerCase()).find((item) => item.cumulativeAmount === "10000");
      assert.equal(checkpoint?.state, "confirmed");
      const checkpointSignature = await signVoucher(agent, { verifyingContract: vaultAddress }, { sessionId, cumulativeAmount: 10_000n });
      assert.equal((await settler.checkpoint(sessionId, 10_000n, checkpointSignature)).status, "already_checkpointed");

      assert.equal((await paid("/v1/address-summary", "fork-paid-04", 12_000n, `address=${owner.address}`)).status, 200);
      assert.equal((await paid("/v1/address-summary", "fork-paid-05", 14_000n, `address=${owner.address}`)).status, 200);
      assert.equal((await paid("/v1/contract-check", "fork-paid-06", 17_000n, `address=${vaultAddress}`)).status, 200);
      const requestId = `0x${"77".repeat(32)}` as Hex;
      const acceptedAt = BigInt(Math.floor(Date.now() / 1000));
      const expiresAt = acceptedAt + 300n;
      const closeRequest = { sessionId, merchant: merchant.address, finalCumulativeAmount: 17_000n, requestId, expiresAt };
      const closeSignature = await signCloseRequest(agent, vaultAddress, closeRequest);
      const closeResponse = await fetch(`${baseUrl}/v1/sessions/${sessionId}/close`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId,
          finalCumulativeAmount: "17000", expiresAt: Number(expiresAt), signature: closeSignature }) });
      assert.equal(closeResponse.status, 202, await closeResponse.clone().text());
      assert.deepEqual(await closeResponse.json(), { status: "closing" });
      assert.equal(ledger.getCloseRequest(sessionId.toLowerCase(), requestId.toLowerCase())?.signature, closeSignature);
      const finalSession = await readOnchainSession(client, config, sessionId);
      assert.equal(finalSession.session.redeemed, 17_000n);
      assert.equal(finalSession.session.status, 2);
      const ownerFree = await client.readContract({ address: vaultAddress, abi: settleLayerVaultAbi,
        functionName: "free", args: [owner.address] });
      assert.equal(ownerFree, 3_000n);
      const statusResponse = await fetch(`${baseUrl}/v1/sessions/${sessionId}`);
      const statusBody = await statusResponse.json() as { status: string; settlementTransactions: unknown[] };
      assert.equal(statusBody.status, "closed");
      assert.equal(JSON.stringify(statusBody).includes(closeSignature), false);
      assert.ok(statusBody.settlementTransactions.length >= 2);
      const settlementCount = statusBody.settlementTransactions.length;
      const replay = await fetch(`${baseUrl}/v1/sessions/${sessionId}/close`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId,
          finalCumulativeAmount: "17000", expiresAt: Number(expiresAt), signature: closeSignature }) });
      assert.equal(replay.status, 202);
      assert.deepEqual(await replay.json(), { status: "closing" });
      const statusAfterReplay = await (await fetch(`${baseUrl}/v1/sessions/${sessionId}`)).json() as { settlementTransactions: unknown[] };
      assert.equal(statusAfterReplay.settlementTransactions.length, settlementCount);
    } finally {
      if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
      ledger?.close();
      await rm(folder, { recursive: true, force: true });
    }
  });
