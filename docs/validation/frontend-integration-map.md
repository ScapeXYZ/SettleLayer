# Frontend integration map

Network: Aevum Testnet (44005), RPC `https://rpc-test.qday.info`; tUSD8 uses 6 decimals at `0x456569838f1d43009A91ebA4263147Afd7233483`; frozen vault `0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13`. The frontend imports the generated ABI from `packages/settlelayer-offchain/src/generated/settleLayerVaultAbi.ts` and never changes the contract.

`publicClient` uses the official RPC directly in server code. In browsers it sends read-only JSON-RPC through `/api/aevum/read` because the official RPC is not browser-CORS enabled. That route allowlists chain/block/balance/code/call/log/transaction/receipt reads, restricts code/call/log access to pinned contracts, limits `eth_getLogs` to 1,000 blocks, and has no account, signing, send, or state-proof method. Wallet signing stays on the injected EIP-1193 provider. Chain 44005 is `0xabe5`.

| User operation | Existing implementation |
| --- | --- |
| Wallet connect/account/network | Injected EIP-1193 provider (`eth_requestAccounts`, `accountsChanged`, `chainChanged`); public RPC is viem HTTP and does not call `eth_accounts`. |
| Native/token balances | `eth_getBalance`; ERC-20 `balanceOf` and `allowance` at tUSD8; browser reads go through bounded `/api/aevum/read`. |
| Owner available collateral | Vault `free(owner)`; reserved amount is not safely enumerable as an aggregate. |
| Approve/deposit/withdraw | tUSD8 `approve(vault, amount)`; vault `deposit(amount)` / `withdraw(amount)`; receipt confirmation and vault event check. |
| Create mandate | Vault `createMandate(agent, merchant, limit, perSessionCap, expiresAt)`; decode `MandateCreated`; read back with `getMandate(id)`. |
| Inspect/revoke mandate | Vault `getMandate(id)`; owner-signed `revokeMandate(id)`, confirmed receipt. |
| Session open and lookup | Vault `openSession` is authorized to the mandate agent only. No owner session-opening action is exposed. Exact lookup is `getSession(id)`; recent owner discovery decodes indexed `SessionOpened` logs in 1,000-block requests, over a stated 10,000-block window. The frozen vault has no complete owner enumeration method. |
| Personal onchain history | `/activity` reads tUSD8 `Approval`; vault `Deposited`, `Withdrawn`, `MandateCreated`, `MandateRevoked`, `SessionOpened`; then `Redeemed` and `SessionClosed` for owner sessions found in that window. It resolves block timestamps and displays transaction hashes/block numbers. Offchain paid requests/vouchers require authenticated backend run records and are not inferred from chain events. |
| Transaction verification | `/verification` accepts arbitrary transaction hash, reads transaction/receipt/block through the pinned Aevum RPC, decodes only logs from the configured vault/token using the generated ABI, and labels unrelated/unsupported receipts unverified. Existing project-evidence verifier and records remain separate. |
| Browser RPC relay | Next route `/api/aevum/read`; method allowlist excludes account access, transaction submission, and proofs. Contract code/call/log requests are address-pinned; event chunks are ≤1,000 blocks. Wallet signing is never proxied. |
| Agent execution/merchant | Existing `packages/settlelayer-agent/src/runner.ts`, merchant HTTP/app service, and offchain voucher package. These are not authenticated hosted per-user orchestration. `/api/orchestration/*` is an allowlisted same-origin BFF that requires explicit approval and HTTPS endpoint configuration; no approved service is configured, so live execution remains unavailable. |
| Settlement | Existing merchant settlement engine and vault `redeem` / `releaseUnused`; frontend does not duplicate these. |
| Historical demonstration | Generated `web/src/generated/evidence.json`, recorded Attempt 1 and existing evidence verifier. Kept separate from connected account reads. |
| AI report | `ManagedRunWorkspace` validates the response schema and displays actual report financials, service results, findings, session/receipt hashes, and settlement status. It only runs when the orchestration API reports configured and ready. No report is synthesized when unavailable. |

Frozen vault capabilities relevant to product: `deposit`, `withdraw`, `free`, `createMandate`, `getMandate`/`mandates`, `revokeMandate`, agent-authorized `openSession`, `getSession`/`sessions`, `redeem`, `terminateSession`, `releaseUnused`; events include `Deposited`, `Withdrawn`, `MandateCreated`, `MandateRevoked`, `SessionOpened`, `Redeemed`, `SessionClosed`, and `SessionTerminated`. Vault has no owner mandate/session enumeration methods. Personal history is bounded to a recent event window and does not claim full indexing.

### Boundaries

The existing agent runner and merchant service do not supply wallet-signature authentication with replay protection, durable per-user run state, multi-user isolation, or an approved hosted endpoint. The app therefore reports AI execution unavailable; it neither exposes localhost services nor presents a fake run control. No Attempt 2 data is read from another worktree.
