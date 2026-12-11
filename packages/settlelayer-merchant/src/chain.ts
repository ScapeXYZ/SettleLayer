import {
  createPublicClient,
  defineChain,
  keccak256,
  getAddress,
  http,
  parseAbiItem,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { settleLayerVaultAbi } from "@settlelayer/offchain";
import { parseAbi } from "viem";
import type { MerchantConfig } from "./config.js";
import { fetchNoRpcRedirects } from "./execution-safety.js";
export {
  assertAnvilForkEndpoint,
  assertDisposableAnvilActors,
  EXPECTED_AEVUM_FORK_BLOCK,
  EXPECTED_AEVUM_FORK_URL,
  EXPECTED_AEVUM_VAULT_ADDRESS,
  EXPECTED_TUSD8_ADDRESS,
  EXPECTED_AEVUM_VAULT_RUNTIME_HASH,
  assertOfficialLiveRpcEndpoint,
  assertExpectedLiveDeployment,
  fetchNoRpcRedirects,
} from "./execution-safety.js";

export interface OnchainSession {
  owner: Address;
  agent: Address;
  merchant: Address;
  mandateId: Hex;
  maxAmount: bigint;
  redeemed: bigint;
  serviceEnd: bigint;
  claimWindow: bigint;
  claimDeadline: bigint;
  status: number;
  terminated: boolean;
}

export interface OnchainMandate {
  owner: Address;
  agent: Address;
  merchant: Address;
  limit: bigint;
  perSessionCap: bigint;
  used: bigint;
  expiresAt: bigint;
  revoked: boolean;
}

export type AevumClient = PublicClient;

export const aevumTestnet = defineChain({
  id: 44005,
  name: "QDay Aevum Testnet",
  nativeCurrency: { name: "Test QDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc-test.qday.info"] } },
  testnet: true,
});

export function createAevumClient(config: MerchantConfig): AevumClient {
  return createPublicClient({
    chain: aevumTestnet,
    cacheTime: 0,
    transport: http(config.rpcUrl, { timeout: config.rpcTimeoutMs, retryCount: 1, fetchFn: fetchNoRpcRedirects }),
  });
}

function field(value: unknown, name: string, index: number): unknown {
  if (Array.isArray(value)) return value[index];
  if (typeof value === "object" && value !== null && name in value) {
    return (value as Record<string, unknown>)[name];
  }
  throw new TypeError("Malformed vault response");
}

function bigintField(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new TypeError("Malformed integer in vault response");
}

function addressField(value: unknown): Address {
  if (typeof value !== "string") throw new TypeError("Malformed address in vault response");
  return getAddress(value);
}

function statusField(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint" && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  throw new TypeError("Malformed status in vault response");
}

export async function readOnchainSession(
  client: AevumClient,
  config: MerchantConfig,
  sessionId: Hex,
  blockNumber?: bigint,
): Promise<{ session: OnchainSession; blockNumber: bigint }> {
  const pinnedBlock = blockNumber ?? await client.getBlockNumber({ cacheTime: 0 });
  const raw: unknown = await client.readContract({
    address: config.vaultAddress,
    abi: settleLayerVaultAbi,
    functionName: "getSession",
    args: [sessionId],
    blockNumber: pinnedBlock,
  });
  const session: OnchainSession = {
    owner: addressField(field(raw, "owner", 0)),
    agent: addressField(field(raw, "agent", 1)),
    merchant: addressField(field(raw, "merchant", 2)),
    mandateId: String(field(raw, "mandateId", 3)) as Hex,
    maxAmount: bigintField(field(raw, "maxAmount", 4)),
    redeemed: bigintField(field(raw, "redeemed", 5)),
    serviceEnd: bigintField(field(raw, "serviceEnd", 6)),
    claimWindow: bigintField(field(raw, "claimWindow", 7)),
    claimDeadline: bigintField(field(raw, "claimDeadline", 8)),
    status: statusField(field(raw, "status", 9)),
    terminated: field(raw, "terminated", 10) === true,
  };
  return { session, blockNumber: pinnedBlock };
}

