# Frontend functional acceptance

Status reflects implementation evidence in this worktree. No live testnet transactions were submitted. Browser and wallet-provider acceptance has not been performed.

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
