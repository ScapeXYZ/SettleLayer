import assert from "node:assert/strict";
import test from "node:test";
import { canTransitionJob, CreateJobRequestSchema, FinancialResultSchema, PublicConfigSchema } from "../src/index.js";

test("job graph allows lifecycle edges and rejects skips or terminal transitions", () => {
  assert.equal(canTransitionJob("queued", "preflight"), true);
  assert.equal(canTransitionJob("queued", "running"), false);
  assert.equal(canTransitionJob("settled", "released"), false);
});

test("job inputs cannot override fixed financial policy", () => {
  assert.equal(CreateJobRequestSchema.safeParse({ task: "inspect", idempotencyKey: "abcdefghijklmnop", budgetAtomic: "999" }).success, false);
});

test("public response schema rejects secret-bearing fields", () => {
  const config = {
    chainId: 44005, network: "test", rpcUrl: "https://rpc-test.qday.info", vaultAddress: `0x${"1".repeat(40)}`,
    tokenAddress: `0x${"2".repeat(40)}`, tokenSymbol: "tUSD8", tokenDecimals: 6,
    managedAgentAddress: `0x${"3".repeat(40)}`, merchantAddress: `0x${"4".repeat(40)}`,
    reservationAtomic: "20000", spendingBudgetAtomic: "15000", serviceAvailable: false,
    readiness: { ready: false, serviceAvailable: false, reasons: [], checkedAt: new Date().toISOString() }, apiKey: "secret",
  };
  assert.equal(PublicConfigSchema.safeParse(config).success, false);
});

test("financial atomic amounts are canonical integer strings", () => {
  assert.equal(FinancialResultSchema.shape.acceptedSpendAtomic.safeParse("01").success, false);
});
