import type { LocalAccount, Address, Hex } from "viem";
import { isAddressEqual, recoverTypedDataAddress } from "viem";
import { SETTLELAYER_CHAIN_ID } from "./config/aevum.js";

export const VOUCHER_PRIMARY_TYPE = "Voucher" as const;

export const voucherTypes = {
  Voucher: [
    { name: "sessionId", type: "bytes32" },
    { name: "cumulativeAmount", type: "uint256" },
  ],
} as const;

export interface Voucher {
  sessionId: Hex;
  cumulativeAmount: bigint;
}

export interface VoucherDomainConfig {
  verifyingContract: Address;
}

export function voucherDomain(config: VoucherDomainConfig) {
  return {
    name: "SettleLayer",
    version: "1",
    chainId: SETTLELAYER_CHAIN_ID,
    verifyingContract: config.verifyingContract,
  } as const;
}

export async function signVoucher(
  agent: LocalAccount,
  config: VoucherDomainConfig,
  voucher: Voucher,
): Promise<Hex> {
  if (voucher.cumulativeAmount <= 0n) throw new RangeError("cumulativeAmount must be positive");
  return agent.signTypedData({
    domain: voucherDomain(config),
    types: voucherTypes,
    primaryType: VOUCHER_PRIMARY_TYPE,
    message: voucher,
  });
}

/** Enforce the approved cumulative-voucher ordering rule using exact base-unit integers. */
export function assertCumulativeAmountIncreases(previousAmount: bigint, nextAmount: bigint): void {
  if (previousAmount < 0n || nextAmount <= previousAmount) {
    throw new RangeError("A cumulative voucher amount must strictly exceed the prior redeemed amount");
  }
}

export async function recoverVoucherSigner(
  config: VoucherDomainConfig,
  voucher: Voucher,
  signature: Hex,
): Promise<Address> {
  return recoverTypedDataAddress({
    domain: voucherDomain(config),
    types: voucherTypes,
    primaryType: VOUCHER_PRIMARY_TYPE,
    message: voucher,
    signature,
  });
}

export async function verifyVoucherSigner(
  config: VoucherDomainConfig,
  voucher: Voucher,
  signature: Hex,
  expectedAgent: Address,
): Promise<boolean> {
  try {
    const recovered = await recoverVoucherSigner(config, voucher, signature);
    return isAddressEqual(recovered, expectedAgent);
  } catch {
    return false;
  }
}
