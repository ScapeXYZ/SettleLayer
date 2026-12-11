import assert from "node:assert/strict";
import test from "node:test";
import { getAddress, keccak256, type Address } from "viem";
import { type AevumClient, verifyDeployment } from "../src/chain.js";
import type { MerchantConfig } from "../src/config.js";

const vault = getAddress("0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13");
const token = getAddress("0x456569838f1d43009A91ebA4263147Afd7233483");
const code = "0x60006000" as const;
function mock(o: { chainId?: number; token?: Address; domain?: unknown; decimals?: number } = {}): AevumClient {
  return { getChainId: async () => o.chainId ?? 44005, getCode: async () => code,
    readContract: async (a: { functionName: string }) => a.functionName === "token" ? o.token ?? token :
      a.functionName === "eip712Domain" ? o.domain ?? ["0x0f", "SettleLayer", "1", 44005n, vault] : o.decimals ?? 6,
  } as unknown as AevumClient;
}
const config = { chainId: 44005, rpcUrl: "https://rpc-test.qday.info", vaultAddress: vault, tokenAddress: token, tokenDecimals: 6,
  signerKeyPath: "unused", databasePath: "unused", rpcTimeoutMs: 1000, requestBodyLimitBytes: 32768, firstAevumBlock: 0n,
  checkpointAmount: 10_000n, broadcastEnabled: false, expectedRuntimeCodeHash: keccak256(code) } as MerchantConfig;

test("deployment preflight enforces chain, runtime, token, decimals, and domain", async () => {
  await assert.doesNotReject(verifyDeployment(mock(), config));
  await assert.rejects(verifyDeployment(mock({ chainId: 1 }), config), /unexpected_chain_id/);
  await assert.rejects(verifyDeployment({ ...mock(), getCode: async () => "0x6001" } as AevumClient, config), /vault_runtime_hash_mismatch/);
  await assert.rejects(verifyDeployment(mock({ token: vault }), config), /vault_token_mismatch/);
  await assert.rejects(verifyDeployment(mock({ decimals: 18 }), config), /token_decimals_mismatch/);
  await assert.rejects(verifyDeployment(mock({ domain: ["0x0f", "Wrong", "1", 44005n, vault] }), config), /vault_eip712_domain_mismatch/);
});
