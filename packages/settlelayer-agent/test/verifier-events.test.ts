import assert from "node:assert/strict";
import test from "node:test";
import { encodeAbiParameters, keccak256, toBytes, type Address, type Hex } from "viem";
import { verifyFinalSettlementAccounting, verifySettlementEvents, verifySettlementLedgerEntry, verifySettlementTransactionSender } from "../src/verifier.js";

const vault = "0x1111111111111111111111111111111111111111" as Address;
const other = "0x2222222222222222222222222222222222222222" as Address;
const merchant = "0x3333333333333333333333333333333333333333" as Address;
const session = `0x${"a".repeat(64)}` as Hex;
const topic = (signature: string) => keccak256(toBytes(signature));
const indexedAddress = (address: Address) => `0x${address.slice(2).padStart(64, "0")}` as Hex;
const baseLog = (address: Address, topics: Hex[], data: Hex) => ({ address, topics, data,
  blockHash: `0x${"b".repeat(64)}` as Hex, blockNumber: 1n, transactionHash: `0x${"c".repeat(64)}` as Hex,
  transactionIndex: 0, logIndex: 0, removed: false });
const redeemed = (address = vault, who = merchant) => baseLog(address,
  [topic("Redeemed(bytes32,address,uint256,uint256)"), session, indexedAddress(who)],
  encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [100n, 100n]));
const closed = (reason = 1, address = vault) => baseLog(address,
  [topic("SessionClosed(bytes32,uint8,uint256)"), session], encodeAbiParameters([{ type: "uint8" }, { type: "uint256" }], [reason, 900n]));
const expected = { kind: "redemption" as const, closeStatus: "closed" as const,
  cumulativeRedeemedAmount: "100", incrementalPayment: "100", releasedCollateral: "900" };

test("accepts a matching vault redemption and close event set", () => {
  assert.deepEqual(verifySettlementEvents({ logs: [redeemed(), closed()], vault, merchant, sessionId: session, expected }),
    { cumulativeRedeemed: 100n, released: 900n });
});

test("rejects missing and unexpected settlement events", () => {
  assert.throws(() => verifySettlementEvents({ logs: [closed()], vault, merchant, sessionId: session, expected }), /settlement_event_set_mismatch/);
  assert.throws(() => verifySettlementEvents({ logs: [redeemed()], vault, merchant, sessionId: session, expected }), /settlement_event_set_mismatch/);
  assert.throws(() => verifySettlementEvents({ logs: [redeemed(), closed(), redeemed()], vault, merchant, sessionId: session, expected }), /settlement_event_set_mismatch/);
});

test("rejects settlement events emitted by another address or for another merchant", () => {
  assert.throws(() => verifySettlementEvents({ logs: [redeemed(other), closed()], vault, merchant, sessionId: session, expected }), /settlement_event_emitter_mismatch/);
  assert.throws(() => verifySettlementEvents({ logs: [redeemed(vault, other), closed()], vault, merchant, sessionId: session, expected }), /redemption_event_merchant_mismatch/);
});

test("requires release reason and forbids redemption in a release receipt", () => {
  const release = { kind: "release" as const, closeStatus: "closed" as const, cumulativeRedeemedAmount: "0", incrementalPayment: "0", releasedCollateral: "900" };
  assert.deepEqual(verifySettlementEvents({ logs: [closed(2)], vault, merchant, sessionId: session, expected: release }), { cumulativeRedeemed: 0n, released: 900n });
  assert.throws(() => verifySettlementEvents({ logs: [closed(1)], vault, merchant, sessionId: session, expected: release }), /session_closed_kind_mismatch/);
  assert.throws(() => verifySettlementEvents({ logs: [redeemed(), closed(2)], vault, merchant, sessionId: session, expected: release }), /settlement_event_set_mismatch/);
});

test("partial redemption followed by deadline release preserves cumulative redeemed ledger and final accounting", () => {
  const firstExpected = { kind: "checkpoint" as const, closeStatus: "open" as const,
    cumulativeRedeemedAmount: "100", incrementalPayment: "100", releasedCollateral: "0" };
  const firstRow = { session_id: session.toLowerCase(), state: "confirmed", kind: "redeem", cumulative_amount: "100",
    previous_redeemed: "0", close: 0, outcome_valid: 1 };
  let confirmedRedeemed = verifySettlementLedgerEntry({ row: firstRow, expected: firstExpected, sessionId: session, previouslyConfirmedRedeemed: 0n });
  assert.equal(verifySettlementEvents({ logs: [redeemed()], vault, merchant, sessionId: session, expected: firstExpected }).cumulativeRedeemed, 100n);

  const releaseExpected = { kind: "release" as const, closeStatus: "closed" as const,
    cumulativeRedeemedAmount: "100", incrementalPayment: "0", releasedCollateral: "900" };
  const releaseRow = { session_id: session.toLowerCase(), state: "confirmed", kind: "release", cumulative_amount: "100",
    previous_redeemed: "100", close: 0, outcome_valid: 1 };
  const releaseCumulative = verifySettlementLedgerEntry({ row: releaseRow, expected: releaseExpected, sessionId: session, previouslyConfirmedRedeemed: confirmedRedeemed });
  const releaseEvents = verifySettlementEvents({ logs: [closed(2)], vault, merchant, sessionId: session, expected: releaseExpected });
  assert.equal(releaseEvents.cumulativeRedeemed, 100n);
  assert.equal(releaseEvents.released, 900n);
  confirmedRedeemed = releaseCumulative;
  verifyFinalSettlementAccounting({ completed: true, liveStatus: 2, liveRedeemed: 100n, acceptedSpend: 100n,
    confirmedRedeemed, artifactRedeemed: 100n, released: 900n, artifactReleased: 900n, reservation: 1000n });
  assert.throws(() => verifySettlementLedgerEntry({ row: { ...releaseRow, cumulative_amount: "0" }, expected: releaseExpected,
    sessionId: session, previouslyConfirmedRedeemed: confirmedRedeemed }), /settlement_ledger_receipt_mismatch/);
  assert.throws(() => verifySettlementLedgerEntry({ row: { ...releaseRow, close: 1 }, expected: releaseExpected,
    sessionId: session, previouslyConfirmedRedeemed: 100n }), /settlement_ledger_receipt_mismatch/);
  assert.throws(() => verifyFinalSettlementAccounting({ completed: true, liveStatus: 2, liveRedeemed: 100n, acceptedSpend: 100n,
    confirmedRedeemed: 0n, artifactRedeemed: 100n, released: 900n, artifactReleased: 900n, reservation: 1000n }), /final_onchain_accounting_mismatch/);
});

test("redemption receipts must be sent by the configured merchant while release stays permissionless", () => {
  verifySettlementTransactionSender({ from: merchant, merchant, kind: "redemption" });
  verifySettlementTransactionSender({ from: other, merchant, kind: "release" });
  assert.throws(() => verifySettlementTransactionSender({ from: other, merchant, kind: "checkpoint" }), /settlement_transaction_sender_mismatch/);
});
