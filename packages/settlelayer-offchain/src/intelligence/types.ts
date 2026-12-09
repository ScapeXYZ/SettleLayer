import type { Address, Hex } from "viem";

export interface EvidenceSource {
  chainId: 44005;
  blockNumber: bigint;
  observedAt: string;
  provider: string;
}

export interface AddressActivitySummary {
  address: Address;
  transactionCount: bigint;
  firstObservedBlock: bigint | null;
  latestObservedBlock: bigint | null;
  source: EvidenceSource;
}

export interface TokenFlowAnalysis {
  address: Address;
  tokenAddress: Address;
  inboundBaseUnits: bigint;
  outboundBaseUnits: bigint;
  transferCount: bigint;
  tokenDecimals: number;
  source: EvidenceSource;
}

export interface ContractRiskIndicators {
  address: Address;
  bytecodeHash: Hex;
  bytecodeLength: bigint;
  isContract: boolean;
  indicators: readonly string[];
  source: EvidenceSource;
}

export interface IntelligenceProvider {
  getAddressActivitySummary(address: Address): Promise<AddressActivitySummary>;
  analyzeTokenFlows(address: Address): Promise<readonly TokenFlowAnalysis[]>;
  inspectContractBytecodeAndRisk(address: Address): Promise<ContractRiskIndicators>;
}

export interface IntelligenceReport {
  subject: Address;
  chainId: 44005;
  generatedAt: string;
  addressActivity: AddressActivitySummary;
  tokenFlows: readonly TokenFlowAnalysis[];
  contractRisk: ContractRiskIndicators;
}
