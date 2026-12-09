import { defineChain, getAddress, type Address } from "viem";

export const SETTLELAYER_CHAIN_ID = 44005 as const;
export const SETTLELAYER_RPC_URL = "https://rpc-test.qday.info" as const;
export const TUSD8 = getAddress("0x456569838f1d43009A91ebA4263147Afd7233483");
export const TUSD8_DECIMAL_PLACES = 6 as const;

/** Mirrors packages/aevum/src/chain.ts for this isolated package. */
export const settleLayerAevumChain = defineChain({
  id: SETTLELAYER_CHAIN_ID,
  name: "QDay Aevum Testnet",
  nativeCurrency: { name: "Test QDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: [SETTLELAYER_RPC_URL] } },
  blockExplorers: { default: { name: "Aevum Explorer", url: "https://explorer-test.qday.info" } },
  testnet: true,
});

export interface SettleLayerDeploymentConfig {
  chainId: typeof SETTLELAYER_CHAIN_ID;
  rpcUrl: typeof SETTLELAYER_RPC_URL;
  tokenAddress: Address;
  tokenDecimals: typeof TUSD8_DECIMAL_PLACES;
  verifyingContract: Address;
}

/** Requires the deployed vault address to be supplied by server/runtime configuration. */
export function createSettleLayerConfig(verifyingContract: Address): SettleLayerDeploymentConfig {
  return {
    chainId: SETTLELAYER_CHAIN_ID,
    rpcUrl: SETTLELAYER_RPC_URL,
    tokenAddress: TUSD8,
    tokenDecimals: TUSD8_DECIMAL_PLACES,
    verifyingContract: getAddress(verifyingContract),
  };
}
