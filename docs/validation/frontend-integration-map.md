# Frontend integration map

Network: Aevum Testnet (44005), RPC `https://rpc-test.qday.info`; tUSD8 uses 6 decimals at `0x456569838f1d43009A91ebA4263147Afd7233483`; frozen vault `0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13`. The frontend imports the generated ABI from `packages/settlelayer-offchain/src/generated/settleLayerVaultAbi.ts` and never changes the contract.

| User operation | Existing implementation |
| --- | --- |
| Wallet connect/account/network | Injected EIP-1193 provider (`eth_requestAccounts`, `accountsChanged`, `chainChanged`); public RPC is viem HTTP and does not call `eth_accounts`. |
| Native/token balances | `eth_getBalance`; ERC-20 `balanceOf` and `allowance` at tUSD8. |
| Owner available collateral | Vault `free(owner)`; reserved amount is not safely enumerable as an aggregate. |
| Approve/deposit/withdraw | tUSD8 `approve(vault, amount)`; vault `deposit(amount)` / `withdraw(amount)`; receipt confirmation and vault event check. |
| Create mandate | Vault `createMandate(agent, merchant, limit, perSessionCap, expiresAt)`; decode `MandateCreated`; read back with `getMandate(id)`. |
| Inspect/revoke mandate | Vault `getMandate(id)`; owner-signed `revokeMandate(id)`, confirmed receipt. |
| Session open | Vault `openSession` is authorized to mandate agent only. No owner session-opening action is exposed. Session lookup is `getSession(id)`; complete owner enumeration requires a bounded event indexer not present here. |
| Agent execution/merchant | `packages/settlelayer-agent/src/runner.ts`, merchant `packages/settlelayer-merchant/src/http-server.ts` and `src/app.ts`, offchain voucher package. These are local/server interfaces, not authenticated hosted per-user orchestration. No browser execution endpoint is exposed. |
| Settlement | Existing merchant settlement engine and vault `redeem` / `releaseUnused`; frontend does not duplicate these. |
| Historical demonstration | Generated `web/src/generated/evidence.json`, recorded Attempt 1 and existing evidence verifier. Kept separate from connected account reads. |
| Transaction lookup | Public RPC transaction/receipt calls. Arbitrary transaction verification UI is not implemented yet; recorded verification remains available. |

Frozen vault capabilities relevant to product: `deposit`, `withdraw`, `free`, `createMandate`, `getMandate`/`mandates`, `revokeMandate`, `openSession`, `getSession`/`sessions`, `redeem`, `terminateSession`, `releaseUnused`; events include `Deposited`, `Withdrawn`, `MandateCreated`, `MandateRevoked`, `SessionOpened`, `Redeemed`, `SessionClosed`. Vault has no owner mandate/session enumeration methods. RPC event pagination and index coverage must be added explicitly before claiming a complete personal activity feed.

### Boundaries

The existing agent runner and merchant service do not supply wallet-signature authentication with replay protection, durable per-user run state, multi-user isolation, or an approved hosted endpoint. The app therefore reports AI execution unavailable; it neither exposes localhost services nor presents a fake run control. No Attempt 2 data is read from another worktree.
