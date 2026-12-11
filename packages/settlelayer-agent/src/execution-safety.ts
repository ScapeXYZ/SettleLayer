import type { Address } from "viem";
import { assertAnvilForkEndpoint, assertDisposableAnvilActors } from "@settlelayer/merchant/src/execution-safety.js";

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
  if (input.mode !== "live" || !input.liveAuthorized || input.localForkAuthorized || loopback || rehearsalPath) {
    throw new Error("live_execution_requires_explicit_authorization_and_non_rehearsal_configuration");
  }
  return "live";
}

export function assertLiveActorsNotAnvilAccounts(accounts: readonly Address[], actors: readonly Address[]): void {
  const local = new Set(accounts.map((account) => account.toLowerCase()));
  if (actors.some((actor) => local.has(actor.toLowerCase()))) throw new Error("live_execution_rejects_disposable_anvil_account");
}
