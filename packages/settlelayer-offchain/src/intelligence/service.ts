import type { Address } from "viem";
import type { IntelligenceProvider, IntelligenceReport } from "./types.js";

/** Thin provider-backed service: it returns only evidence supplied by the configured adapter. */
export class AevumIntelligenceService {
  constructor(private readonly provider: IntelligenceProvider) {}

  getAddressActivitySummary(address: Address) {
    return this.provider.getAddressActivitySummary(address);
  }

  analyzeTokenFlows(address: Address) {
    return this.provider.analyzeTokenFlows(address);
  }

  inspectContractBytecodeAndRisk(address: Address) {
    return this.provider.inspectContractBytecodeAndRisk(address);
  }

  async composeFinalReport(subject: Address): Promise<IntelligenceReport> {
    const [addressActivity, tokenFlows, contractRisk] = await Promise.all([
      this.getAddressActivitySummary(subject),
      this.analyzeTokenFlows(subject),
      this.inspectContractBytecodeAndRisk(subject),
    ]);

    if (
      addressActivity.address.toLowerCase() !== subject.toLowerCase() ||
      contractRisk.address.toLowerCase() !== subject.toLowerCase() ||
      tokenFlows.some((flow) => flow.address.toLowerCase() !== subject.toLowerCase())
    ) {
      throw new Error("Intelligence provider returned evidence for a different subject address");
    }
    if (
      addressActivity.source.chainId !== 44005 ||
      contractRisk.source.chainId !== 44005 ||
      tokenFlows.some((flow) => flow.source.chainId !== 44005)
    ) {
      throw new Error("Intelligence provider returned evidence from a chain other than Aevum testnet");
    }

    return {
      subject,
      chainId: 44005,
      generatedAt: new Date().toISOString(),
      addressActivity,
      tokenFlows,
      contractRisk,
    };
  }
}
