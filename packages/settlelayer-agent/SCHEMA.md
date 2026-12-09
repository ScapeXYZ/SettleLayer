# Agent run artifact schema

The canonical runtime schema is `src/index.ts` (`SCHEMA_VERSION` 1.0.0). Artifacts are JSON and all uint values are canonical decimal strings; accounting comparisons use `BigInt`.

## Artifact contents

- `metadata` identifies run, attempt, model, chain, target, and timestamps.
- `lifecycleStatus` distinguishes pre-session failure, opened-but-unregistered, registered, interrupted, payment reconciliation, pending settlement, failed, and completed.
- `session` is nullable when execution failed before the session-open transaction was confirmed.
- `events` is an ordered append-only lifecycle record. IDs are unique; accepted paid calls bind one-to-one to evidence. Retries reuse the original request ID and add no obligation.
- `evidence` contains validated merchant arguments, normalized result, voucher cumulative amount and signature, request ID, and observed block.
- `financialObligations` records payments accepted by the merchant whose intelligence response was unusable. It defaults to an empty array when reading older Task 4A artifacts.
- `budget` enforces reservation/session equality, accepted spend <= run budget <= reservation, exact remaining budget, redeemed <= accepted, and redeemed plus released <= reservation. Completion requires final redemption equal accepted spend and all unused reservation released.
- `closeAuthorization` retains the exact integer Unix expiry signed under EIP-712 as `expiresAtUnix`; ISO expiry is informational.
- `settlementReceipts` permits checkpoint receipts followed by final redemption/closure.
- `report` stores only validated findings; the terminal `run_completed.report` must structurally equal it.
- `transcript` is bounded and contains no provider reasoning or raw provider response. Token usage contains actual provider counts.

## Lifecycle and compatibility

Existing Task 4A fields and event names remain usable. `financialObligations` is additive and defaults to `[]` on parse, so prior artifacts remain readable. The completed lifecycle is stricter: it requires registration, at least three accepted paid calls before close, a validated report, accepted signed close, confirmed final settlement, and exact accounting. Earlier terminal artifacts that claimed completion without these facts will now fail validation. Close authorization's Unix expiry is optional for older non-completed artifacts, but required to validate a successful completion.

An interrupted attempt is retained in its original directory and its index row becomes `interrupted`; recovery appends an interruption event and never overwrites event history. A pending payment journal blocks starting another attempt until exact idempotent reconciliation resolves it. At most three attempt rows are accepted.

## Citation limits

Citation paths traverse own properties only, reject prototype-related segments, and allow array indexes. Values are bounded JSON-compatible structures and compared by structural JSON equality. A matching citation proves only that the cited value occurs at the path in the normalized evidence. It does not validate broader narrative, causality, or interpretation; unsupported findings remain rejected with bounded reasons.

## Verification boundary

Schema validation checks internal consistency only. It does not verify EIP-712 signatures, chain receipts, merchant ledger contents, or settlement events. Those checks belong to `src/verifier.ts` and the subsequent evidence-verifier invocation. Transcript claims remain recorded claims even when adjacent chain facts are cryptographically verified.

All persisted text and tool outputs are bounded and sanitized; public transaction hashes and signatures are retained. Filtering cannot guarantee that no secret appears in content. Curated secret scanning and human review remain required before sharing evidence.
