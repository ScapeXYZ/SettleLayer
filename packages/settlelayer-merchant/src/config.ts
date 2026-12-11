import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { getAddress, type Address } from "viem";
import { z } from "zod";
import { EXPECTED_AEVUM_FORK_URL } from "./execution-safety.js";

const configSchema = z.object({
  chainId: z.literal(44005),
  rpcUrl: z.string().url(),
  vaultAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  tokenAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  tokenDecimals: z.literal(6),
  signerKeyFile: z.string().min(1),
  databasePath: z.string().min(1),
  rpcTimeoutMs: z.number().int().min(1000).max(30000).default(10000),
  requestBodyLimitBytes: z.number().int().min(1024).max(65536).default(32768),
  firstAevumBlock: z.string().regex(/^\d+$/),
  checkpointAmount: z.string().regex(/^[1-9][0-9]*$/).default("10000"),
  broadcastEnabled: z.boolean().default(false),
  expectedRuntimeCodeHash: z.literal("0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214"),
  forkRehearsal: z.boolean().default(false),
}).superRefine((config, ctx) => {
  const endpoint = new URL(config.rpcUrl);
  if (endpoint.protocol !== "https:" && !(config.forkRehearsal && endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1")) {
    ctx.addIssue({ code: "custom", path: ["rpcUrl"], message: "RPC must use HTTPS except for an explicitly marked 127.0.0.1 Anvil rehearsal" });
  }
  if (config.broadcastEnabled && !config.forkRehearsal && config.rpcUrl !== EXPECTED_AEVUM_FORK_URL) {
    ctx.addIssue({ code: "custom", path: ["rpcUrl"], message: "Live settlement requires the exact official Aevum RPC endpoint" });
  }
});

export interface MerchantConfig {
  chainId: 44005;
  rpcUrl: string;
  vaultAddress: Address;
  tokenAddress: Address;
  tokenDecimals: 6;
  signerKeyPath: string;
  databasePath: string;
  rpcTimeoutMs: number;
  requestBodyLimitBytes: number;
  firstAevumBlock: bigint;
  checkpointAmount: bigint;
  broadcastEnabled: boolean;
  expectedRuntimeCodeHash: `0x${string}`;
  forkRehearsal?: boolean;
}

/** Reads a dedicated JSON file. It never loads or parses any .env file. */
export async function loadMerchantConfig(path = process.env.SETTLELAYER_MERCHANT_CONFIG): Promise<MerchantConfig> {
  const configPath = resolve(path ?? "packages/settlelayer-merchant/merchant.config.json");
  const parsed = configSchema.parse(JSON.parse(await readFile(configPath, "utf8")) as unknown);
  const base = resolve(configPath, "..");
  const absolute = (value: string) => (isAbsolute(value) ? value : resolve(base, value));
  return {
    chainId: parsed.chainId,
    rpcUrl: parsed.rpcUrl,
    vaultAddress: getAddress(parsed.vaultAddress),
    tokenAddress: getAddress(parsed.tokenAddress),
    tokenDecimals: parsed.tokenDecimals,
    signerKeyPath: absolute(parsed.signerKeyFile),
    databasePath: absolute(parsed.databasePath),
    rpcTimeoutMs: parsed.rpcTimeoutMs,
    requestBodyLimitBytes: parsed.requestBodyLimitBytes,
    firstAevumBlock: BigInt(parsed.firstAevumBlock),
    checkpointAmount: BigInt(parsed.checkpointAmount),
    broadcastEnabled: parsed.broadcastEnabled,
    expectedRuntimeCodeHash: parsed.expectedRuntimeCodeHash,
    forkRehearsal: parsed.forkRehearsal,
  };
}