export async function readOnchainMandate(
  client: AevumClient,
  config: MerchantConfig,
  mandateId: Hex,
  blockNumber: bigint,
): Promise<OnchainMandate> {
  const raw: unknown = await client.readContract({
    address: config.vaultAddress,
    abi: settleLayerVaultAbi,
    functionName: "getMandate",
    args: [mandateId],
    blockNumber,
  });
  return {
    owner: addressField(field(raw, "owner", 0)),
    agent: addressField(field(raw, "agent", 1)),
    merchant: addressField(field(raw, "merchant", 2)),
    limit: bigintField(field(raw, "limit", 3)),
    perSessionCap: bigintField(field(raw, "perSessionCap", 4)),
    used: bigintField(field(raw, "used", 5)),
    expiresAt: bigintField(field(raw, "expiresAt", 6)),
    revoked: field(raw, "revoked", 7) === true,
  };
}

export async function verifyDeployment(client: AevumClient, config: MerchantConfig): Promise<void> {
  if (await client.getChainId() !== 44005) throw new Error("unexpected_chain_id");
  const code = await client.getCode({ address: config.vaultAddress });
  if (!code || keccak256(code) !== config.expectedRuntimeCodeHash) throw new Error("vault_runtime_hash_mismatch");
  const [token, domain, decimals] = await Promise.all([
    client.readContract({ address: config.vaultAddress, abi: settleLayerVaultAbi, functionName: "token" }),
    client.readContract({ address: config.vaultAddress, abi: settleLayerVaultAbi, functionName: "eip712Domain" }),
    client.readContract({ address: config.tokenAddress, abi: parseAbi(["function decimals() view returns (uint8)"]), functionName: "decimals" }),
  ]);
  if (typeof token !== "string" || getAddress(token) !== config.tokenAddress) throw new Error("vault_token_mismatch");
  const domainName = field(domain, "name", 1);
  const domainVersion = field(domain, "version", 2);
  const domainChainId = field(domain, "chainId", 3);
  const domainVerifier = field(domain, "verifyingContract", 4);
  if (
    domainName !== "SettleLayer" || domainVersion !== "1" || domainChainId !== 44005n ||
    typeof domainVerifier !== "string" || getAddress(domainVerifier) !== config.vaultAddress
  ) throw new Error("vault_eip712_domain_mismatch");
  if (decimals !== 6) throw new Error("token_decimals_mismatch");
}

export const tusd8TransferEvent = parseAbiItem(
  "event Transfer(address indexed from,address indexed to,uint256 value)",
);

export interface TransferTotals {
  inbound: bigint;
  outbound: bigint;
  count: bigint;
  counterparties: Array<{ address: Address; inbound: bigint; outbound: bigint; transferCount: bigint }>;
}

export async function queryTusd8Transfers(
  client: AevumClient,
  config: MerchantConfig,
  address: Address,
  fromBlock: bigint,
  toBlock: bigint,
): Promise<TransferTotals> {
  if (toBlock < fromBlock || toBlock - fromBlock + 1n > 1000n) {
    throw new RangeError("Token flow range may cover at most 1,000 inclusive blocks");
  }
  const logs = await client.getLogs({
    address: config.tokenAddress,
    event: tusd8TransferEvent,
    fromBlock,
    toBlock,
  });
  let inbound = 0n;
  let outbound = 0n;
  let count = 0n;
  const counterparties = new Map<string, { address: Address; inbound: bigint; outbound: bigint; transferCount: bigint }>();
  for (const log of logs) {
    const from = log.args.from;
    const to = log.args.to;
    const amount = log.args.value;
    if (amount === undefined) continue;
    let matched = false;
    let counterparty: Address | undefined;
    if (from && from.toLowerCase() === address.toLowerCase()) {
      outbound += amount;
      matched = true;
      if (to && to.toLowerCase() !== address.toLowerCase()) counterparty = to;
    }
    if (to && to.toLowerCase() === address.toLowerCase()) {
      inbound += amount;
      matched = true;
      if (from && from.toLowerCase() !== address.toLowerCase()) counterparty = from;
    }
    if (matched) {
      count += 1n;
      if (counterparty) {
        const key = counterparty.toLowerCase();
        const row = counterparties.get(key) ?? { address: counterparty, inbound: 0n, outbound: 0n, transferCount: 0n };
        if (to?.toLowerCase() === address.toLowerCase()) row.inbound += amount;
        if (from?.toLowerCase() === address.toLowerCase()) row.outbound += amount;
        row.transferCount += 1n;
        counterparties.set(key, row);
      }
    }
  }
  return { inbound, outbound, count, counterparties: [...counterparties.values()] };
}
