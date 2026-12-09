# SettleLayer Task 3 final merchant review

## Findings-to-fixes

| Finding / requirement | Correction and evidence |
| --- | --- |
| Close protocol was an unconfigured placeholder | Implemented the exact `CloseRequest` typed data and HTTP body, strict expiry window, agent recovery, ordered onchain checks, payload replay protection, atomic close persistence, 202 response and signed-close status. See `src/app.ts`, `src/ledger.ts`, `API.md`. |
| Close races with paid requests | Both flows use the same persistent per-session lock. A test holds paid research in flight, starts close, then releases payment; close waits, accepts the updated cumulative amount, and later payments are rejected with 409 `session_closing`. |
| Duplicate close after success/restart | `(sessionId, requestId)` and exact payload hash plus complete signed fields are stored in `close_requests`. Exact retries return the stored 202 without calling the settler again, including after onchain closure and process restart. |
| Equal cumulative close would revert | No equal-cumulative redemption is sent. Local status becomes `closed_offchain`; onchain status remains Open and the remaining reservation is releasable by anyone through `releaseUnused` strictly after `claimDeadline`. |
| Status and evidence omitted signatures | Status returns lifecycle, actual onchain status/redeemed, highest accepted amount and settlement hashes; it exposes no voucher or close signature. Optional `evidence/merchant-run.json` verification reconstructs the close digest, recovers the signer, and evaluates expiry at recorded acceptance time. |
| Fresh RPC reads were cached | Disabled block-number caching for latest session reads; deployment domain tuple decoding was corrected based on the local fork integration. |
| Expiry clock skew | Enforced inclusive `merchantNow <= expiresAt <= merchantNow + 300`. The 60-second tolerance is documented as an operational clock-accuracy budget, not an extra grace period. The service fails closed outside the explicit bounds. |
| Initial registration with prior redemption | Remains rejected as `409 prior_redemption_untracked`; no historical service ledger is fabricated. |

## Close protocol and status

The signed close request proves that the session's snapshotted agent asked the merchant API to close and acknowledged the final cumulative amount. This protects an active session from third-party premature closure. It is a merchant API control; the vault does not know about this signature and provides no onchain guarantee from it. The vault separately verifies the agent voucher and merchant caller for `redeem(..., close=true)`.

Request body is `{ requestId: bytes32, finalCumulativeAmount: decimal string, expiresAt: safe integer Unix seconds, signature: 65-byte hex }`; session ID comes from the path and merchant comes from merchant configuration. Verification order is registration, expiry, recovered snapshotted agent, current onchain session and merchant identity, exact highest cumulative amount, then replay/payload check. Responses: unregistered 404; expiry/signature 401; amount, conflict, non-open or closing 409; RPC failure 503; accepted request 202 `{ "status": "closing" }`.

The exact typed fields are `sessionId, merchant, finalCumulativeAmount, requestId, expiresAt` with types `bytes32,address,uint256,bytes32,uint64`; domain is `SettleLayer Merchant API`, version `1`, chain `44005`, configured vault. Domain and primary type differ from Voucher in both directions. Only EOA signatures are supported; ERC-1271 is not.

SQLite `close_requests` persists session/request IDs, payload hash, merchant, final amount, expiry, complete signature, digest, original acceptance timestamp and stored response. Amounts and timestamps are decimal `TEXT`. `acceptCloseRequest()` writes the request and transitions lifecycle to `closing` in one SQLite transaction. The current schema creates this table on startup; existing databases migrate additively without clearing request or settlement records.

The signed-close `expiresAt` is checked against the injected merchant clock. The stated 60-second skew tolerance means the clock must be accurate to within that operational budget. It does not lower the accepted expiry bound or extend the maximum lifetime; if clock uncertainty exceeds 60 seconds, operators should synchronize before serving requests. No post-expiry grace is accepted.

## API schemas and run procedure

All current request and response schemas, prices and status semantics are in [`API.md`](../API.md). The owner preflight and exact six-call, checkpoint-confirmation and signed-close commands are in [`LIVE-RUN.md`](../LIVE-RUN.md). The sequence totals 17,000 units against a 20,000 reservation; expected unused reservation is 3,000. No live run or live broadcast was performed. Local fork testing did exercise signed HTTP closure.

## Persistence and settlement

