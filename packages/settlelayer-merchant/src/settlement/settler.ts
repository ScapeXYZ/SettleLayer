import { readFile } from "node:fs/promises";
import { privateKeyToAccount } from "viem/accounts";
import {
  encodeFunctionData,
  hashTypedData,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  TransactionNotFoundError,
  toHex,
  type Address,
  type Hex,
} from "viem";
import {
  recoverVoucherSigner,
  voucherDomain,
  voucherTypes,
} from "@settlelayer/offchain";
import { aevumTestnet, assertAnvilForkEndpoint, assertDisposableAnvilActors } from "../chain.js";
import { settleLayerVaultAbi } from "@settlelayer/offchain";
import type { MerchantConfig } from "../config.js";
import { readOnchainSession, type AevumClient } from "../chain.js";
import type { MerchantLedger, PendingSettlement } from "../ledger.js";
import { withPersistentLock } from "../serialization.js";
import type { PersistentLockLease } from "../serialization.js";

type SettleResult = {
  status: "pending" | "confirmed" | "reverted" | "already_checkpointed" | "reservation_waiting_for_deadline" | "released" | "broadcast_disabled";
  sessionId: Hex;
  cumulativeAmount: string;
  close: boolean;
  txHash?: Hex;
  redeemed?: string;
  sessionStatus?: "open" | "closed";
  remainingReservation?: string;
  releaseMechanism?: string;
};

