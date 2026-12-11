import { createPublicClient, createWalletClient, custom, defineChain, http, keccak256, type Abi, type Address, type Hex } from "viem";
import { erc20Abi, TUSD8_ADDRESS, TUSD8_DECIMALS } from "../../../packages/aevum/src/contracts";
import { settleLayerVaultAbi } from "../../../packages/settlelayer-offchain/src/generated/settleLayerVaultAbi";

export const RPC_URL = "https://rpc-test.qday.info";
export const EXPLORER_URL = "https://explorer-test.qday.info";
export const CHAIN_ID = 44005;
export const TOKEN_ADDRESS = TUSD8_ADDRESS;
export const TOKEN_DECIMALS = TUSD8_DECIMALS;
export const VAULT_ADDRESS = "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13" as Address;
export const EXPECTED_RUNTIME_HASH = "0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214" as Hex;
export const chain = defineChain({
  id: CHAIN_ID,
  name: "Aevum Testnet",
  nativeCurrency: { name: "Test QDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "Aevum Explorer", url: EXPLORER_URL } },
  testnet: true,
});

const noRedirectFetch: typeof fetch = async (input, init) => fetch(input, { ...init, redirect: "error" });
export const publicClient = createPublicClient({
  chain,
  cacheTime: 0,
  // Aevum’s official RPC is not browser-CORS enabled; browser reads use the
  // same-origin route, which permits only bounded read methods. Server reads
  // continue directly to the configured official RPC.
  transport: http(typeof window === "undefined" ? RPC_URL : "/api/aevum/read", { timeout: 12_000, retryCount: 0, fetchFn: noRedirectFetch }),
});

export function walletClientFor(account: Address) {
  if (!window.ethereum) throw new Error("No injected wallet provider is available.");
  return createWalletClient({ account, chain, transport: custom(window.ethereum) });
}

export async function verifyAevumDeployment(): Promise<{ chainId: number; runtimeHash: Hex; token: Address; decimals: number }> {
  const [chainId, code, token, decimals, domain] = await Promise.all([
    publicClient.getChainId(),
    publicClient.getCode({ address: VAULT_ADDRESS }),
    publicClient.readContract({ address: VAULT_ADDRESS, abi: settleLayerVaultAbi, functionName: "token" }),
    publicClient.readContract({ address: TOKEN_ADDRESS, abi: erc20Abi, functionName: "decimals" }),
    publicClient.readContract({ address: VAULT_ADDRESS, abi: settleLayerVaultAbi, functionName: "eip712Domain" }),
  ]);
  if (chainId !== CHAIN_ID) throw new Error(`Unexpected RPC chain ID ${chainId}.`);
  if (!code) throw new Error("Vault runtime code is unavailable.");
  const runtimeHash = keccak256(code);
  if (runtimeHash.toLowerCase() !== EXPECTED_RUNTIME_HASH.toLowerCase()) throw new Error("Vault runtime identity does not match the pinned deployment.");
  if (String(token).toLowerCase() !== TOKEN_ADDRESS.toLowerCase()) throw new Error("Vault token identity does not match tUSD8.");
  if (decimals !== TOKEN_DECIMALS) throw new Error("tUSD8 decimals do not match the expected six decimals.");
  const fields = domain as unknown as readonly unknown[];
  const domainObject = domain as unknown as Record<string, unknown>;
  const value = (name: string, index: number) => Array.isArray(domain) ? domain[index] : domainObject[name];
  if (value("name", 1) !== "SettleLayer" || value("version", 2) !== "1" || BigInt(String(value("chainId", 3))) !== BigInt(CHAIN_ID) || String(value("verifyingContract", 4)).toLowerCase() !== VAULT_ADDRESS.toLowerCase()) {
    throw new Error("Vault EIP-712 domain does not match the pinned deployment.");
  }
  void fields;
  return { chainId, runtimeHash, token: token as Address, decimals };
}

export type LegacyCall = { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] };

/** Simulates and estimates the exact legacy call before requesting wallet authorization. */
export async function simulateAndSendLegacy(account: Address, call: LegacyCall): Promise<Hex> {
  const gasPrice = await publicClient.getGasPrice();
  const request = { ...call, account, type: "legacy" as const, gasPrice };
  const gas = await publicClient.estimateContractGas(request as never);
  const simulation = await publicClient.simulateContract({ ...request, gas } as never);
  return walletClientFor(account).writeContract({ ...simulation.request, type: "legacy", gas, gasPrice } as never);
}
