# Task 4A: Agent run and evidence schema (v1.0.0)

The executable contract is `@settlelayer/agent-contract` in `packages/settlelayer-agent/src/index.ts`. It is a data contract only; it does not run tools, sign, submit transactions, or prove chain facts. JSON objects reject unknown keys. Text and arrays have explicit bounds. Quantities, token amounts, balances, blocks, and cumulative values use canonical unsigned decimal strings. Addresses, bytes32 values, public signatures, and timestamps have strict formats. A schema pass does not verify EIP-712 signatures, merchant voucher acceptance, RPC responses, transaction receipts, or chain state; the subsequent evidence verifier must do that work.

## Artifact layout and lifecycle

The future `evidence/agent-run.json` has top-level `metadata`, `lifecycleStatus`, nullable `session`, ordered `events`, paid `evidence`, `budget`, nullable signed `closeAuthorization`, `settlementReceipts`, nullable structured `report`, sanitized `transcript`, and aggregate actual `tokenUsage`. Synthetic examples live only in `packages/settlelayer-agent/test/fixtures/` and are explicitly labeled; they are not live evidence.

Every event carries the same `runId` and `attemptId` as top-level metadata, a unique ID, contiguous one-based sequence, and nondecreasing timestamp. A run starts with `run_started`. `tool_requested` holds only validated arguments. Unknown and malformed requests are represented by `tool_rejected` with bounded tool name, reason and rejection code; raw arguments are never stored. `tool_retry` repeats the original request ID and adds no accepted price or evidence.

Lifecycle states distinguish pre-session failure, session opened but not registered, registered session, interrupted run, failed run, pending settlement and completed run. Session metadata can be null when failure or interruption occurs before opening. A successful `completed` artifact requires an opened and registered session, at least three accepted paid calls, a validated final report, a signed close request accepted under the same request ID, confirmed final redemption with closed status, and reconciled final accounting. A pending receipt is represented by `settlement_pending`; it is not a confirmed receipt.

## Merchant tools and paid evidence

The model-facing names are exactly `address_summary`, `token_flows`, `contract_check`, and `get_budget`. The first three use the merchant's committed response shapes from `packages/settlelayer-merchant/src/intelligence.ts` and `API.md`:

- `address_summary`: pinned block/hash, classification and its basis, range, outgoing transaction count, native balance, tUSD8 address/decimals/base balance/display balance, and in-range transfer totals/count.
- `token_flows`: pinned block/hash, token metadata, inclusive range, inbound/outbound totals, count and up to ten counterparties with directional totals/counts.
- `contract_check`: pinned block/hash, contract flag, bytecode length/hash, bounded opcode indicators and interpretation.

Prices are the merchant's fixed atomic tUSD8 values: 2000, 5000 and 3000 respectively. Paid evidence preserves validated arguments, request/evidence IDs, observed block, price, cumulative voucher amount, public voucher signature, and normalized result. Each accepted paid event and evidence record must map one-to-one; tool/result kind, target, observed block, signature and arguments must agree. Acceptance-order cumulative amounts are reconciled with BigInt; accepted prices sum to `acceptedSpend`. This schema relationship does not cryptographically validate the public signature.

`get_budget` is read-only. Its argument object is empty and its output is a `BudgetSnapshot`; it has no voucher, price, cumulative amount, accepted obligation, evidence ID or observed-block requirement. It never enters the paid evidence list.

## Accounting and settlements

`session.reservation` is the collateral cap and equals `budget.reservation`. `runBudget` cannot exceed reservation. `acceptedSpend` cannot exceed run budget. `remainingRunBudget = runBudget - acceptedSpend`. Confirmed `redeemedAmount` cannot exceed accepted spend; redeemed plus released collateral cannot exceed reservation. For successful completion, redeemed amount equals accepted spend and released collateral equals reservation less redeemed amount.

Offchain payment acceptance and onchain settlement are separate. Successful paid HTTP output records an accepted offchain obligation only; it does not confirm settlement. `settlementReceipts` can contain checkpoints and final redemption/release receipts, each with confirmed status, cumulative redeemed amount, incremental payment, close status, block and release amount. Incremental payments reconcile between receipts. Only confirmed receipts contribute to onchain redeemed/released totals. A pending broadcast, HTTP response, or close acceptance is not a confirmed receipt.

## Reports and citations

Final reports contain summary, validated findings and bounded rejected findings. A validated finding contains at least one citation `{evidenceId, field, value}`. Field paths can traverse object properties and numeric array indexes. Resolution uses own properties only; prototype-related segments are rejected. Citation values are bounded JSON values and compared structurally, independent of object key order. Accepted findings in each `report_validation` event and the final report are both resolved against evidence; final accepted findings match the latest validation event.

Rejected findings can retain malformed bounded JSON and explicit rejection reasons, including malformed citations or unknown evidence, for audit. They are never promoted to validated claims. A matching citation only establishes that the cited value appears in the recorded normalized result. It does not prove that arbitrary narrative or causal interpretation is true. Factual claims should state what the fields show; unsupported interpretation must be rejected or clearly framed as analysis rather than fact.

## Attempts, failures, frontend and versioning

`evidence/attempts-index.json` uses `{schemaVersion,runId,attempts:[{attemptId,index,status,startedAt,finishedAt,artifactPath,failureCode}]}`. At most three attempts are permitted. IDs are traversal-safe; indexes are unique, ordered, contiguous and one-based; paths are unique and exactly `evidence/attempts/<attemptId>/agent-run.json`. Running attempts have no finish time; all other states have one. Only failed attempts have a failure code. An interrupted attempt keeps its artifact and index row intact; recovery appends a new attempt with a new ID and path. The old artifact remains available to reconcile whether an interrupted payment or transaction later completed. Never overwrite an earlier attempt.

Frontends should validate the complete artifact before display, preserve event order, show accepted obligations separately from confirmed settlement, and render only validated findings with resolved citations. `schemaVersion` is exact `1.0.0`; incompatible changes require a new major version and migration/reader plan. Strict readers reject even unknown minor additions, so coordinated rollout is required.

Schema filtering and format checks cannot guarantee that text has no secret. Persist only normalized tool results and validated arguments; never persist provider authorization headers, credentials, raw environment values or unsanitized provider responses. Public voucher signatures and transaction hashes are permitted. Run curated secret scanning on the exact review artifact before distribution, and retain that scan result with the test/typecheck outputs.
