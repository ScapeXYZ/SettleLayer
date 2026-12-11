import type { Address } from "viem";
import type { OnchainMandate } from "@settlelayer/merchant/src/chain.js";
import { assertAnvilForkEndpoint, assertDisposableAnvilActors, assertOfficialLiveRpcEndpoint } from "@settlelayer/merchant/src/execution-safety.js";

export { assertAnvilForkEndpoint, assertDisposableAnvilActors };

export function assertExecutionMode(input: { mode: string | undefined; liveAuthorized: boolean; localForkAuthorized: boolean;
  rpcUrl: string; evidenceDir: string }): "live" | "anvil_fork" {
  const evidence = input.evidenceDir.toLowerCase().replace(/\\/g, "/");
  const rehearsalPath = evidence.split("/").includes("rehearsals");
  let endpoint: URL | undefined;
  try { endpoint = new URL(input.rpcUrl); } catch { /* handled as a rejected mode below */ }
  const loopback = endpoint !== undefined && ["127.0.0.1", "localhost", "[::1]", "::1"].includes(endpoint.hostname.toLowerCase());
  const exactForkEndpoint = endpoint?.protocol === "http:" && endpoint.hostname === "127.0.0.1" && !endpoint.username && !endpoint.password &&
    endpoint.pathname === "/" && !endpoint.search && !endpoint.hash;
  const local = input.mode === "anvil_fork" && input.localForkAuthorized && !input.liveAuthorized && exactForkEndpoint;
  if (local) {
    if (!rehearsalPath) throw new Error("fork_rehearsal_requires_isolated_evidence_directory");
    return "anvil_fork";
  }
  if (input.mode === "live") assertOfficialLiveRpcEndpoint(input.rpcUrl);
  if (input.mode !== "live" || !input.liveAuthorized || input.localForkAuthorized || loopback || rehearsalPath) {
    throw new Error("live_execution_requires_explicit_authorization_and_non_rehearsal_configuration");
  }
  return "live";
}

export function assertLiveActorsNotAnvilAccounts(accounts: readonly Address[], actors: readonly Address[]): void {
  const local = new Set(accounts.map((account) => account.toLowerCase()));
  if (actors.some((actor) => local.has(actor.toLowerCase()))) throw new Error("live_execution_rejects_disposable_anvil_account");
}

export function assertSessionOpeningPreflight(input: { mandate: OnchainMandate; owner: Address; agent: Address; merchant: Address;
  reservation: bigint; ownerFreeCollateral: bigint; now: bigint; serviceEnd: bigint; claimDeadline: bigint }): void {
  const { mandate } = input;
  if (mandate.owner === "0x0000000000000000000000000000000000000000") throw new Error("mandate_not_found");
  if (mandate.revoked) throw new Error("mandate_revoked");
  if (mandate.owner.toLowerCase() !== input.owner.toLowerCase() || mandate.agent.toLowerCase() !== input.agent.toLowerCase() ||
      mandate.merchant.toLowerCase() !== input.merchant.toLowerCase()) throw new Error("mandate_participant_identity_mismatch");
  if (mandate.expiresAt <= input.now) throw new Error("mandate_expired");
  if (mandate.limit - mandate.used < input.reservation) throw new Error("mandate_remaining_capacity_insufficient");
  if (mandate.perSessionCap < input.reservation) throw new Error("mandate_per_session_capacity_insufficient");
  if (input.ownerFreeCollateral < input.reservation) throw new Error("owner_collateral_insufficient");
  if (input.serviceEnd <= input.now || input.serviceEnd > mandate.expiresAt || input.claimDeadline <= input.serviceEnd ||
      input.claimDeadline > 0xffffffffffffffffn) throw new Error("session_deadline_invalid");
}

export async function simulateEstimateAndBroadcastSessionOpening<T>(input: { simulate: () => Promise<unknown>; estimate: () => Promise<bigint>;
  gasBalance: bigint; gasPrice: bigint; broadcast: (gas: bigint) => Promise<T> }): Promise<T> {
  await input.simulate();
  const gas = await input.estimate();
  if (input.gasBalance < gas * input.gasPrice * 120n / 100n) throw new Error("agent_native_gas_balance_insufficient");
  return input.broadcast(gas);
}
