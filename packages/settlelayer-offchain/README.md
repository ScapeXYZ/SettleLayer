# SettleLayer off-chain scaffold

This package is isolated from the frozen Task 1 vault and authoritative specifications. It reuses the starter kit's Aevum chain and tUSD8 constants and includes bindings generated from the Foundry artifact.

## Local checks

From the repository root:

```sh
pnpm --filter @settlelayer/offchain typecheck
pnpm --filter @settlelayer/offchain test
pnpm --filter @settlelayer/offchain generate:abi
```

The ABI generator reads `contracts/out/SettleLayerVault.sol/SettleLayerVault.json` and records the frozen Solidity source hash in its output. Rebuild the Foundry artifact before regenerating after any future approved contract change.

## Configuration

The package fixes Aevum chain ID 44005, HTTPS RPC `https://rpc-test.qday.info`, and the starter kit's verified tUSD8 address/6 decimals. A deployed vault address is supplied at runtime when creating the deployment configuration; no address is guessed or checked into the package.

Voucher signing uses EIP-712 domain `SettleLayer`, version `1`, chain ID `44005`, and the supplied verifying contract. `sessionId` is `bytes32`; `cumulativeAmount` is `bigint` in tUSD8 base units. The helper does not imply a deployment, mandate, or session exists.

## Merchant intelligence boundary

The service and HTTP handler require an injected `IntelligenceProvider`. This scaffold does not fabricate activity, token flow, bytecode, risk, or final report data. A provider must return sourced observations with Aevum block metadata. If it fails, the API returns an unavailable response rather than a placeholder report.

The Responses API function-calling adapter is exported only from the `@settlelayer/offchain/server` subpath. It has no network call in tests and takes an injected OpenAI SDK client. Configure the model at runtime. Construct that SDK client only in a server process using a server-side secret source; never pass its key to a browser bundle. This scaffold does not execute an OpenAI request.

## Remaining integration steps requiring a deployed vault

1. Obtain and verify the deployed vault address on chain ID 44005; configure it as the EIP-712 verifying contract.
2. Read the deployed `token()` and `eip712Domain()` values and confirm they match the configured token, chain, name, and version.
3. Connect the owner/agent wallet workflow to the generated ABI; perform deposit, mandate creation, session opening, and balance/reservation reads only after deployment approval.
4. Persist each real session ID and agent/merchant/owner snapshot from chain events or reads; do not synthesize IDs.
5. Connect merchant redemption to observed vouchers, signatures, deadlines, and session status; add live-chain integration testing before any broadcast authorization.
6. Implement an Aevum data provider against the owner-approved intelligence data sources, query limits, evidence standards, and risk methodology. Those service details are not included in the current authorization.
7. Decide with Claude whether reports require explicit source links/block references and how unavailable or incomplete evidence is presented.
8. Configure the OpenAI API key and model in the server deployment environment, then obtain separate authorization before any paid API request.

Official OpenAI references:

- [API quickstart](https://developers.openai.com/api/docs/quickstart)
- [Function calling guide](https://developers.openai.com/api/docs/guides/function-calling)
