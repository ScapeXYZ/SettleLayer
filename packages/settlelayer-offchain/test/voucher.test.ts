import assert from "node:assert/strict";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hashTypedData, isAddressEqual, recoverTypedDataAddress } from "viem";
import {
  assertCumulativeAmountIncreases,
  recoverVoucherSigner,
  signVoucher,
  verifyVoucherSigner,
  voucherDomain,
  voucherTypes,
} from "../src/voucher.js";
import { formatTusd8Amount, parseTusd8Amount } from "../src/money.js";
import { closeRequestDomain, closeRequestTypes, hashCloseRequest, recoverCloseRequestSigner, signCloseRequest } from "../src/close.js";

const verifyingContract = "0x1111111111111111111111111111111111111111" as const;
const sessionId = `0x${"ab".repeat(32)}` as const;

test("voucher signature recovers the ephemeral agent for the approved domain", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const voucher = { sessionId, cumulativeAmount: 12_345_678n };
  const signature = await signVoucher(agent, { verifyingContract }, voucher);

  const recovered = await recoverVoucherSigner({ verifyingContract }, voucher, signature);
  assert.ok(isAddressEqual(recovered, agent.address));
  assert.equal(await verifyVoucherSigner({ verifyingContract }, voucher, signature, agent.address), true);
});

test("voucher signatures are rejected under a different verifier or chain domain", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const voucher = { sessionId, cumulativeAmount: 99_999_999_999_999_999n };
  const signature = await signVoucher(agent, { verifyingContract }, voucher);

  assert.equal(
    await verifyVoucherSigner(
      { verifyingContract: "0x2222222222222222222222222222222222222222" },
      voucher,
      signature,
      agent.address,
    ),
    false,
  );

  const wrongChainSigner = await recoverTypedDataAddress({
    domain: { ...voucherDomain({ verifyingContract }), chainId: 31337 },
    types: voucherTypes,
    primaryType: "Voucher",
    message: voucher,
    signature,
  });
  assert.equal(isAddressEqual(wrongChainSigner, agent.address), false);
});

test("cumulative voucher values remain bigint and must increase", async () => {
  const agent = privateKeyToAccount(generatePrivateKey());
  const cumulativeAmount = 9_007_199_254_740_993n;
  const voucher = { sessionId, cumulativeAmount };
  const signature = await signVoucher(agent, { verifyingContract }, voucher);

  assert.ok(isAddressEqual(await recoverVoucherSigner({ verifyingContract }, voucher, signature), agent.address));
  assert.doesNotThrow(() => assertCumulativeAmountIncreases(cumulativeAmount - 1n, cumulativeAmount));
  assert.throws(() => assertCumulativeAmountIncreases(cumulativeAmount, cumulativeAmount), RangeError);
  assert.throws(() => assertCumulativeAmountIncreases(cumulativeAmount, cumulativeAmount - 1n), RangeError);
  await assert.rejects(
    signVoucher(agent, { verifyingContract }, { sessionId, cumulativeAmount: 0n }),
    RangeError,
  );
});

test("tUSD8 conversion uses exactly six decimals", () => {
  assert.equal(parseTusd8Amount("12.345678"), 12_345_678n);
  assert.equal(parseTusd8Amount("0.000001"), 1n);
  assert.equal(formatTusd8Amount(12_345_678n), "12.345678");
  assert.equal(formatTusd8Amount(1n), "0.000001");
  assert.throws(() => parseTusd8Amount("1.0000001"));
});

test("close signatures recover only under the CloseRequest domain and schema", async () => {
  const merchant = privateKeyToAccount(generatePrivateKey());
  const request = { sessionId, merchant: merchant.address, finalCumulativeAmount: 17_000n,
    requestId: `0x${"cd".repeat(32)}` as const, expiresAt: 1_800_000_000n };
  const signature = await signCloseRequest(merchant, verifyingContract, request);
  assert.ok(isAddressEqual(await recoverCloseRequestSigner(verifyingContract, request, signature), merchant.address));
  const independentlyHashed = hashTypedData({ domain: closeRequestDomain(verifyingContract), types: closeRequestTypes,
    primaryType: "CloseRequest", message: request });
  assert.equal(hashCloseRequest(verifyingContract, request), independentlyHashed);

  const voucherSigner = await recoverVoucherSigner({ verifyingContract },
    { sessionId, cumulativeAmount: request.finalCumulativeAmount }, signature);
  assert.equal(isAddressEqual(voucherSigner, merchant.address), false);
  const closeSignerFromVoucher = await recoverCloseRequestSigner(verifyingContract,
    request, await signVoucher(merchant, { verifyingContract }, { sessionId, cumulativeAmount: request.finalCumulativeAmount }));
  assert.equal(isAddressEqual(closeSignerFromVoucher, merchant.address), false);

  const voucherSignatureFromClose = await signVoucher(merchant, { verifyingContract },
    { sessionId, cumulativeAmount: request.finalCumulativeAmount });
  const voucherDomainSigner = await recoverVoucherSigner({ verifyingContract },
    { sessionId, cumulativeAmount: request.finalCumulativeAmount }, signature);
  assert.equal(isAddressEqual(voucherDomainSigner, merchant.address), false);
  const closeDomainSigner = await recoverCloseRequestSigner(verifyingContract, request, voucherSignatureFromClose);
  assert.equal(isAddressEqual(closeDomainSigner, merchant.address), false);

  assert.equal(isAddressEqual(await recoverCloseRequestSigner(
    "0x2222222222222222222222222222222222222222", request, signature), merchant.address), false);
  const wrongChainSigner = await recoverTypedDataAddress({
    domain: { ...closeRequestDomain(verifyingContract), chainId: 31337 }, types: closeRequestTypes,
    primaryType: "CloseRequest", message: request, signature,
  });
  assert.equal(isAddressEqual(wrongChainSigner, merchant.address), false);
});
