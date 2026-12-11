import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";
import { TransactionNotFoundError } from "viem";
import { signVoucher } from "@settlelayer/offchain";
import type { MerchantConfig } from "../src/config.js";
import type { AevumClient } from "../src/chain.js";
import { MerchantLedger } from "../src/ledger.js";
import { createSettler } from "../src/settlement/settler.js";

test("equal highest/on-chain cumulative is recorded without invalid close; reservation waits for deadline", async () => {
  const folder = await mkdtemp(join(tmpdir(), "settlelayer-settlement-"));
  try {
    const agent = privateKeyToAccount(generatePrivateKey());
    const keyPath = join(folder, "signer.key");
    await writeFile(keyPath, generatePrivateKey(), { mode: 0o600 });
    const signerKey = await readFile(keyPath, "utf8");
    const signer = privateKeyToAccount(signerKey.trim() as Hex);
    const sessionId = `0x${"de".repeat(32)}` as Hex;
    const mandateId = `0x${"ef".repeat(32)}` as Hex;
    const vaultAddress = "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13" as Address;
    const deadline = 1_800_000_900n;
    const session = {
      owner: agent.address, agent: agent.address, merchant: signer.address, mandateId,
      maxAmount: 20_000n, redeemed: 10_000n, serviceEnd: 1_800_000_000n,
      claimWindow: 900n, claimDeadline: deadline, status: 1, terminated: false,
    };
    const fakeClient = {
      getBlockNumber: async () => 5_300_000n,
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ number: blockNumber, timestamp: 1_700_000_000n, hash: `0x${"11".repeat(32)}` as Hex }),
      readContract: async () => session,
      sendRawTransaction: async () => { throw new Error("transaction_must_not_be_sent"); },
    } as unknown as AevumClient;
    const config: MerchantConfig = {
      chainId: 44005, rpcUrl: "https://rpc-test.qday.info", vaultAddress,
      tokenAddress: "0x456569838f1d43009A91ebA4263147Afd7233483", tokenDecimals: 6,
      signerKeyPath: keyPath, databasePath: ":memory:", rpcTimeoutMs: 1000, requestBodyLimitBytes: 32768,
      firstAevumBlock: 5_000_000n, checkpointAmount: 10_000n, expectedRuntimeCodeHash: `0x${"00".repeat(32)}`,
      broadcastEnabled: false,
    };
    const ledger = new MerchantLedger(new DatabaseSync(":memory:"));
    ledger.saveSession({
      sessionId: sessionId.toLowerCase(), owner: session.owner, agent: session.agent, merchant: session.merchant,
      mandateId, maxAmount: session.maxAmount, redeemedOnchain: session.redeemed,
      highestAccepted: session.redeemed, status: "open", lifecycleState: "open", serviceEnd: session.serviceEnd,
      claimDeadline: deadline, registeredBlock: 5_300_000n,
    });
    const signature = await signVoucher(agent, { verifyingContract: vaultAddress }, { sessionId, cumulativeAmount: 10_000n });
    ledger.acceptRequest({
      sessionId: sessionId.toLowerCase(), requestId: "checkpointed", endpoint: "/v1/intelligence/address-summary",
      bindingHash: "0x01", parametersJson: "{}", cumulativeAmount: 10_000n, signature,
      digest: "0x02", responseJson: "{}",
    }, 10_000n);
    const settler = await createSettler(config, fakeClient, ledger);
    assert.equal(settler.address.toLowerCase(), signer.address.toLowerCase());

    const checkpoint = await settler.checkpoint(sessionId, 10_000n, signature);
    assert.equal(checkpoint.status, "already_checkpointed");
    assert.equal(checkpoint.remainingReservation, "10000");

    const closing = await settler.closeHighest(sessionId);
    assert.equal(closing.status, "reservation_waiting_for_deadline");
    assert.equal(closing.remainingReservation, "10000");
    assert.match(closing.releaseMechanism ?? "", /releaseUnused.*strictly after claimDeadline/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("checkpoint threshold above reservation does not suppress forced close inside the deadline margin", async () => {
  const folder = await mkdtemp(join(tmpdir(), "settlelayer-forced-close-margin-"));
  try {
    const owner = privateKeyToAccount(generatePrivateKey());
    const agent = privateKeyToAccount(generatePrivateKey());
    const merchantKey = generatePrivateKey();
    const merchant = privateKeyToAccount(merchantKey);
    const keyPath = join(folder, "merchant.key");
    await writeFile(keyPath, merchantKey, { mode: 0o600 });
    const sessionId = `0x${"91".repeat(32)}` as Hex;
    const mandateId = `0x${"92".repeat(32)}` as Hex;
    const vaultAddress = "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13" as Address;
    const claimDeadline = 1_800_000_900n;
    const now = claimDeadline - 299n;
    const session = { owner: owner.address, agent: agent.address, merchant: merchant.address, mandateId,
      maxAmount: 20_000n, redeemed: 0n, serviceEnd: 1_800_000_000n, claimWindow: 900n,
      claimDeadline, status: 1, terminated: false };
    const fakeClient = {
      getBlockNumber: async () => 5_300_000n,
      getBlock: async () => ({ number: 5_300_000n, timestamp: now, hash: `0x${"93".repeat(32)}` as Hex }),
      readContract: async () => session,
    } as unknown as AevumClient;
    const config: MerchantConfig = { chainId: 44005, rpcUrl: "https://rpc-test.qday.info", vaultAddress,
      tokenAddress: "0x456569838f1d43009A91ebA4263147Afd7233483", tokenDecimals: 6,
      signerKeyPath: keyPath, databasePath: ":memory:", rpcTimeoutMs: 1000, requestBodyLimitBytes: 32768,
      firstAevumBlock: 5_000_000n, checkpointAmount: 20_001n, expectedRuntimeCodeHash: `0x${"00".repeat(32)}`,
      broadcastEnabled: false };
    const ledger = new MerchantLedger(new DatabaseSync(":memory:"));
    ledger.saveSession({ sessionId: sessionId.toLowerCase(), owner: owner.address, agent: agent.address, merchant: merchant.address,
      mandateId, maxAmount: 20_000n, redeemedOnchain: 0n, highestAccepted: 10_000n, status: "open", lifecycleState: "open",
      serviceEnd: session.serviceEnd, claimDeadline, registeredBlock: 5_300_000n });
    const signature = await signVoucher(agent, { verifyingContract: vaultAddress }, { sessionId, cumulativeAmount: 10_000n });
    ledger.acceptRequest({ sessionId: sessionId.toLowerCase(), requestId: "near-deadline", endpoint: "/v1/address-summary",
      bindingHash: "0x01", parametersJson: "{}", cumulativeAmount: 10_000n, signature, digest: "0x02", responseJson: "{}" }, 0n);
    const settler = await createSettler(config, fakeClient, ledger);
    await settler.reconcile();
    assert.equal(config.checkpointAmount > session.maxAmount, true);
    assert.equal(ledger.getSession(sessionId.toLowerCase())?.lifecycleState, "closing",
      "the forced-close margin must activate even though the ordinary checkpoint threshold is above the reservation");
    assert.equal(ledger.settlementsForSession(sessionId.toLowerCase()).length, 0,
      "broadcast-disabled fixture must not emit or persist a transaction");
    ledger.close();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("restart reconciliation records a session closed on chain", async () => {
  const folder = await mkdtemp(join(tmpdir(), "settlelayer-reconcile-"));
  try {
    const owner = privateKeyToAccount(generatePrivateKey());
    const agent = privateKeyToAccount(generatePrivateKey());
    const signerKey = generatePrivateKey();
    const signer = privateKeyToAccount(signerKey);
    const keyPath = join(folder, "signer.key");
    await writeFile(keyPath, signerKey, { mode: 0o600 });
    const sessionId = `0x${"cc".repeat(32)}` as Hex;
    const mandateId = `0x${"dd".repeat(32)}` as Hex;
    const session = {
      owner: owner.address, agent: agent.address, merchant: signer.address, mandateId,
      maxAmount: 20_000n, redeemed: 14_000n, serviceEnd: 1_800_000_000n,
      claimWindow: 900n, claimDeadline: 1_800_000_900n, status: 2, terminated: false,
    };
    const client = {
      getBlockNumber: async () => 5_300_000n,
      readContract: async () => session,
    } as unknown as AevumClient;
    const config: MerchantConfig = {
      chainId: 44005, rpcUrl: "https://rpc-test.qday.info",
      vaultAddress: "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13",
      tokenAddress: "0x456569838f1d43009A91ebA4263147Afd7233483", tokenDecimals: 6,
      signerKeyPath: keyPath, databasePath: ":memory:", rpcTimeoutMs: 1000, requestBodyLimitBytes: 32768,
      firstAevumBlock: 5_000_000n, checkpointAmount: 10_000n,
      expectedRuntimeCodeHash: `0x${"00".repeat(32)}`, broadcastEnabled: false,
    };
    const ledger = new MerchantLedger(new DatabaseSync(":memory:"));
    ledger.saveSession({
      sessionId: sessionId.toLowerCase(), owner: owner.address, agent: agent.address, merchant: signer.address,
      mandateId, maxAmount: session.maxAmount, redeemedOnchain: 0n, highestAccepted: 14_000n,
      status: "open", lifecycleState: "open", serviceEnd: session.serviceEnd,
      claimDeadline: session.claimDeadline, registeredBlock: 5_300_000n,
    });
    const settler = await createSettler(config, client, ledger);
    await settler.reconcile();
    const recovered = ledger.getSession(sessionId.toLowerCase());
    assert.equal(recovered?.status, "closed");
    assert.equal(recovered?.redeemedOnchain, 14_000n);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("restart rebuilds only the original deterministic transaction and keeps receipt outcome pending", async () => {
  const folder = await mkdtemp(join(tmpdir(), "settlelayer-broadcast-recovery-"));
  try {
    const owner = privateKeyToAccount(generatePrivateKey());
    const agent = privateKeyToAccount(generatePrivateKey());
    const signerKey = generatePrivateKey();
    const signer = privateKeyToAccount(signerKey);
    const keyPath = join(folder, "signer.key");
    await writeFile(keyPath, signerKey, { mode: 0o600 });
    const sessionId = `0x${"bc".repeat(32)}` as Hex;
    const mandateId = `0x${"cd".repeat(32)}` as Hex;
    const vaultAddress = "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13" as Address;
    const session = {
      owner: owner.address, agent: agent.address, merchant: signer.address, mandateId,
      maxAmount: 20_000n, redeemed: 0n, serviceEnd: 1_800_000_000n,
      claimWindow: 900n, claimDeadline: 1_800_000_900n, status: 1, terminated: false,
    };
    const sentHashes: Hex[] = [];
    let failFirstSend = true;
    const client = {
      getBlockNumber: async () => 5_300_000n,
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ number: blockNumber, timestamp: 1_700_000_000n, hash: `0x${"11".repeat(32)}` as Hex }),
      readContract: async () => session,
      getTransactionCount: async () => 0,
      getGasPrice: async () => 7n,
      estimateGas: async () => 100_000n,
      getTransaction: async ({ hash }: { hash: Hex }) => { throw new TransactionNotFoundError({ hash }); },
      sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
        const { keccak256 } = await import("viem");
        const hash = keccak256(serializedTransaction);
        sentHashes.push(hash);
        if (failFirstSend) { failFirstSend = false; throw new Error("provider_timeout"); }
        return hash;
      },
      waitForTransactionReceipt: async () => { throw new Error("receipt_not_yet_visible"); },
    } as unknown as AevumClient;
    const config: MerchantConfig = {
      chainId: 44005, rpcUrl: "https://rpc-test.qday.info", vaultAddress,
      tokenAddress: "0x456569838f1d43009A91ebA4263147Afd7233483", tokenDecimals: 6,
      signerKeyPath: keyPath, databasePath: ":memory:", rpcTimeoutMs: 1000, requestBodyLimitBytes: 32768,
      firstAevumBlock: 5_000_000n, checkpointAmount: 10_000n,
      expectedRuntimeCodeHash: `0x${"00".repeat(32)}`, broadcastEnabled: true,
    };
    const ledger = new MerchantLedger(new DatabaseSync(":memory:"));
    ledger.saveSession({
      sessionId: sessionId.toLowerCase(), owner: owner.address, agent: agent.address, merchant: signer.address,
      mandateId, maxAmount: 20_000n, redeemedOnchain: 0n, highestAccepted: 2_000n,
      status: "open", lifecycleState: "open", serviceEnd: session.serviceEnd,
      claimDeadline: session.claimDeadline, registeredBlock: 5_300_000n,
    });
    const signature = await signVoucher(agent, { verifyingContract: vaultAddress }, { sessionId, cumulativeAmount: 2_000n });
    ledger.acceptRequest({
      sessionId: sessionId.toLowerCase(), requestId: "pending-close", endpoint: "/v1/intelligence/address-summary",
      bindingHash: "0x03", parametersJson: "{}", cumulativeAmount: 2_000n, signature,
      digest: "0x04", responseJson: "{}",
    }, 0n);
    const initialSettler = await createSettler(config, client, ledger);
    assert.equal((await initialSettler.closeHighest(sessionId)).status, "pending");
    const stored = ledger.pendingSettlements()[0];
    assert.equal(stored.state, "broadcast_unknown");
    assert.equal(stored.gasLimit, 100_000n);
    assert.equal(stored.gasPrice, 7n);

    const restartedSettler = await createSettler(config, client, ledger);
    await restartedSettler.reconcile();
    const reconciled = ledger.pendingSettlements()[0];
    assert.equal(reconciled.state, "pending");
    assert.equal(sentHashes.length, 2);
    assert.equal(sentHashes[0], stored.txHash);
    assert.equal(sentHashes[1], stored.txHash);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("confirmed reverted redemption records receipt gas loss without treating timeout as failure", async () => {
  const folder = await mkdtemp(join(tmpdir(), "settlelayer-reverted-redemption-"));
  try {
    const owner = privateKeyToAccount(generatePrivateKey());
    const agent = privateKeyToAccount(generatePrivateKey());
    const signerKey = generatePrivateKey();
    const signer = privateKeyToAccount(signerKey);
    const keyPath = join(folder, "signer.key");
    await writeFile(keyPath, signerKey, { mode: 0o600 });
    const sessionId = `0x${"a1".repeat(32)}` as Hex;
    const mandateId = `0x${"a2".repeat(32)}` as Hex;
    const vaultAddress = "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13" as Address;
    const session = { owner: owner.address, agent: agent.address, merchant: signer.address, mandateId,
      maxAmount: 20_000n, redeemed: 0n, serviceEnd: 1_800_000_000n, claimWindow: 900n,
      claimDeadline: 1_800_000_900n, status: 1, terminated: false };
    const client = {
      getBlockNumber: async () => 5_300_000n,
      readContract: async () => session,
      getTransactionCount: async () => 0,
      getGasPrice: async () => 5n,
      estimateGas: async () => 90_000n,
      sendRawTransaction: async () => `0x${"a3".repeat(32)}`,
      waitForTransactionReceipt: async () => ({ status: "reverted", blockNumber: 5_300_001n,
        gasUsed: 21_000n, effectiveGasPrice: 5n, logs: [], transactionHash: `0x${"a3".repeat(32)}` }),
    } as unknown as AevumClient;
    const config: MerchantConfig = { chainId: 44005, rpcUrl: "https://rpc-test.qday.info", vaultAddress,
      tokenAddress: "0x456569838f1d43009A91ebA4263147Afd7233483", tokenDecimals: 6,
      signerKeyPath: keyPath, databasePath: ":memory:", rpcTimeoutMs: 1000, requestBodyLimitBytes: 32768,
      firstAevumBlock: 5_000_000n, checkpointAmount: 10_000n,
      expectedRuntimeCodeHash: `0x${"00".repeat(32)}`, broadcastEnabled: true };
    const ledger = new MerchantLedger(new DatabaseSync(":memory:"));
    ledger.saveSession({ sessionId: sessionId.toLowerCase(), owner: owner.address, agent: agent.address,
      merchant: signer.address, mandateId, maxAmount: 20_000n, redeemedOnchain: 0n, highestAccepted: 0n,
      status: "open", lifecycleState: "open", serviceEnd: session.serviceEnd,
      claimDeadline: session.claimDeadline, registeredBlock: 5_300_000n });
    const signature = await signVoucher(agent, { verifyingContract: vaultAddress }, { sessionId, cumulativeAmount: 2_000n });
    const settler = await createSettler(config, client, ledger);
    const result = await settler.checkpoint(sessionId, 2_000n, signature);
    assert.equal(result.status, "reverted");
    const record = ledger.settlementsForSession(sessionId.toLowerCase())[0];
    assert.equal(record.state, "reverted");
    assert.equal(record.gasLossWei, "105000");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
