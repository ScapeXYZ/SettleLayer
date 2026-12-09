import { formatUnits, getAddress, keccak256, parseAbi, type Address, type Hex } from "viem";
import type { MerchantConfig } from "./config.js";
import { queryTusd8Transfers, type AevumClient } from "./chain.js";

const erc20BalanceAbi = parseAbi(["function balanceOf(address) view returns (uint256)"]);

export interface QueryRange {
  fromBlock?: string;
  toBlock?: string;
}

function rangeFor(range: QueryRange, pinnedBlock: bigint, firstBlock: bigint) {
  const toBlock = range.toBlock === undefined ? pinnedBlock : BigInt(range.toBlock);
  const fromBlock = range.fromBlock === undefined
    ? (toBlock > 999n ? toBlock - 999n : 0n) > firstBlock
      ? (toBlock > 999n ? toBlock - 999n : 0n)
      : firstBlock
    : BigInt(range.fromBlock);
  if (toBlock > pinnedBlock || fromBlock < firstBlock || toBlock < fromBlock) {
    throw new RangeError("Requested block range is outside available Aevum data");
  }
  if (toBlock - fromBlock + 1n > 1000n) throw new RangeError("Token flow range may cover at most 1,000 inclusive blocks");
  return { fromBlock, toBlock };
}

export function createAevumIntelligence(client: AevumClient, config: MerchantConfig) {
  return {
    async addressSummary(addressInput: string, range: QueryRange) {
      const address = getAddress(addressInput);
      const blockNumber = await client.getBlockNumber();
      const block = await client.getBlock({ blockNumber });
      const { fromBlock, toBlock } = rangeFor(range, blockNumber, config.firstAevumBlock);
      const [nonce, nativeBalanceWei, tokenBalance, code, transfers] = await Promise.all([
        client.getTransactionCount({ address, blockNumber }),
        client.getBalance({ address, blockNumber }),
        client.readContract({
          address: config.tokenAddress,
          abi: erc20BalanceAbi,
          functionName: "balanceOf",
          args: [address],
          blockNumber,
        }),
        client.getCode({ address, blockNumber }),
        queryTusd8Transfers(client, config, address, fromBlock, toBlock),
      ]);
      const hasCode = !!code && code !== "0x";
      return {
        address,
        chainId: 44005,
        observedAtBlock: blockNumber.toString(),
        observedAtBlockHash: block.hash,
        accountClassification: hasCode ? "contract" : "eoa",
        accountClassificationBasis: "Classification uses code presence at observedAtBlock; no code is labeled EOA for this summary, but this does not establish definitive account ownership.",
        range: { fromBlock: fromBlock.toString(), toBlock: toBlock.toString() },
        outgoingTransactionCount: BigInt(nonce).toString(),
        nativeBalanceWei: nativeBalanceWei.toString(),
        tusd8: {
          address: config.tokenAddress,
          decimals: 6,
          balanceBaseUnits: tokenBalance.toString(),
          balanceDisplay: formatUnits(tokenBalance, 6),
          inboundBaseUnitsInRange: transfers.inbound.toString(),
          outboundBaseUnitsInRange: transfers.outbound.toString(),
          transferCountInRange: transfers.count.toString(),
        },
        observation: "State fields are pinned to observedAtBlock; transfer totals cover only the explicit inclusive range.",
      };
    },

    async tokenFlows(addressInput: string, range: QueryRange) {
      const address = getAddress(addressInput);
      const toBlock = range.toBlock === undefined ? await client.getBlockNumber() : BigInt(range.toBlock);
      const { fromBlock, toBlock: pinnedToBlock } = rangeFor(range, toBlock, config.firstAevumBlock);
      const block = await client.getBlock({ blockNumber: pinnedToBlock });
      const transfers = await queryTusd8Transfers(client, config, address, fromBlock, pinnedToBlock);
      return {
        address,
        chainId: 44005,
        tokenAddress: config.tokenAddress,
        tokenDecimals: 6,
        fromBlock: fromBlock.toString(),
        toBlock: pinnedToBlock.toString(),
        observedAtBlockHash: block.hash,
        observedAtBlock: pinnedToBlock.toString(),
        inboundBaseUnits: transfers.inbound.toString(),
        outboundBaseUnits: transfers.outbound.toString(),
        transferCount: transfers.count.toString(),
        topCounterparties: transfers.counterparties
          .sort((a, b) => a.inbound + a.outbound === b.inbound + b.outbound ? 0 : a.inbound + a.outbound > b.inbound + b.outbound ? -1 : 1)
          .slice(0, 10)
          .map((item) => ({ address: item.address, inboundBaseUnits: item.inbound.toString(),
            outboundBaseUnits: item.outbound.toString(), transferCount: item.transferCount.toString() })),
      };
    },

    async inspectContract(addressInput: string) {
      const address = getAddress(addressInput);
      const blockNumber = await client.getBlockNumber();
      const block = await client.getBlock({ blockNumber });
      const code = await client.getCode({ address, blockNumber });
      const bytecode = (code && code !== "0x" ? code : "0x") as Hex;
      const indicators = bytecode === "0x" ? [] : inspectOpcodeIndicators(bytecode);
      return {
        address,
        chainId: 44005,
        observedAtBlock: blockNumber.toString(),
        observedAtBlockHash: block.hash,
        isContract: bytecode !== "0x",
        bytecodeLength: BigInt((bytecode.length - 2) / 2).toString(),
        bytecodeHash: keccak256(bytecode),
        indicators,
        interpretation: "Opcode matches are review indicators only; they are not definitive vulnerability diagnoses.",
      };
    },
  };
}

/** Skip PUSH1..PUSH32 immediate bytes so data bytes are never counted as executable opcodes. */
export function inspectOpcodeIndicators(bytecode: Hex): string[] {
  const code = bytecode.slice(2).toLowerCase();
  const hits = new Map<number, number>();
  for (let pc = 0; pc < code.length / 2;) {
    const opcode = Number.parseInt(code.slice(pc * 2, pc * 2 + 2), 16);
    hits.set(opcode, (hits.get(opcode) ?? 0) + 1);
    pc += opcode >= 0x60 && opcode <= 0x7f ? 1 + opcode - 0x5f : 1;
  }
  const labels = new Map<number, string>([
    [0xf4, "DELEGATECALL opcode observed; inspect reachable call paths and target control."],
    [0xf2, "CALLCODE opcode observed; inspect reachable call paths and target control."],
    [0xff, "SELFDESTRUCT opcode observed; inspect fork-specific semantics and reachability."],
    [0xf1, "CALL opcode observed; inspect external-call behavior and validation."],
    [0xf0, "CREATE opcode observed; inspect contract creation behavior."],
    [0xf5, "CREATE2 opcode observed; inspect deterministic deployment behavior."],
    [0x55, "SSTORE opcode observed; inspect storage mutation paths."],
  ]);
  return [...labels].flatMap(([opcode, description]) => {
    const count = hits.get(opcode) ?? 0;
    return count === 0 ? [] : [`${description} Count: ${count}.`];
  });
}

export function isAddress(value: string): value is Address {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}
