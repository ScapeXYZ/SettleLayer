import type { Address } from "viem";

export const EXPECTED_AEVUM_FORK_URL = "https://rpc-test.qday.info";
export const EXPECTED_AEVUM_FORK_BLOCK = 5_224_939n;
export const EXPECTED_AEVUM_VAULT_ADDRESS = "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13";
export const EXPECTED_TUSD8_ADDRESS = "0x456569838f1d43009A91ebA4263147Afd7233483";
export const EXPECTED_AEVUM_VAULT_RUNTIME_HASH = "0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214";

/** Rejects anything except the canonical public live RPC URL. */
export function assertOfficialLiveRpcEndpoint(rpcUrl: string): void {
  let endpoint: URL;
  try { endpoint = new URL(rpcUrl); } catch { throw new Error("live_rpc_url_invalid"); }
  if (rpcUrl !== EXPECTED_AEVUM_FORK_URL || endpoint.protocol !== "https:" || endpoint.hostname !== "rpc-test.qday.info" ||
      endpoint.port || endpoint.username || endpoint.password || endpoint.pathname !== "/" || endpoint.search || endpoint.hash) {
    throw new Error("live_rpc_must_be_exact_official_https_endpoint");
  }
}

export function assertExpectedLiveDeployment(input: { vault: Address; token: Address; runtimeHash: string }): void {
  if (input.vault.toLowerCase() !== EXPECTED_AEVUM_VAULT_ADDRESS.toLowerCase()) throw new Error("live_vault_address_mismatch");
  if (input.token.toLowerCase() !== EXPECTED_TUSD8_ADDRESS.toLowerCase()) throw new Error("live_token_address_mismatch");
  if (input.runtimeHash.toLowerCase() !== EXPECTED_AEVUM_VAULT_RUNTIME_HASH) throw new Error("live_vault_runtime_hash_configuration_mismatch");
}

/** Fetch implementation for viem transports; default fetch keeps TLS verification on. */
export const fetchNoRpcRedirects: typeof fetch = async (input, init) => {
  const response = await fetch(input, { ...init, redirect: "error" });
  if (response.status >= 300 && response.status < 400) throw new Error("rpc_redirect_rejected");
  return response;
};

export interface AnvilForkIdentity { chainId: 44005; forkUrl: string; forkBlockNumber: bigint; accounts: Address[] }

/** Proves the endpoint is a loopback Anvil process that is actually forking Aevum. */
export async function assertAnvilForkEndpoint(rpcUrl: string, fetchImpl: typeof fetch = fetch): Promise<AnvilForkIdentity> {
  let endpoint: URL;
  try { endpoint = new URL(rpcUrl); } catch { throw new Error("fork_rpc_url_invalid"); }
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || endpoint.username || endpoint.password || endpoint.pathname !== "/" || endpoint.search || endpoint.hash) {
    throw new Error("fork_rpc_must_be_exact_127_0_0_1_http_endpoint");
  }
  let id = 0;
  const rpc = async (method: string): Promise<unknown> => {
    const response = await fetchImpl(endpoint, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: [] }) });
    const payload = await response.json() as { result?: unknown; error?: unknown };
    if (!response.ok || payload.error || payload.result === undefined) throw new Error(`fork_rpc_${method}_failed`);
    return payload.result;
  };
  const chainValue = await rpc("eth_chainId");
  if (typeof chainValue !== "string" || Number(BigInt(chainValue)) !== 44005) throw new Error("fork_chain_id_mismatch_expected_44005");
  const [accountsValue, infoValue] = await Promise.all([rpc("eth_accounts"), rpc("anvil_nodeInfo")]);
  if (!Array.isArray(accountsValue) || !accountsValue.every((a) => typeof a === "string" && /^0x[\da-fA-F]{40}$/.test(a))) {
    throw new Error("fork_anvil_accounts_unavailable");
  }
  if (typeof infoValue !== "object" || infoValue === null) throw new Error("fork_anvil_node_info_unavailable");
  const info = infoValue as { environment?: { chainId?: unknown }; forkConfig?: { forkUrl?: unknown; forkBlockNumber?: unknown } };
  const forkUrl = info.forkConfig?.forkUrl;
  const forkBlock = info.forkConfig?.forkBlockNumber;
  if (Number(info.environment?.chainId) !== 44005 ||
      !(typeof forkBlock === "number" && Number.isSafeInteger(forkBlock) && forkBlock > 0) &&
      !(typeof forkBlock === "string" && /^(?:0x[\da-fA-F]+|[1-9]\d*)$/.test(forkBlock) && BigInt(forkBlock) > 0n)) {
    throw new Error("endpoint_is_not_anvil_forked_from_chain_44005");
  }
  if (forkUrl !== EXPECTED_AEVUM_FORK_URL) throw new Error("anvil_fork_upstream_mismatch_expected_aevum_rpc");
  const forkBlockNumber = BigInt(forkBlock);
  if (forkBlockNumber !== EXPECTED_AEVUM_FORK_BLOCK) throw new Error("anvil_fork_block_mismatch_expected_5224939");
  return { chainId: 44005, forkUrl, forkBlockNumber, accounts: accountsValue as Address[] };
}

export function assertDisposableAnvilActors(identity: AnvilForkIdentity, addresses: readonly Address[]): void {
  const accounts = new Set(identity.accounts.map((account) => account.toLowerCase()));
  if (new Set(addresses.map((address) => address.toLowerCase())).size !== addresses.length ||
      addresses.some((address) => !accounts.has(address.toLowerCase()))) throw new Error("rehearsal_actor_not_distinct_anvil_disposable_account");
}
