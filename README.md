# SettleLayer

## Introduction

**Consume now. Settle securely.**

Collateral-backed deferred settlement lets AI agents use paid services within owner-set spending limits.

- **Hackathon:** [Aevum Builder Challenge #1 — stablecoin payments on Aevum](https://qday.io/builder-challenge) · **Track:** Native AI Assistants
- **Source:** [ScapeXYZ/SettleLayer](https://github.com/ScapeXYZ/SettleLayer)
- **Deployed vault:** [Aevum Testnet explorer](https://explorer-test.qday.info/address/0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13)
- **Submission page:** [QDay on DoraHacks](https://dorahacks.io/hackathon/qday)

## Problem and Solution

Paying onchain for every agent request adds a transaction and settlement step to each service call. Giving an agent an unrestricted wallet creates a different risk: its spending can exceed the owner's intended budget.

SettleLayer puts a bounded reservation behind the agent's service session. The agent signs increasing cumulative payment vouchers; the merchant can redeem an accepted amount against that reservation. The owner sets the agent, merchant and cap, while unused collateral remains attributable to the owner. This defers settlement; it does not remove token, transaction or service costs.

## Live Aevum Evidence

The SettleLayer vault is deployed on **QDay Aevum Testnet (chain 44005)** and uses the six-decimal tUSD8 token.

| Deployment | Evidence |
|---|---|
| Vault, deployed at block 5,222,653 | [Address](https://explorer-test.qday.info/address/0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13) · [deployment transaction](https://explorer-test.qday.info/tx/0xc9cca4a1884a3515514a2ca8e32cf9282dabcf6502500a70d8507967a70336d8) |
| tUSD8 | [Token contract](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) |

Explorer source verification is unavailable. The deployed runtime bytecode was reproduced and matched on a local fork.

A recorded merchant workflow completed six paid intelligence-service requests against a 20,000-unit reservation. Two redemptions paid 17,000 units and returned 3,000 unused units when the session closed. The six service records and settlement data are in [`evidence/merchant-run.json`](evidence/merchant-run.json).

| Session action | Transaction |
|---|---|
| Token approval | [0x5c16…96fae](https://explorer-test.qday.info/tx/0x5c16f65e07cf28c435876480806dec781e53b92ee9c30f793774ddd2ee996fae) |
| Deposit | [0xa060…4bf0](https://explorer-test.qday.info/tx/0xa060bcd6a1237e1e2d7a89ea2318dda68d90a26c992b4a1124b3ccabbef04bf0) |
| Mandate creation | [0xd83e…17b9b](https://explorer-test.qday.info/tx/0xd83e5d0518caf4ec33b8e850ab48173be572f3dfd6fd49cdc90141bf48917b9b) |
| Session opening | [0x20ba…440e](https://explorer-test.qday.info/tx/0x20ba941bd5610ced6e21aad1ddc430c05ac56bb28fda15fd7b3362e37bf7440e) |
| Checkpoint redemption | [0x3930…e9ac](https://explorer-test.qday.info/tx/0x39305d7057bde4450ae86dc14035f1d59f3d64bb54a40eeb4e4783d49f5fe9ac) |
| Closing redemption | [0xff93…8ba7](https://explorer-test.qday.info/tx/0xff9355c9e957d2bb4347d72676ca36e007eda9be79ac5767f1d19b74ec668ba7) |

**AI execution status:** a recorded model-driven agent attempt did not complete successfully; its report had no validated findings. The completed merchant workflow demonstrates paid service calls and settlement, but it is not evidence of successful autonomous live agent execution. See [`Attempt 1`](evidence/attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json) and its [reconciliation record](evidence/attempts/attempt-1-reconciliation.json).

## How It Works

1. **Owner → Agent:** the owner deposits collateral and creates a mandate that sets the authorized agent and spending limits.
2. **Agent → Merchant:** the authorized agent opens a session under the mandate, then signs cumulative vouchers for service requests; the merchant verifies and records each accepted request.
3. **Merchant → Settlement:** the merchant submits a new cumulative voucher to redeem the unpaid increment.
4. **Settlement → Owner:** early closure requires a closing redemption with a new cumulative voucher increment. Fully redeemed sessions cannot close through an equal-cumulative redemption; unused collateral remains reserved until after the claim deadline, when it can be released to the owner.

## Performance

| Scope | Gas | Meaning |
|---|---:|---|
| Task 3 checkpoint redemption | 74,437 | Recorded settlement receipt |
| Task 3 closing redemption | 109,144 | Recorded settlement receipt |
| **Task 3 settlement-only total** | **183,581** | Two redemption transactions; excludes setup |
| Task 2 six direct transfers | 271,626 | Six separate recorded transfers at 45,271 gas each |
| Settlement-only reduction | **32.41%** | `(271,626 − 183,581) ÷ 271,626 × 100`; 88,045 gas lower |
| Task 3 setup plus settlement | 662,346 | Previously reported; local Task 3 setup receipts are unavailable, so this total is not independently verified |

The reduction compares settlement gas only. It does not include per-request voucher signing, service execution, or setup costs, and the six-transfer Task 2 smoke benchmark is not a like-for-like full-lifecycle control. The 183,581 figure is **not** full-lifecycle gas. The separately reported 662,346 total must remain unverified unless its four Task 3 setup receipts can be checked; Task 2 receipts are not substitutes.

## Security

- **Bounded spending:** session redemption must be strictly greater than the already redeemed cumulative amount and no greater than the session reservation. The agent runner separately enforces a 20,000-unit reservation and a 15,000-unit run budget.
- **Signature validation:** the vault recovers the session's authorized agent from the EIP-712 voucher before transferring tokens.
- **Replay and stale amount rejection:** cumulative amounts at or below the prior redeemed value revert, so a voucher cannot pay the same cumulative amount twice.
- **Over-cap rejection:** amounts above the session maximum revert.
- **Post-close rejection:** only open sessions can be redeemed; a closed session rejects another redemption.
- **Merchant authorization:** only the merchant recorded in the session can redeem it.
- **Agent budget enforcement:** accepted spend and remaining budget are checked in the runner and artifact accounting. This cap is application logic; the onchain vault enforces the reservation cap.

See [`SettleLayerVault.sol`](contracts/src/SettleLayerVault.sol) and its [contract tests](contracts/test/).

## Architecture

Implemented components: the frozen Solidity vault, TypeScript EIP-712 signing and verification helpers, a merchant API with a SQLite ledger and settlement worker, an agent runner with spending limits and evidence artifacts, an OpenAI Responses API integration, offline/RPC-backed evidence verifiers, and a Next.js read-only evidence frontend.

**Stack:** Solidity and Foundry; TypeScript, Node.js and pnpm; viem and Zod; Hono and SQLite; QDay Aevum Testnet and tUSD8.

```mermaid
flowchart LR
  Owner[Owner funds capped mandate] --> Vault[SettleLayer vault]
  Agent[Agent signs cumulative vouchers] --> Merchant[Merchant API and ledger]
  Merchant -->|redeem voucher| Vault
  Vault -->|payment| Merchant
  Vault -->|unused collateral on close| Owner
  Runner[Agent runner and budget checks] -. controls .-> Agent
  Frontend[Next.js read-only evidence frontend] --> Evidence[Evidence artifacts and verifiers]
```

## Quickstart

Requirements: Node.js 22 or later and pnpm 10.8.1. From the repository root:

```sh
pnpm install
pnpm verify:evidence
```

The first command installs workspace dependencies. The second verifies the checked-in merchant receipts, benchmark records, Attempt 1 artifact hash and reconciliation accounting without making RPC requests. For live chain checks, use `pnpm verify:evidence:live` (requires access to the Aevum RPC; details below).

To inspect the implementation, start with [`contracts/src/SettleLayerVault.sol`](contracts/src/SettleLayerVault.sol), [`packages/settlelayer-merchant/`](packages/settlelayer-merchant/), and [`packages/settlelayer-agent/`](packages/settlelayer-agent/). Agent execution requires separate owner, merchant and agent configuration and explicit live authorization; see the [agent runner guide](packages/settlelayer-agent/README.md). Do not use production keys.

## Evidence Verification

From the repository root:

```sh
pnpm verify:evidence
```

This is the one-command offline check. It validates the two recorded Task 3 settlement receipts and events, keeps the Task 2 transfer benchmark distinct, verifies Attempt 1's original artifact SHA-256 and reconciliation accounting, and runs no RPC calls.

For independent chain checks, run:

```sh
pnpm verify:evidence:live
```

This requires a reachable Aevum Testnet RPC. It checks the recorded transaction receipts and onchain evidence; it does not submit transactions. RPC outages, timeouts or provider-side limits can prevent completion. Offline consistency checks alone do not prove chain inclusion or finality.

Evidence files: [`evidence/merchant-run.json`](evidence/merchant-run.json), [`evidence/receipts.json`](evidence/receipts.json), [`evidence/raw-receipts.json`](evidence/raw-receipts.json), [`evidence/historical-states.json`](evidence/historical-states.json), and [`evidence/attempts/`](evidence/attempts/).

## Limitations and Roadmap

- The live merchant evidence is a testnet demonstration using test tokens, not production usage or customer adoption.
- Model-driven autonomous execution has not been shown to complete successfully; the recorded attempt failed report validation.
- The Task 2 transfer comparison is settlement-only; the prior 662,346 setup-plus-settlement total lacks independently checked local setup receipts.
- Live verification depends on the Aevum HTTPS RPC. The configured testnet endpoint has no WebSocket transport; RPC availability and provider limits can affect checks. Aevum also limits `eth_getLogs` ranges, so the verifier uses bounded queries.
- The contract currently uses ECDSA/EIP-712 signatures. Post-quantum signing is not implemented in SettleLayer. Future work can evaluate integration with post-quantum mechanisms supported by QDay while preserving verifiable authorization and spending limits.
- Next steps: improve agent report validation and recovery, obtain reproducible setup receipts for full lifecycle accounting, and evaluate post-quantum authorization as the chain interfaces permit.

## Credits and License

SettleLayer is based on the [Aevum Starter Kit](https://github.com/qday-io/aevum-starter-kit), which is MIT licensed. This repository retains the original [MIT license](LICENSE) and PQA Labs copyright attribution. Third-party notices and dependency licenses are listed in [`NOTICE.md`](NOTICE.md); keep applicable upstream notices with redistributed code.