Tables are `sessions`, `request_records`, `close_requests`, `session_locks`, `settlements`, `settlement_meta`, and `operational_failures`. Full uint128/uint256 values use canonical decimal TEXT. Paid response and ledger persistence remain atomic. Session locks serialize registration, requests and close; a separate persistent nonce lock serializes legacy settlement transactions. Pending transaction intent and deterministic hash survive restart; raw signed transactions are never persisted. Transport failures and receipt timeouts remain ambiguous/pending. Confirmed reverted receipts record gas expenditure. Background errors persist sanitized codes.

Reconciliation supports checkpoint crossings, `serviceEnd`, signed agent closure, forced close when remaining claim margin falls below 300 seconds, shortened deadlines, and permissionless reservation release after deadline. A session already closed onchain returns an exact stored close result only for the matching replay; otherwise the API reports that it closed without a recorded close result.

## Test and evidence results

- Merchant suite with the actual deployed vault fork and signed HTTP close: **34/34 passed**, 0 failed, 0 skipped. This includes six paid HTTP requests, confirmed 10,000-unit checkpoint before continuing, signed close at 17,000, confirmed closing redemption and 3,000 unused units.
- Concurrent accounting: one accepted / 19 rejected for 20 simultaneous identical cumulative requests; a separate safe-sequencing case accepted all 20 and conserved the exact ledger total.
- Off-chain suite: **7/7 passed**; includes `signCloseRequest`, independent `hashTypedData` digest equality, domain separation in both directions, chain/vault separation and bigint/six-decimal tests.
- TypeScript checks: merchant and off-chain passed.
- Task 2 programmatic verifier: **PASS**, all 8 receipts and 12 historical snapshots; total gas `3,145,552`, redundant approvals retained. Signed-close evidence is checked when `evidence/merchant-run.json` exists. No live merchant-run file exists because the live run was not performed.
- Frozen source/tag/ABI check: source SHA-256 `E7144DA115C26DF056B03B59CE145E1710F5E2829717884E587497F2214F00E4` MATCH; tag resolves to `ec03c1f185a6d03f0c02e127cb916f6676e014fa`; complete Foundry artifact SHA-256 `D76F9EBBB1CDDEF1FB586E9E952A5CB4292FBA38418C500E14C817558C7E5ED0`; canonical extracted ABI SHA-256 `880AC9C99DE52FD1705F47EFA58BD72BE72772B65F98F11B8226746D2C13DDB4`; generated ABI source SHA-256 `819F78720D147577B982A30617A5AE30F074E63F169E97CF9F2C6DBC2E253DE9`; 65 ABI entries, structurally equal.
- Dependency versions: Hono `4.13.18`, Zod `4.6.7`, viem `2.57.12`, OpenAI SDK `7.71.0` (existing off-chain package), TypeScript `5.9.3`, tsx `4.23.15`, Node types `22.20.5`; Node runtime `24.14.1` with built-in `node:sqlite`.
- Official references: [Node.js v24 SQLite](https://nodejs.org/docs/latest-v24.x/api/sqlite.html), [Hono validation](https://hono.dev/docs/guides/validation), [viem typed-data signing](https://viem.sh/docs/accounts/local/signTypedData), [viem typed-data recovery](https://viem.sh/docs/utilities/recoverTypedDataAddress), [OpenAI API quickstart](https://developers.openai.com/api/docs/quickstart), and [OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling). No paid OpenAI request was made.

Raw logs are in this directory: `final-merchant-tests.log`, both TypeScript logs, `final-offchain-tests.log`, `final-task2-verification.log`, `final-abi-verification.log`, and the redacted `final-gitleaks.log`.

## Secret-scan incident and final scan

The previous accidental workspace scan, including root `.env`, remains documented. That invocation was redacted and its output/report discarded; no credential values were printed or saved. Root `.env` has not been read, copied or scanned again.

The final Gitleaks scan was run against a sanitized temporary directory containing only archive-approved source and evidence files. Ten generic-key matches all resolved to the public tUSD8 address `0x456569838f1d43009A91ebA4263147Afd7233483` in explicit config, test or public evidence lines; no Gitleaks exception/baseline was applied. The final ZIP excludes `.env`, private keys, credentials, SQLite files, `node_modules` and unrelated files.

No commit, push, new contract deployment, live broadcast, frontend, autonomous agent or paid LLM request was made.
