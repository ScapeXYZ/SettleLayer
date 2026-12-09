import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSettleLayerConfig,
  SETTLELAYER_CHAIN_ID,
  SETTLELAYER_RPC_URL,
  settleLayerAevumChain,
  TUSD8,
  TUSD8_DECIMAL_PLACES,
} from "../src/config/aevum.js";

test("Aevum config matches the verified chain and tUSD8 deployment", () => {
  assert.equal(SETTLELAYER_CHAIN_ID, 44005);
  assert.equal(settleLayerAevumChain.id, 44005);
  assert.equal(SETTLELAYER_RPC_URL, "https://rpc-test.qday.info");
  assert.equal(TUSD8.toLowerCase(), "0x456569838f1d43009a91eba4263147afd7233483");
  assert.equal(TUSD8_DECIMAL_PLACES, 6);
});

test("vault config requires the caller supplied verifying contract", () => {
  const config = createSettleLayerConfig("0x1111111111111111111111111111111111111111");
  assert.equal(config.verifyingContract, "0x1111111111111111111111111111111111111111");
  assert.equal(config.chainId, 44005);
});