/** Only this module reads the separate merchant signer key file or signs transactions. */
export async function createSettler(config: MerchantConfig, client: AevumClient, ledger: MerchantLedger) {
  let startupForkIdentity;
  if (config.forkRehearsal) {
    startupForkIdentity = await assertAnvilForkEndpoint(config.rpcUrl);
    if (startupForkIdentity.chainId !== config.chainId) throw new Error("fork_config_chain_id_mismatch");
  }
  const keyContents = (await readFile(config.signerKeyPath, "utf8")).trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(keyContents)) throw new Error("merchant_signer_key_invalid");
  const account = privateKeyToAccount(keyContents as Hex);
  const address = account.address;
  if (config.forkRehearsal && startupForkIdentity) assertDisposableAnvilActors(startupForkIdentity, [address]);

  async function sessionVoucher(sessionId: Hex, cumulativeAmount: bigint, signature: Hex) {
    const { session } = await readOnchainSession(client, config, sessionId);
    if (!isAddressEqual(session.merchant, address)) throw new Error("settler_not_session_merchant");
    if (session.status !== 1) throw new Error("session_not_open");
    if (cumulativeAmount <= session.redeemed) return { session, outcome: "already_checkpointed" as const };
    if (cumulativeAmount > session.maxAmount) throw new Error("settlement_exceeds_reservation");
    const recovered = await recoverVoucherSigner({ verifyingContract: config.vaultAddress },
      { sessionId, cumulativeAmount }, signature);
    if (!isAddressEqual(recovered, session.agent)) throw new Error("settlement_voucher_signer_mismatch");
    return { session, outcome: "submit" as const };
  }

  async function processReceipt(item: PendingSettlement): Promise<SettleResult> {
    let receipt;
    try {
      receipt = await client.waitForTransactionReceipt({ hash: item.txHash as Hex, timeout: 10_000, pollingInterval: 1_000 });
    } catch {
      // Receipt absence or timeout is ambiguous; it is not recorded as a failed transaction.
      ledger.recordOperationalFailure("receipt_poll", item.sessionId, "receipt_not_confirmed");
      return { status: "pending", sessionId: item.sessionId as Hex, cumulativeAmount: item.cumulativeAmount.toString(), close: item.close, txHash: item.txHash as Hex };
    }
    if (receipt.status === "reverted") {
      item.state = "reverted";
      item.blockNumber = receipt.blockNumber;
      item.gasUsed = receipt.gasUsed;
      item.effectiveGasPrice = receipt.effectiveGasPrice;
      ledger.updateSettlement(item);
      ledger.recordOperationalFailure("settlement_revert", item.sessionId, "redemption_transaction_reverted");
      return { status: "reverted", sessionId: item.sessionId as Hex, cumulativeAmount: item.cumulativeAmount.toString(), close: item.close, txHash: item.txHash as Hex };
    }

    let eventOutcomeValid = false;
    if (item.kind === "release") {
      const events = parseEventLogs({ abi: settleLayerVaultAbi, logs: receipt.logs, eventName: "SessionClosed", strict: true });
      eventOutcomeValid = events.some((event) => {
        const args = event.args as Record<string, unknown>;
        return String(args.sessionId).toLowerCase() === item.sessionId.toLowerCase() && BigInt(args.reason as bigint) === 2n;
      });
    } else {
      const redeems = parseEventLogs({ abi: settleLayerVaultAbi, logs: receipt.logs, eventName: "Redeemed", strict: true });
      eventOutcomeValid = redeems.some((event) => {
        const args = event.args as Record<string, unknown>;
        return String(args.sessionId).toLowerCase() === item.sessionId.toLowerCase() &&
          BigInt(args.cumulativeAmount as bigint) === item.cumulativeAmount &&
          (item.previousRedeemed === null || BigInt(args.payment as bigint) === item.cumulativeAmount - item.previousRedeemed);
      });
      if (eventOutcomeValid && item.close) {
        const closed = parseEventLogs({ abi: settleLayerVaultAbi, logs: receipt.logs, eventName: "SessionClosed", strict: true });
        eventOutcomeValid = closed.some((event) => {
          const args = event.args as Record<string, unknown>;
          return String(args.sessionId).toLowerCase() === item.sessionId.toLowerCase() && BigInt(args.reason as bigint) === 1n;
        });
      }
    }
    item.state = "confirmed";
    item.blockNumber = receipt.blockNumber;
    item.gasUsed = receipt.gasUsed;
    item.effectiveGasPrice = receipt.effectiveGasPrice;
    const { session } = await readOnchainSession(client, config, item.sessionId as Hex, receipt.blockNumber);
    const stateOutcomeValid = item.kind === "release"
      ? session.status === 2 && item.previousRedeemed !== null && session.redeemed === item.previousRedeemed
      : session.redeemed >= item.cumulativeAmount && (!item.close || session.status === 2);
    item.outcomeValid = eventOutcomeValid && stateOutcomeValid;
    ledger.updateSettlement(item);
    if (!item.outcomeValid) ledger.recordOperationalFailure("settlement_receipt", item.sessionId, "confirmed_outcome_mismatch");
    ledger.updateObservedSession(item.sessionId, session.redeemed, session.status === 2);
    return { status: item.kind === "release" ? "released" : "confirmed", sessionId: item.sessionId as Hex,
      cumulativeAmount: item.cumulativeAmount.toString(), close: item.close, txHash: item.txHash as Hex,
      redeemed: session.redeemed.toString(), sessionStatus: session.status === 2 ? "closed" : "open",
      remainingReservation: session.status === 1 ? (session.maxAmount - session.redeemed).toString() : "0" };
  }

  function transactionData(item: Pick<PendingSettlement, "kind" | "sessionId" | "cumulativeAmount" | "close" | "signature">): Hex {
    return item.kind === "release"
      ? encodeFunctionData({ abi: settleLayerVaultAbi, functionName: "releaseUnused", args: [item.sessionId as Hex] })
      : encodeFunctionData({ abi: settleLayerVaultAbi, functionName: "redeem", args: [
          item.sessionId as Hex, item.cumulativeAmount, item.close, item.signature as Hex,
        ] });
  }

  async function recoverUnknownBroadcast(item: PendingSettlement, lease: PersistentLockLease): Promise<void> {
    let transactionNotFound = false;
    try {
      const known = await client.getTransaction({ hash: item.txHash as Hex });
      if (known) {
        item.state = "pending";
        ledger.updateSettlement(item);
        return;
      }
    } catch (error) {
      if (error instanceof TransactionNotFoundError) transactionNotFound = true;
      else {
        ledger.recordOperationalFailure("transaction_lookup", item.sessionId, "transaction_lookup_unavailable");
        return;
      }
    }
    if (!transactionNotFound) return;
    if (!config.broadcastEnabled || item.gasLimit === null || item.gasPrice === null) return;
    if (config.forkRehearsal) {
      const identity = await assertAnvilForkEndpoint(config.rpcUrl);
      const { session } = await readOnchainSession(client, config, item.sessionId as Hex);
      assertDisposableAnvilActors(identity, [address, session.owner, session.agent]);
    }
    const pendingNonce = await client.getTransactionCount({ address, blockTag: "pending" });
    if (BigInt(pendingNonce) > item.nonce) {
      ledger.recordOperationalFailure("nonce_reconciliation", item.sessionId, "nonce_consumed_transaction_unresolved");
      return;
    }
    lease.assertOwned();
    const serializedTransaction = await account.signTransaction({
      chain: aevumTestnet, to: config.vaultAddress, data: transactionData(item), value: 0n,
      chainId: 44005, nonce: Number(item.nonce), gas: item.gasLimit, gasPrice: item.gasPrice, type: "legacy",
    });
    if (keccak256(serializedTransaction).toLowerCase() !== item.txHash.toLowerCase()) {
      throw new Error("reconstructed_transaction_hash_mismatch");
    }
    try {
      lease.assertOwned();
      await client.sendRawTransaction({ serializedTransaction });
      item.state = "pending";
      ledger.updateSettlement(item);
    } catch {
      // A timeout or already-known response is ambiguous; the deterministic hash remains pending.
      ledger.recordOperationalFailure("rebroadcast", item.sessionId, "rebroadcast_response_ambiguous");
    }
  }

  async function submit(sessionId: Hex, cumulativeAmount: bigint, close: boolean, signature: Hex, kind: "redeem" | "release"): Promise<SettleResult> {
    return withPersistentLock(ledger, `nonce:${address.toLowerCase()}`, async (lease) => {
      const voucher = kind === "redeem" ? await sessionVoucher(sessionId, cumulativeAmount, signature) : null;
      let rehearsalActors: Address[] = voucher ? [address, voucher.session.owner, voucher.session.agent] : [address];
      let previousRedeemed = voucher?.session.redeemed ?? 0n;
      if (voucher?.outcome === "already_checkpointed") {
        ledger.updateObservedSession(sessionId.toLowerCase(), voucher.session.redeemed, false);
        return {
          status: "already_checkpointed", sessionId, cumulativeAmount: cumulativeAmount.toString(), close,
          redeemed: voucher.session.redeemed.toString(), sessionStatus: "open",
          remainingReservation: (voucher.session.maxAmount - voucher.session.redeemed).toString(),
          releaseMechanism: "releaseUnused is permissionless strictly after claimDeadline.",
        };
      }
      if (kind === "release") {
        const fresh = await readOnchainSession(client, config, sessionId);
        rehearsalActors = [address, fresh.session.owner, fresh.session.agent];
        previousRedeemed = fresh.session.redeemed;
        if (fresh.session.status !== 1) throw new Error("session_not_open");
        const block = await client.getBlock({ blockNumber: fresh.blockNumber });
        if (block.timestamp <= fresh.session.claimDeadline) throw new Error("release_before_claim_deadline");
      }
      if (!config.broadcastEnabled) {
        return { status: "broadcast_disabled", sessionId, cumulativeAmount: cumulativeAmount.toString(), close };
      }
      if (config.forkRehearsal) {
        const identity = await assertAnvilForkEndpoint(config.rpcUrl);
        assertDisposableAnvilActors(identity, rehearsalActors);
      }
      const id = keccak256(toHex(`${kind}:${sessionId.toLowerCase()}:${cumulativeAmount}:${close}`));
      const prior = ledger.getSettlementById(id);
      if (prior) {
        if (prior.state === "broadcast_unknown") await recoverUnknownBroadcast(prior, lease);
        lease.assertOwned();
        return processReceipt(prior);
      }
      const pendingIntent = { kind, sessionId, cumulativeAmount, close, signature } as const;
      const data = transactionData(pendingIntent);
      const nonce = await client.getTransactionCount({ address, blockTag: "pending" });
      const unresolved = ledger.pendingSettlements().find((item) => item.nonce >= BigInt(nonce));
      if (unresolved) {
        ledger.recordOperationalFailure("nonce_serialization", sessionId.toLowerCase(), "pending_nonce_unresolved");
        return { status: "pending", sessionId: unresolved.sessionId as Hex,
          cumulativeAmount: unresolved.cumulativeAmount.toString(), close: unresolved.close, txHash: unresolved.txHash as Hex };
      }
      const gasPrice = await client.getGasPrice();
      const gas = await client.estimateGas({ account, to: config.vaultAddress, data, value: 0n });
      lease.assertOwned();
      const serializedTransaction = await account.signTransaction({
        chain: aevumTestnet, to: config.vaultAddress, data, value: 0n,
        chainId: 44005, nonce, gas, gasPrice, type: "legacy",
      });
      const txHash = keccak256(serializedTransaction);
      const pending: PendingSettlement = {
        id, sessionId: sessionId.toLowerCase(), kind, cumulativeAmount, close, nonce: BigInt(nonce),
        previousRedeemed, outcomeValid: true, gasLimit: gas, gasPrice, txHash, signature, state: "broadcast_unknown",
        blockNumber: null, gasUsed: null, effectiveGasPrice: null,
      };
      // Persist the deterministic hash and intent before broadcast. Signed raw bytes stay in memory only.
      lease.assertOwned();
      ledger.addPendingSettlement(pending);
      try {
        lease.assertOwned();
        await client.sendRawTransaction({ serializedTransaction });
        pending.state = "pending";
        ledger.updateSettlement(pending);
      } catch {
        ledger.recordOperationalFailure("broadcast", sessionId.toLowerCase(), "broadcast_response_ambiguous");
        return { status: "pending", sessionId, cumulativeAmount: cumulativeAmount.toString(), close, txHash };
      }
      return processReceipt(pending);
    });
  }

  return {
    address,

    async checkpoint(sessionId: Hex, cumulativeAmount: bigint, signature: Hex): Promise<SettleResult> {
      const { session, outcome } = await sessionVoucher(sessionId, cumulativeAmount, signature);
      if (outcome === "already_checkpointed") {
        return {
          status: "already_checkpointed", sessionId, cumulativeAmount: cumulativeAmount.toString(), close: false,
          redeemed: session.redeemed.toString(), sessionStatus: "open",
          remainingReservation: (session.maxAmount - session.redeemed).toString(),
          releaseMechanism: "releaseUnused is permissionless strictly after claimDeadline.",
        };
      }
      const digest = hashTypedData({ domain: voucherDomain({ verifyingContract: config.vaultAddress }), types: voucherTypes,
        primaryType: "Voucher", message: { sessionId, cumulativeAmount } });
      if (digest.length !== 66) throw new Error("voucher_digest_invalid");
      return submit(sessionId, cumulativeAmount, false, signature, "redeem");
    },

    async closeHighest(sessionId: Hex): Promise<SettleResult> {
      const stored = ledger.getSession(sessionId.toLowerCase());
      if (!stored) throw new Error("session_not_registered");
      const requests = ledger.requestsForSession(sessionId.toLowerCase()).sort((a, b) =>
        a.cumulativeAmount < b.cumulativeAmount ? -1 : a.cumulativeAmount > b.cumulativeAmount ? 1 : 0);
      const highest = requests.at(-1);
      const { session, blockNumber } = await readOnchainSession(client, config, sessionId);
      if (session.status !== 1) {
        ledger.updateObservedSession(sessionId.toLowerCase(), session.redeemed, session.status === 2);
        return { status: "already_checkpointed", sessionId, cumulativeAmount: session.redeemed.toString(), close: true,
          redeemed: session.redeemed.toString(), sessionStatus: "closed", remainingReservation: "0" };
      }
      const block = await client.getBlock({ blockNumber });
      if (block.timestamp <= session.claimDeadline && highest && highest.cumulativeAmount > session.redeemed) {
        return submit(sessionId, highest.cumulativeAmount, true, highest.signature as Hex, "redeem");
      }
      if (block.timestamp > session.claimDeadline) {
        return submit(sessionId, session.redeemed, false, "0x" as Hex, "release");
      }
      ledger.updateObservedSession(sessionId.toLowerCase(), session.redeemed, false);
      ledger.updateLifecycle(sessionId.toLowerCase(), "closed_offchain");
      return { status: "reservation_waiting_for_deadline", sessionId, cumulativeAmount: session.redeemed.toString(), close: true,
        redeemed: session.redeemed.toString(), sessionStatus: "open", remainingReservation: (session.maxAmount - session.redeemed).toString(),
        releaseMechanism: "No equal-cumulative redeem is submitted. Anyone may call releaseUnused strictly after claimDeadline." };
    },

    async reconcile(): Promise<void> {
      for (const pending of ledger.pendingSettlements()) {
        try {
          await withPersistentLock(ledger, `nonce:${address.toLowerCase()}`, async (lease) => {
            if (pending.state === "broadcast_unknown") await recoverUnknownBroadcast(pending, lease);
            lease.assertOwned();
            await processReceipt(pending);
          });
        } catch {
          ledger.recordOperationalFailure("settlement_reconciliation", pending.sessionId, "settlement_reconciliation_failed");
        }
      }
      for (const stored of ledger.allSessions()) {
        if (stored.lifecycleState === "closed") continue;
        try { await withPersistentLock(ledger, stored.sessionId, async (lease) => {
          const { session, blockNumber } = await readOnchainSession(client, config, stored.sessionId as Hex);
          if (session.status !== 1) {
            ledger.updateObservedSession(stored.sessionId, session.redeemed, session.status === 2);
            return;
          }
          if (session.serviceEnd !== stored.serviceEnd || session.claimDeadline > stored.claimDeadline) {
            ledger.recordOperationalFailure("session_reconciliation", stored.sessionId, "onchain_session_time_mismatch");
            return;
          }
          const block = await client.getBlock({ blockNumber });
          if (session.claimDeadline < stored.claimDeadline) {
            lease.assertOwned();
            ledger.saveSession({ ...stored, claimDeadline: session.claimDeadline, redeemedOnchain: session.redeemed });
          }
          if (block.timestamp > session.claimDeadline) {
            lease.assertOwned();
            await this.closeHighest(stored.sessionId as Hex);
            return;
          }
          if (stored.lifecycleState === "closed_offchain") return;
          const closeDue = block.timestamp >= session.serviceEnd || session.claimDeadline - block.timestamp < 300n ||
            stored.lifecycleState === "closing";
          if (closeDue) {
            lease.assertOwned();
            ledger.updateLifecycle(stored.sessionId, "closing");
            await this.closeHighest(stored.sessionId as Hex);
            return;
          }
          if (stored.highestAccepted <= session.redeemed ||
              stored.highestAccepted / config.checkpointAmount <= session.redeemed / config.checkpointAmount) return;
          const highest = ledger.requestsForSession(stored.sessionId)
            .filter((request) => request.cumulativeAmount === stored.highestAccepted)[0];
          if (highest) {
            lease.assertOwned();
            await this.checkpoint(stored.sessionId as Hex, highest.cumulativeAmount, highest.signature as Hex);
          }
        }); } catch {
          ledger.recordOperationalFailure("session_reconciliation", stored.sessionId, "session_reconciliation_failed");
        }
      }
    },
  };
}
