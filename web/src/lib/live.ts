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

export async function readLive() {
  try {
    const blockNumber = await client.getBlockNumber();
    const [balance, bytecode, ...sessions] = await Promise.all([
      client.readContract({ address: evidence.deployment.constructor.token as `0x${string}`, abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] }] as const, functionName: "balanceOf", args: [evidence.deployment.contract.address as `0x${string}`], blockNumber }),
      client.getBytecode({ address: evidence.deployment.contract.address as `0x${string}`, blockNumber }),
      ...evidence.knownSessions.map((id) => client.readContract({ address: evidence.deployment.contract.address as `0x${string}`, abi: sessionAbi, functionName: "sessions", args: [id as `0x${string}`], blockNumber })),
    ]);
    return {
      available: true as const,
      block: blockNumber.toString(),
      readAt: new Date().toISOString(),
      tokenBalance: balance.toString(),
      runtimeHash: bytecode ? keccak256(toBytes(bytecode)) : null,
      sessions: sessions.map((session, index) => ({ id: evidence.knownSessions[index], status: ["not found", "open", "closed"][Number(session[9])] ?? "unknown" })),
    };
  } catch {
    return { available: false as const };
  }
}
