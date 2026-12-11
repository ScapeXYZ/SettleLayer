# Frontend functional acceptance

Status reflects implementation evidence in this worktree. No live testnet transactions were submitted. Browser and wallet-provider acceptance has not been performed.

## Frontend refinement review — 2026-12-11

Workspace, Funds, and Permissions are the three app destinations. The workspace shows a wallet-aware next step, a clear managed-runner unavailable state, and the recorded project demonstration's financial result. The recorded figures are sourced from the generated Task 3 artifact and are labeled as project-operated evidence, separate from any connected wallet. Funds retain the existing approve/deposit/withdraw calls and receipt checks; Permissions retain actual create/read/revoke contract calls and put inspection/removal behind an advanced disclosure. Session lookup and wallet activity remain contextual links. Public Overview, Execution, and Verification routes remain available.

Automated checks run for this refinement: `pnpm --filter web typecheck` PASS; `pnpm --filter web build` PASS; `pnpm --filter web test:traceability` PASS; `pnpm --filter web test:contrast` PASS. `pnpm --filter web test:browser` was attempted twice (Chrome and Edge); both browser processes failed at startup with a fatal GPU process error (`exit_code=-1073741790`) before route checks or screenshots ran. The in-app browser runtime was also unavailable (no browser backends discovered). Therefore desktop/mobile screenshots, responsive sweep, Axe checks, navigation interaction, and wallet-provider acceptance remain BLOCKED by the local browser automation environment, not verified. No screenshot is claimed as captured.

The live managed-agent identities, task orchestration, complete owner permission enumeration, and report rendering remain unavailable for the reasons in the rows below. No UI state implies those capabilities are live.

| Feature | Component / protocol endpoint | Validation and actual behavior | Automated result | Manual browser | Testnet | Status / limitation |
| --- | --- | --- | --- | --- | --- | --- |
| Overview and Launch App | `src/app/page.tsx` → `/app` | Public recorded evidence remains wallet-independent; action opens app. | Not run | Not run | N/A | BLOCKED pending route acceptance |
| Wallet connect/disconnect/account/network | `WalletProvider.tsx`; injected provider and chain 44005 | Requests wallet connection; watches account/chain events; switch/add chain. | Not run | Not run | Not performed | BLOCKED pending real provider check |
| Balances | `/app`; `eth_getBalance`, ERC20 `balanceOf`/`allowance`, vault `free` | Shows unavailable/error separately; no reserved collateral inference. | Not run | Not run | Read-only RPC not verified this turn | BLOCKED |
| Approval/deposit/withdraw | `/app`; token `approve`, vault `deposit`/`withdraw`; `Deposited`/`Withdrawn` | Positive decimal amount and basic balance/free checks; awaits receipt; duplicate UI disable; event confirmation for vault actions. | Not run | Not run | No transaction sent | BLOCKED: provider simulation not explicitly performed; approval event verification incomplete |
| Mandate creation/inspection/revocation | `/app`; `createMandate`, `getMandate`, `revokeMandate`, `MandateCreated` | Address, positive limits, cap and future expiry checks; receipt event decode; lookup and owner-only revoke control. | Not run | Not run | No transaction sent | BLOCKED: revoke receipt event verification needs hardening |
| Sessions | Contract `getSession`; no UI | Contract requires agent for open; no invented owner action. Enumeration unavailable. | N/A | N/A | N/A | NOT IMPLEMENTED (session lookup/discovery UI) |
| Personal transaction history | Vault logs and authenticated backend records | No bounded log indexer/personal offchain API exists. | N/A | N/A | N/A | NOT IMPLEMENTED |
| Arbitrary transaction verification | Existing `/verification` recorded verifier | Recorded project evidence retained; arbitrary hash lookup not added. | Existing evidence verification not rerun | Not run | N/A | NOT IMPLEMENTED |
| AI Workspace / run details | Runner and merchant package; no secure orchestration endpoint | Explicitly reports execution unavailable; no misleading run action. | N/A | Not run | N/A | BLOCKED on approved authenticated hosted orchestration |
| Attempt 2 evidence | Generated evidence integration | Attempt 1 preserved; no access to Codex A worktree or unfinished artifact. | N/A | N/A | N/A | BLOCKED pending canonical Attempt 2 evidence |
| Responsive/accessibility/security/build | Existing app and checks | Not run in this implementation turn. | Not run | Not run | N/A | BLOCKED pending validation |

## Owner-operated testnet validation

Use a dedicated test wallet on Aevum Testnet (chain 44005) with tQDAY for gas and tUSD8 at `0x456569838f1d43009A91ebA4263147Afd7233483`. Confirm the vault runtime identity before testing. Visit `/app`, connect the wallet, confirm network and reads, then test a small exact approval, deposit, mandate creation with controlled agent/merchant addresses and a future expiration, mandate retrieval, revocation, and withdrawal no greater than the displayed `free(owner)` amount. Independently open each explorer receipt and verify the emitted event. Do not use a production wallet or treat a submitted hash as success. This instruction is not evidence that a transaction has been performed.
