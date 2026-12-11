# SettleLayer

<p align="center">
  <img src="docs/images/settlelayer-mark.svg" alt="" width="54" height="54">
</p>

<p align="center"><strong>Consume now. Settle securely.</strong></p>

> AI agents need to pay for digital services without sending a blockchain transaction for every request or receiving unrestricted access to user funds.

**SettleLayer enables AI agents to pay per request using collateral-backed payment vouchers, while merchants settle accumulated payments on Aevum.**

**[🌐 Live Website](https://settle-layer-mu.vercel.app)**<br>
**[🎥 Demo Video](https://youtu.be/ex-WiTdX1qU)**

**Aevum Builder Challenge #1 · Native AI Assistants track**

[Repository](https://github.com/ScapeXYZ/SettleLayer) · [Deployed vault](https://explorer-test.qday.info/address/0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13) · [Recorded evidence](evidence/merchant-run.json) · [Demo storyboard](docs/DEMO.md) · [Hackathon](https://qday.io/builder-challenge) · [DoraHacks submission](https://dorahacks.io/hackathon/qday)

## Current Status and Limitations

- SettleLayer is an **Aevum Testnet prototype**; the merchant workflow is project-operated, not independent customer adoption.
- One model integration is implemented: the OpenAI Responses API. Attempt 1 selected and paid for services but failed report validation. No successful validated live AI report or autonomous live run is claimed.
- Early close requires a higher cumulative voucher. If everything authorized has already been redeemed, unused collateral can be released only after `claimDeadline` through permissionless release.
- Live AI execution remains blocked by the RPC's `eth_accounts` compatibility issue. Do not bypass the existing safety gate.

| **6** paid service requests | **2** settlement transactions | **32.41%** settlement-only gas reduction |
|:---:|:---:|:---:|

*The gas comparison excludes setup costs and is not a full-lifecycle comparison.*

## How to Test

Choose the path that fits your visit. The public application is a **read-only viewer of recorded evidence**; it does not start payments, create mandates, or run new AI tasks.

### A. Explore the application

Open the [live website](https://settle-layer-mu.vercel.app), or run the application locally. No wallet, testnet funds, account, or OpenAI API key is needed.

On the live website, or in the local frontend started using the short command in [Developer setup and reproducibility](#developer-setup-and-reproducibility):

1. **Overview** explains the problem and recorded payment lifecycle.
2. **Execution** shows the six paid service requests, spending limits, and recorded AI attempt.
3. **Verification** shows settlement receipts, benchmark, security regression evidence, and live blockchain reads when the RPC is available.

Live values are read-only and reflect the chain state at the time they are fetched. A screenshot or recorded artifact is not a new transaction.

### B. Verify recorded evidence

Requirements: Node.js 22 or later and pnpm 10.8.1. From a fresh checkout:

```sh
git clone https://github.com/ScapeXYZ/SettleLayer.git
cd SettleLayer
pnpm install --frozen-lockfile
pnpm verify:evidence
```

The offline command checks receipt and event consistency, benchmark records, the original Attempt 1 artifact hash, and reconciliation accounting. It makes no RPC calls and sends no transactions. A passing offline check confirms the recorded files are internally consistent; it does not independently establish blockchain inclusion or finality. The offline verifier does not ingest the separately retrieved setup receipts; its current output still labels the 662,346 setup-plus-settlement figure unverified. Use the linked [RPC setup receipt evidence](evidence/benchmark/task3-setup-receipts.json) and [SHA-256 manifest](evidence/benchmark/task3-setup-receipts.json.sha256) for that additional verification.

For separate read-only RPC verification, run:

```sh
pnpm verify:evidence:live
```

This needs Aevum Testnet RPC access and can be affected by provider availability, method support, or request limits. It reads recorded transactions; it does not broadcast transactions. The live evidence verifier is separate from the blocked live AI execution path described under [Limitations](#limitations).

### C. Developer and testnet setup

The supported local evidence viewer runs with the repository workspace:

```sh
pnpm install --frozen-lockfile
pnpm --filter web dev
```

Open http://localhost:3000. For a production build, run `pnpm --filter web build` then `pnpm --filter web start`.

**Aevum Testnet:** chain ID `44005` · HTTPS RPC [rpc-test.qday.info](https://rpc-test.qday.info) · [Explorer](https://explorer-test.qday.info) · [QDay faucet](https://faucet.qday.info) · gas token tQDAY · payment token tUSD8 (6 decimals). The [QDay faucet](https://faucet.qday.info) accepts a wallet address for test tQDAY and tUSD8. The challenge page lists up to 5 tQDAY once every 24 hours per address; check the faucet for its current claim instructions and limits. See the [QDay network guide](https://wiki.qday.info/Knowledge/technical/developer-guide/network-configuration) for network parameters. The evidence viewer requires none of these funds.

The live agent run is currently blocked because the official HTTPS RPC rejects the deprecated `eth_accounts` method used by the existing safety preflight. A compatibility correction has not been implemented. Do not bypass that gate. A fresh valid mandate and separate authorization would also be required before any future live execution. Never publish private keys, API keys, funded-account credentials, or signing secrets.

## Application preview

These are genuine screenshots from the accepted read-only frontend. The responsive mobile views are faithful crops of the accepted full-page screenshots; no displayed values or statuses were changed.

### Overview

![SettleLayer Overview at desktop width, showing the recorded six-request and two-settlement result](docs/images/overview-desktop.png)

*Overview · recorded Task 3 testnet evidence. The public app presents this evidence for inspection.*

### Execution

![Execution page showing service requests, spending limits, and the recorded Attempt 1 status](docs/images/execution-desktop.png)

*Execution · the recorded AI attempt failed report validation; this is not a successful autonomous live run.*

### Verification

![Verification page showing receipt increments, cumulative redemption, benchmark, and security regressions](docs/images/verification-desktop.png)

*Verification · checkpoint increment 0.010 tUSD8, closing increment 0.007 tUSD8, final cumulative redemption 0.017 tUSD8.*

*This accepted frontend screenshot predates retrieval of the four setup receipts and still shows the earlier unverified benchmark label. The supplemental RPC receipts now verify the full-lifecycle total; the frontend was not changed.*

<details>
<summary>Mobile screenshots</summary>

![SettleLayer Overview on a 390-pixel-wide mobile viewport](docs/images/overview-mobile.png)

*Overview mobile crop · responsive layout and recorded result.*

![SettleLayer Verification on a 390-pixel-wide mobile viewport](docs/images/verification-mobile.png)

*Verification mobile crop · live-read panel and responsive evidence layout. The displayed block and values are from screenshot capture time.*

</details>

## Who needs SettleLayer

- **Agent developers** who need their software to call paid APIs without making an onchain transfer for every request.
- **API and digital-service merchants** who need a signed payment commitment backed by funds reserved for an authorized session.
- **Owners** who want to delegate a defined budget to an agent without handing it unrestricted control of a wallet.

Instead of settling each service call onchain, SettleLayer reserves collateral under an owner-created mandate. The agent authorizes increasing cumulative amounts offchain. The merchant verifies each voucher and can redeem the accepted cumulative amount later. The vault limits payment to the authorized session and reservation; unused collateral can return to the owner's free balance under the close and claim-deadline rules. Service execution and voucher signing remain real costs, and settlement still uses onchain transactions.

SettleLayer differs from an ordinary agent wallet through merchant-specific collateral reservation, application budget controls, a cumulative signed voucher for each accepted service request, deferred merchant settlement, and owner recovery of unused collateral. Valid outstanding merchant claims survive mandate revocation; revocation prevents new sessions but does not erase those claims.

## Alignment with QDay

SettleLayer supports QDay's pay-per-request vision using tUSD8, QDay's six-decimal test stablecoin, programmable spending mandates, and cumulative settlement. Owners set merchant-specific spending limits; agents authorize each service request with an increasing signed voucher, and merchants redeem accumulated value later on Aevum.

## Demonstrated Aevum results

The deployed vault is on **Aevum Testnet, chain 44005**, and uses six-decimal tUSD8. The recorded, project-operated Task 3 merchant workflow completed six paid service requests and two settlement transactions:

| Recorded result | Amount |
|---|---:|
| Collateral reserved | 0.020 tUSD8 |
| Authorized and redeemed | 0.017 tUSD8 |
| Unused collateral released | 0.003 tUSD8 |
| Checkpoint payment increment | 0.010 tUSD8 |
| Closing payment increment | 0.007 tUSD8 |
| Final cumulative redemption | 0.017 tUSD8 |

Amounts are shown in tUSD8; the token has six decimals. These are testnet project records, not independent customer adoption. Service results and request records are offchain merchant records; transactions, receipts, signatures, decoded events, and recorded historical chain state are the onchain-verifiable parts.

**AI status:** The OpenAI Responses API integration is implemented. Recorded Attempt 1 selected services and paid for them, but its report failed validation; no validated live AI report was produced. Its financial reconciliation is recorded. The successful merchant workflow is not a successful autonomous live AI execution.

### Deployment and transaction evidence

The vault was deployed at block 5,222,653. Explorer source verification is unavailable; the deployed runtime bytecode was reproduced and matched on a local fork.

- Vault: [0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13](https://explorer-test.qday.info/address/0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13)
- Payment token tUSD8: [0x456569838f1d43009A91ebA4263147Afd7233483](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483)
- Deployment: [transaction](https://explorer-test.qday.info/tx/0xc9cca4a1884a3515514a2ca8e32cf9282dabcf6502500a70d8507967a70336d8)
- Token approval: [transaction](https://explorer-test.qday.info/tx/0x5c16f65e07cf28c435876480806dec781e53b92ee9c30f793774ddd2ee996fae)
- Deposit: [transaction](https://explorer-test.qday.info/tx/0xa060bcd6a1237e1e2d7a89ea2318dda68d90a26c992b4a1124b3ccabbef04bf0)
- Mandate creation: [transaction](https://explorer-test.qday.info/tx/0xd83e5d0518caf4ec33b8e850ab48173be572f3dfd6fd49cdc90141bf48917b9b)
- Session opening: [transaction](https://explorer-test.qday.info/tx/0x20ba941bd5610ced6e21aad1ddc430c05ac56bb28fda15fd7b3362e37bf7440e)
- Checkpoint redemption: [transaction](https://explorer-test.qday.info/tx/0x39305d7057bde4450ae86dc14035f1d59f3d64bb54a40eeb4e4783d49f5fe9ac)
- Closing redemption: [transaction](https://explorer-test.qday.info/tx/0xff9355c9e957d2bb4347d72676ca36e007eda9be79ac5767f1d19b74ec668ba7)

The complete records are in [merchant-run.json](evidence/merchant-run.json), [settlement receipts](evidence/receipts.json), [raw receipts](evidence/raw-receipts.json), [historical states](evidence/historical-states.json), [Attempt 1](evidence/attempts/attempt-20261209T203804448Z-f3fda0/agent-run.json), and [Attempt 1 reconciliation](evidence/attempts/attempt-1-reconciliation.json).

## How it works

1. **Owner funds and limits:** the owner deposits collateral and creates a mandate naming an authorized agent, merchant, cap, and validity period.
2. **Agent opens a session:** the authorized agent opens a session within that mandate's limits.
3. **Agent requests a service:** an application-budgeted runner selects an eligible service. The agent signs an EIP-712 voucher for the new cumulative amount; the model does not hold a private key.
4. **Merchant serves and records:** the merchant verifies authorization, signature, cumulative increase, and available session cap, then records the accepted request in its SQLite ledger and returns the service result.
5. **Merchant settles:** the merchant submits a cumulative voucher to the vault. Each redemption pays only the increment over the previously redeemed amount.
6. **Owner recovers remainder:** a closing redemption must carry a new cumulative voucher increment. If no higher voucher is submitted, outstanding collateral remains reserved and can be released after the claim deadline. Released funds return to the owner's free balance.

## Performance

| Benchmark | Gas | Classification |
|---|---:|---|
| Approval | 55,568 | Task 3 setup receipt, verified by read-only RPC |
| Deposit | 96,242 | Task 3 setup receipt, verified by read-only RPC |
| Mandate creation | 144,571 | Task 3 setup receipt, verified by read-only RPC |
| Session opening | 182,384 | Task 3 setup receipt, verified by read-only RPC |
| **Setup subtotal** | **478,765** | Four successful setup transactions |
| Task 3 checkpoint redemption | 74,437 | Recorded settlement receipt |
| Task 3 closing redemption | 109,144 | Recorded settlement receipt |
| **Settlement-only redemption total** | **183,581** | Two redemption transactions |
| **Verified full-lifecycle total** | **662,346** | Four setup + two settlement transactions |
| **Six direct transfers** | **271,626** | Recorded Task 2 benchmark; 45,271 gas each |
| Full lifecycle above six-transfer total | **390,720 (143.84%)** | This recorded six-request comparison |
| Settlement-only reduction | **32.41%** | `(271,626 - 183,581) / 271,626 × 100` |

The full-lifecycle total is verified against the four setup receipts in [separate RPC evidence](evidence/benchmark/task3-setup-receipts.json); the receipt response hashes are in its [SHA-256 manifest](evidence/benchmark/task3-setup-receipts.json.sha256). All four transactions succeeded on chain 44005, and their participants and Approval, Transfer, Deposited, MandateCreated, and SessionOpened events were checked. This is total gas for the recorded lifecycle, not a like-for-like production cost guarantee. It does not show that overall transaction costs are always lower.

A fixed-cost crossover calculation is `662,346 / 45,271 = 14.63`, or **15 whole requests** to exceed the observed fixed lifecycle gas under these assumptions: the same four setup transactions, exactly two redemption transactions, and 45,271 gas per direct transfer. This is calculated, not a measured break-even. Additional settlement checkpoints add gas and can raise the crossover count. Voucher signing, service execution, and other lifecycle costs are not included in gas.

## Security and regression evidence

The vault and runner enforce different parts of the spending boundary:

- **Reservation cap:** the vault reserves funds against an owner-created mandate and prevents redemption above the session's authorized amount.
- **Participants and domain:** the session snapshots its authorized agent and merchant; voucher signatures are validated against the EIP-712 domain, chain, and vault.
- **Cumulative replay rejection:** redemptions must increase beyond the prior cumulative amount, rejecting stale and replayed vouchers.
- **Over-cap and closed-session rejection:** amounts above the cap and redemption after closure revert.
- **Agent budget:** the runner separately checks service prices, run budget, and reservation before paid requests. This application limit complements, but does not replace, the onchain cap.
- **Owner isolation:** free collateral is owner-specific; administrators and other owners cannot spend another owner's vault funds.
- **Revocation:** revoking a mandate prevents new sessions; it does not erase valid outstanding claims from an already opened session.

The replay, over-cap, post-close, and agent-budget outcomes above are regression-test rejections, not live onchain refusal receipts. No live onchain refusal receipts are claimed; the recorded chain receipts document accepted settlement activity.

See the [vault implementation](contracts/src/SettleLayerVault.sol), [vault regression tests](contracts/test/SettleLayerVault.t.sol), [agent budget tests](packages/settlelayer-agent/test), [merchant tests](packages/settlelayer-merchant/test), and [recorded security regressions](evidence/security/agent-budget-regression.log). These are regression tests and project evidence, not an independent security audit.

The recorded Task 3 non-fork contract log reports 41 passed, 0 failed, and 0 skipped ([test log](contracts/test/evidence/task3-nonfork.log)). The latest included merchant review reports 34/34 passed with no skips ([review](packages/settlelayer-merchant/evidence/review-report.md)); the latest included offchain report records 7/7 passed with no skips ([test log](packages/settlelayer-merchant/evidence/final-offchain-tests.log)). A current agent-suite count report is not included in this checkout, so no agent test total is claimed. Fork-dependent tests are separate and environment-dependent; the non-fork totals do not represent fork-test results. The frontend's accepted browser checks were recorded separately; unavailable fresh browser checks are not represented as passing here.

## Architecture

The owner deposits collateral and creates a merchant-specific mandate. The authorized agent opens a capped session. The agent runner uses application budget controls to select services and sign cumulative EIP-712 vouchers; the OpenAI model does not hold signing keys. The merchant verifies and records requests, then redeems accumulated voucher value on Aevum. The public Next.js frontend reads evidence and chain state but cannot sign or spend.

```mermaid
flowchart LR
  Owner[Owner]
  Vault[SettleLayer vault]
  Agent[Authorized agent]
  Runner[Agent runner with budget controls]
  Model[OpenAI Responses API]
  Merchant[Merchant API with SQLite ledger]
  Service[Paid service]
  Chain[Aevum Testnet]
  Viewer[Public read-only frontend]
  Evidence[Recorded evidence]

  Owner -->|deposit collateral and create merchant-specific mandate| Vault
  Agent -->|open capped session under mandate| Vault
  Vault ---|deployed on| Chain
  Runner -->|select eligible service within app budget| Service
  Model -.->|service selection input| Runner
  Runner -->|sign cumulative EIP-712 voucher| Merchant
  Merchant -->|verify voucher and record accepted request| Evidence
  Merchant -->|service result| Runner
  Merchant -->|submit cumulative voucher for redemption| Vault
  Vault -->|redeemed payment increment| Merchant
  Vault -->|release unused collateral after close or claim deadline| Owner
  Viewer -->|read recorded evidence| Evidence
  Viewer -->|read-only state queries| Chain
```

## Developer setup and reproducibility

Use Node.js 22+ and pnpm 10.8.1. Install with the lockfile, then run the offline verifier:

```sh
pnpm install --frozen-lockfile
pnpm verify:evidence
```

The [live read-only frontend](https://settle-layer-mu.vercel.app) is also available online. To run it locally, use `pnpm --filter web dev`; the root `dev` script is an alias. Run the production frontend with `pnpm --filter web build` and `pnpm --filter web start`.

For component-specific configuration and execution boundaries, see the [agent guide](packages/settlelayer-agent/README.md), [merchant guide](packages/settlelayer-merchant/README.md), and [offchain signing and API guide](packages/settlelayer-offchain/README.md). Live agent procedures are not a public quickstart; the current RPC safety issue and separate authorization requirements must be resolved first.

## Technology and repository map

| Area | Implementation |
|---|---|
| Vault | Solidity, Foundry; frozen `SettleLayerVault` |
| Agent and signatures | TypeScript, Node.js, viem, EIP-712 |
| Merchant | Hono API, SQLite ledger, settlement worker |
| AI integration | OpenAI Responses API |
| Evidence frontend | Next.js, React, read-only recorded artifacts and RPC reads |
| Network and payment asset | Aevum Testnet, tUSD8 |

- `contracts/` — vault source, regression tests, and deployment artifacts.
- `packages/settlelayer-agent/` — budgeted agent runner and attempt records.
- `packages/settlelayer-merchant/` — merchant API, SQLite ledger, settlement, and evidence verification.
- `packages/settlelayer-offchain/` — shared voucher, configuration, and Responses API integration.
- `web/` — read-only evidence frontend and its browser/accessibility checks.
- `evidence/` — canonical receipts, transaction records, benchmarks, and reconciliation.
- `docs/` — specifications and judge/demo documentation.

## Limitations

- Attempt 1 selected and paid for services, but report validation failed. No validated live AI report or successful autonomous live AI execution is claimed. Attempt 1's financial reconciliation is recorded.
- The official Aevum HTTPS RPC rejects deprecated `eth_accounts`, blocking the current live agent preflight. The proposed compatibility correction is not implemented; do not bypass the existing safety gate.
- The public frontend is a read-only evidence viewer. It does not create mandates, open sessions, execute new AI tasks, or initiate payments.
- The merchant workflow is project-operated testnet activity using test tokens, not independent customer adoption or production usage.
- Explorer source verification is unavailable. Deployed runtime bytecode was reproduced and matched on a local fork.
- Early closure requires a new cumulative voucher increment. If the merchant does not submit a higher voucher, remaining collateral stays reserved until claim-deadline release rules allow return to the owner.
- Current EIP-712 vouchers use classical ECDSA signatures. Hybrid ECDSA + ML-DSA verification is a potential future direction, not implemented; no post-quantum security is claimed.
- The 15-request crossover is a fixed-cost calculation, not a measured break-even; additional checkpoints can raise it.

## What's next

Future work, not current functionality:

1. Complete a safe RPC compatibility correction and verify autonomous live AI execution under separate authorization.
2. Improve developer and merchant onboarding.
3. Measure full-lifecycle performance across request counts and checkpoint patterns with reproducible receipts.
4. Explore owner-controlled mandate management interfaces.
5. Evaluate QDay-supported post-quantum authorization mechanisms.

## Credits and license

SettleLayer builds on the original [Aevum Starter Kit](https://github.com/qday-io/aevum-starter-kit). The repository retains its [MIT license](LICENSE), the PQA Labs attribution, and third-party notices in [NOTICE.md](NOTICE.md).
