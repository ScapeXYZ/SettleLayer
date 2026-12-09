# SettleLayer off-chain scaffold review

## Scope and change separation

The scaffold is confined to `packages/settlelayer-offchain/`, its dependency importer and package entries in `pnpm-lock.yaml`, and `tools/generate-settlelayer-abi.mjs`. The separate untracked Task 1 contract, test, and specification files were present before this review and were not edited. No contract was deployed, no transaction was broadcast, no OpenAI request was made, and `.env` was not read.

Scaffold files:

- `packages/settlelayer-offchain/package.json`, `tsconfig.json`, and `README.md`
- `packages/settlelayer-offchain/src/config/aevum.ts`
- `packages/settlelayer-offchain/src/generated/settleLayerVaultAbi.ts`
- `packages/settlelayer-offchain/src/voucher.ts`, `money.ts`, `index.ts`, and `server.ts`
- `packages/settlelayer-offchain/src/intelligence/{types,service,http,openai}.ts`
- `packages/settlelayer-offchain/test/{config,voucher}.test.ts`
- `packages/settlelayer-offchain/evidence/*`
- `tools/generate-settlelayer-abi.mjs`
- `pnpm-lock.yaml` (new off-chain importer and OpenAI package/snapshot entries)

## Contract artifact integrity

- Source: `contracts/src/SettleLayerVault.sol`
- Frozen source SHA-256: `e7144da115c26df056b03b59ce145e1710f5e2829717884e587497f2214f00e4`
- Current source SHA-256: `e7144da115c26df056b03b59ce145e1710f5e2829717884e587497f2214f00e4` (match)
- Artifact: `contracts/out/SettleLayerVault.sol/SettleLayerVault.json`
- Artifact SHA-256: `d76f9ebbb1cddef1fb586e9e952a5cb4292fba38418c500e14c817558c7e5ed0`
- ABI generator reads the actual Foundry artifact; generated ABI JSON exactly matches its `abi` array (65 entries).
- Regeneration command: `pnpm.cmd --filter @settlelayer/offchain run generate:abi` (exit 0).
- No files under `contracts/src/` or authoritative specifications were changed by this scaffold preparation.

## Configuration and dependencies

- Aevum configuration uses chain ID `44005`, HTTPS RPC `https://rpc-test.qday.info`, and tUSD8 `0x456569838f1d43009A91ebA4263147Afd7233483` with six decimals.
- `viem` `2.57.12` is reused from the workspace for typed ABI, EIP-712 signing/recovery, address validation, and exact unit conversion.
- `openai` `7.71.0` is the lockfile resolution for `^7.71.0`; it provides the official TypeScript Responses API client and function-call types. Client construction and model selection are server-side/injected, and no call is made by the scaffold automatically.
- Reused development tool versions: TypeScript `5.9.3`, `tsx` `4.23.15`, and `@types/node` `22.20.5` (satisfies `^22.10.0`).
- No data-source, web framework, or other product dependency was added.

## Verification

- TypeScript: `pnpm.cmd --filter @settlelayer/offchain typecheck` - exit 0.
- Local tests: `pnpm.cmd --filter @settlelayer/offchain test` - 6 passed, 0 failed. Tests cover ephemeral-key voucher signing and signer recovery, incorrect verifying-contract and chain domains, bigint cumulative values and increase checks, and six-decimal tUSD8 conversions.
- `git diff --check` - exit 0.
- ABI regeneration - exit 0; generated binding is from the artifact above.

## Documentation references

- OpenAI API quickstart: https://developers.openai.com/api/docs/quickstart
- OpenAI function calling: https://developers.openai.com/api/docs/guides/function-calling
- QDay Aevum chain/token information: https://qday.io/builder-challenge and https://qday.io/news/stablecoin-payments

## Remaining integration requirements / approval questions

1. Supply the deployed vault address after a separately approved deployment, then verify its on-chain `token()` and EIP-712 domain before signing production vouchers.
2. Select an approved Aevum intelligence provider and define its evidence sources, query limits, and risk methodology. The current provider interface intentionally returns no fabricated/default data.
3. Decide report citation and partial-source behavior with Claude; current API fails closed with 503 when its provider cannot supply evidence.
4. Configure the OpenAI server secret and model in the eventual server environment; obtain separate authorization before making any paid request.
5. Confirm whether the repository's current generated Foundry artifact is the owner-designated frozen build output. Its ABI is internally consistent with the source hash and generator, but no independent archived release manifest was present to establish artifact provenance beyond the checked-in workspace.

Gate 1 approval and Task 2 deployment remain locked. No commit or publication was made.
