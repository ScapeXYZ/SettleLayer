import { createPublicClient, http, keccak256, toBytes } from "viem";
import { defineChain } from "viem";
import evidence from "@/generated/evidence.json";

const chain = defineChain({
  id: evidence.deployment.chainId,
  name: evidence.deployment.network,
  nativeCurrency: { name: "Test QDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: [process.env.AEVUM_RPC_URL || "https://rpc-test.qday.info"] } },
});

const client = createPublicClient({ chain, transport: http(undefined, { timeout: 7000, retryCount: 0 }) });
const sessionAbi = [{
  type: "function", name: "sessions", stateMutability: "view",
  inputs: [{ name: "sessionId", type: "bytes32" }],
  outputs: [
    { name: "owner", type: "address" }, { name: "agent", type: "address" }, { name: "merchant", type: "address" },
    { name: "mandateId", type: "bytes32" }, { name: "maxAmount", type: "uint128" }, { name: "redeemed", type: "uint128" },
    { name: "serviceEnd", type: "uint64" }, { name: "claimWindow", type: "uint32" }, { name: "claimDeadline", type: "uint64" },
    { name: "status", type: "uint8" }, { name: "terminated", type: "bool" },
  ],
}] as const;

function readError(error: unknown): "rpc_unavailable" | "read_failed" {
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return /fetch failed|timeout|network|socket|econn|503|502/.test(message) ? "rpc_unavailable" : "read_failed";
}

export async function readLive() {
  const rpcUrl = process.env.AEVUM_RPC_URL || "https://rpc-test.qday.info";
  try { new URL(rpcUrl); } catch { return { available: false as const, configurationError: true as const, readAt: new Date().toISOString() }; }
  const readAt = new Date().toISOString();
  let blockNumber: bigint;
  try { blockNumber = await client.getBlockNumber(); }
  catch (error) { return { available: false as const, configurationError: false as const, error: readError(error), readAt }; }
  const balanceRead = client.readContract({ address: evidence.deployment.constructor.token as `0x${string}`, abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] }] as const, functionName: "balanceOf", args: [evidence.deployment.contract.address as `0x${string}`], blockNumber });
  const codeRead = client.getBytecode({ address: evidence.deployment.contract.address as `0x${string}`, blockNumber });
  const sessionReads = evidence.knownSessions.map((id) => client.readContract({ address: evidence.deployment.contract.address as `0x${string}`, abi: sessionAbi, functionName: "sessions", args: [id as `0x${string}`], blockNumber }));
  const [balanceResult, codeResult, sessionResults] = await Promise.all([
    Promise.allSettled([balanceRead]),
    Promise.allSettled([codeRead]),
    Promise.all(sessionReads.map((read) => Promise.allSettled([read]))),
  ]).then(([balance, code, sessions]) => [balance[0], code[0], sessions.map((one) => one[0])] as const);
  const field = <T,>(result: PromiseSettledResult<T>, value: (item: T) => unknown) => result.status === "fulfilled"
    ? { status: "live" as const, value: value(result.value), block: blockNumber.toString(), readAt }
    : { status: readError(result.reason), readAt };
  const balance = field(balanceResult, (value) => value.toString());
  const code = field(codeResult, (value) => value ? keccak256(toBytes(value)) : null);
  const sessions = sessionResults.map((result, index) => ({
    id: evidence.knownSessions[index],
    ...field(result, (session) => ["not found", "open", "closed"][Number(session[9])] ?? "unknown"),
  }));
  return { available: true as const, block: blockNumber.toString(), readAt, tokenBalance: balance, runtimeHash: code, sessions, configurationError: false as const };
}
