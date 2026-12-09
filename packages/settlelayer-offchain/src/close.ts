import { hashTypedData, recoverTypedDataAddress, type Address, type Hex } from "viem";
import type { LocalAccount } from "viem/accounts";

export interface CloseRequest {
  sessionId: Hex;
  merchant: Address;
  finalCumulativeAmount: bigint;
  requestId: Hex;
  expiresAt: bigint;
}

export const closeRequestTypes = {
  CloseRequest: [
    { name: "sessionId", type: "bytes32" },
    { name: "merchant", type: "address" },
    { name: "finalCumulativeAmount", type: "uint256" },
    { name: "requestId", type: "bytes32" },
    { name: "expiresAt", type: "uint64" },
  ],
} as const;

export function closeRequestDomain(verifyingContract: Address) {
  return { name: "SettleLayer Merchant API", version: "1", chainId: 44005, verifyingContract } as const;
}

export async function signCloseRequest(account: LocalAccount, verifyingContract: Address, request: CloseRequest): Promise<Hex> {
  return account.signTypedData({ domain: closeRequestDomain(verifyingContract), types: closeRequestTypes,
    primaryType: "CloseRequest", message: request });
}

export async function recoverCloseRequestSigner(
  verifyingContract: Address, request: CloseRequest, signature: Hex,
): Promise<Address> {
  return recoverTypedDataAddress({ domain: closeRequestDomain(verifyingContract), types: closeRequestTypes,
    primaryType: "CloseRequest", message: request, signature });
}

export function hashCloseRequest(verifyingContract: Address, request: CloseRequest): Hex {
  return hashTypedData({ domain: closeRequestDomain(verifyingContract), types: closeRequestTypes,
    primaryType: "CloseRequest", message: request });
}
