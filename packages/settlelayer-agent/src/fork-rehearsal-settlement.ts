import assert from "node:assert/strict";
import { encodeFunctionData, parseEventLogs, type Address, type Hex } from "viem";
import { settleLayerVaultAbi } from "@settlelayer/offchain";
import { assertAnvilForkEndpoint, assertDisposableAnvilActors, readOnchainSession, type AevumClient } from "@settlelayer/merchant/src/chain.js";
import type { MerchantConfig } from "@settlelayer/merchant/src/config.js";

export type RehearsalAnvilRequest = (method: string, params?: unknown[]) => Promise<unknown>;

/** Close a fully checkpointed rehearsal session only after its claim deadline, then reconcile on the local fork. */
export async function settleFullyRedeemedRehearsalClose(input: {
  client: AevumClient;
  config: MerchantConfig;
  rpcUrl: string;
  sessionId: Hex;
  cumulativeAmount: bigint;
  owner: Address;
  agent: Address;
  merchant: Address;
  anvil: RehearsalAnvilRequest;
  releaseAs: () => Promise<Hex>;
  reconcile: () => Promise<void>;
}): Promise<{ status: "already_closed" | "not_fully_redeemed" | "settled" | "pending"; redeemed: bigint; released: bigint; remainingReserved: bigint;
  releaseTransactionHash?: Hex; claimDeadline?: bigint; releaseTimestamp?: bigint }> {
  const identity = await assertAnvilForkEndpoint(input.rpcUrl);
  assertDisposableAnvilActors(identity, [input.owner, input.agent, input.merchant]);
  const current = (await readOnchainSession(input.client, input.config, input.sessionId)).session;
  if (current.status === 2) return { status: "already_closed", redeemed: current.redeemed, released: 0n, remainingReserved: 0n };
  if (current.status !== 1 || current.redeemed !== input.cumulativeAmount) {
    return { status: "not_fully_redeemed", redeemed: current.redeemed, released: 0n, remainingReserved: current.maxAmount - current.redeemed };
  }

  const latest = await input.client.getBlock({ blockTag: "latest" });
  if (latest.timestamp <= current.claimDeadline) {
    const releaseAt = current.claimDeadline + 1n;
    await input.anvil("anvil_setNextBlockTimestamp", [`0x${releaseAt.toString(16)}`]);
    await input.anvil("evm_mine");
  }
  const beforeRelease = await readOnchainSession(input.client, input.config, input.sessionId);
  const freeBefore = await input.client.readContract({ address: input.config.vaultAddress, abi: settleLayerVaultAbi,
    functionName: "free", args: [input.owner] });
  const releaseHash = await input.releaseAs();
  const releaseReceipt = await input.client.waitForTransactionReceipt({ hash: releaseHash });
  if (releaseReceipt.status !== "success") return { status: "pending", redeemed: beforeRelease.session.redeemed,
    released: 0n, remainingReserved: beforeRelease.session.maxAmount - beforeRelease.session.redeemed };
  const releaseTransaction = await input.client.getTransaction({ hash: releaseHash });
  assert(releaseTransaction.to?.toLowerCase() === input.config.vaultAddress.toLowerCase() &&
    releaseTransaction.input.toLowerCase() === encodeFunctionData({ abi: settleLayerVaultAbi, functionName: "releaseUnused", args: [input.sessionId] }).toLowerCase(),
  "fork release transaction must call permissionless releaseUnused");
  const closedEvents = parseEventLogs({ abi: settleLayerVaultAbi, logs: releaseReceipt.logs, eventName: "SessionClosed", strict: true });
  const closeEvent = closedEvents.find((event) => event.args.sessionId.toLowerCase() === input.sessionId.toLowerCase() && event.args.reason === 2);
  if (!closeEvent) throw new Error("fork_release_event_missing");
  await input.reconcile();
  const after = (await readOnchainSession(input.client, input.config, input.sessionId)).session;
  const freeAfter = await input.client.readContract({ address: input.config.vaultAddress, abi: settleLayerVaultAbi,
    functionName: "free", args: [input.owner] });
  const releaseBlock = await input.client.getBlock({ blockNumber: releaseReceipt.blockNumber });
  const released = closeEvent.args.unusedReturned;
  const remainingReserved = after.status === 2 ? 0n : after.maxAmount - after.redeemed;
  if (after.status !== 2 || after.redeemed !== input.cumulativeAmount || beforeRelease.session.maxAmount !== input.cumulativeAmount + released ||
      remainingReserved !== 0n || BigInt(freeAfter) - BigInt(freeBefore) !== released || releaseBlock.timestamp <= current.claimDeadline) {
    throw new Error("fork_release_accounting_mismatch");
  }
  return { status: "settled", redeemed: after.redeemed, released, remainingReserved, releaseTransactionHash: releaseHash,
    claimDeadline: current.claimDeadline, releaseTimestamp: releaseBlock.timestamp };
}
