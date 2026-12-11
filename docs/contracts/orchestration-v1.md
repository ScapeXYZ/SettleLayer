# SettleLayer managed orchestration API v1

**Status:** shared integration contract, not deployment approval. This is the frontend/API boundary. It does not authorize live execution, fund movement, public exposure, or VPS changes. The existing agent runner and merchant settlement service remain the execution components.

## Transport and common rules

- Serve behind the approved HTTPS app origin and private service network. The browser calls the same-origin Next.js BFF, never this API directly.
- The BFF authenticates upstream with its server-only service bearer token. User-scoped endpoints also require the API-issued `__Host-settlelayer-session` cookie. Authorize every request against that session owner.
- JSON UTF-8, no-store, strict schemas, reject unknown fields. Request body limit: 16 KiB. Amounts are base-10 atomic-unit strings; tUSD8 has six decimals.
- Pin Aevum Testnet chain `44005`, token `0x456569838f1d43009a91eba4263147afd7233483`, vault `0xe04fc3639b0c0f4f30ea87237d82d9389bc6be13`, runtime hash `0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214`.
- Error body: `{ "error": "MACHINE_CODE", "message": "safe description" }`. Never include credentials, keys, stack traces, provider bodies, or model chain-of-thought.
- Mutations require exact Origin validation and CSRF protection. Scope every read and mutation to the authenticated owner. Rate-limit by owner and source IP.

## Readiness

`GET /healthz/live` returns a secret-free `200` while the API process can serve requests. The worker also exposes a private `/healthz/live` on its internal service port. Liveness is distinct from execution readiness.

`GET /healthz/ready` is reachable only through the private API path used by the BFF. Return no secrets:

```json
{"ready":true,"chainId":44005,"tokenDecimals":6,"tokenAddress":"0x456569838f1d43009a91eba4263147afd7233483","vaultAddress":"0xe04fc3639b0c0f4f30ea87237d82d9389bc6be13","vaultRuntimeHash":"0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214","workerAvailable":true,"signingServiceAvailable":true}
```

The BFF enables execution only when all identity/readiness fields match. Readiness also checks the durable kill switch and safe execution mode. Do not disclose secrets or unnecessary signer identity.

## Wallet authentication

### `POST /v1/auth/challenges`

Strict JSON:

```json
{"address":"0xOwnerAddress","chainId":44005,"action":"view_permissions","mandateId":"0x32-byte-mandate-id","budgetAtomic":"17000","taskDigest":"0x32-byte-keccak256"}
```

For `view_permissions`, omit run-only fields. For `run_task`, require all. `taskDigest` is Keccak-256 of UTF-8 JSON serialization `{task: trimmedTask, targetAddress: lowercasedAddress, mandateId, budgetAtomic}` using that property order. Return `{ "challengeId": "opaque one-use id", "message": "exact personal_sign message", "expiresAt": "ISO-8601 UTC" }`.

Bind the unpredictable, one-use nonce to normalized owner, chain, origin, action, mandate, budget, task digest, issue time, and expiry (maximum five minutes). Reject unknown fields and payload changes.

### `POST /v1/auth/sessions`

Request `{ "challengeId": "…", "address": "0xOwnerAddress", "signature": "0x65-byte-signature" }`. Recover the signer and atomically consume the matching, unexpired challenge. Set `__Host-settlelayer-session` as a host-only `Secure; HttpOnly; SameSite=Strict; Path=/` cookie; never return a user bearer token to JS. The BFF forwards only this cookie upstream.

### `GET /v1/auth/session`

Requires user session; returns `{ "address": "0xOwnerAddress", "expiresAt": "ISO-8601 UTC" }`.

## Owner mandates

### `GET /v1/mandates`

Requires session and returns only chain-derived mandates owned by its address:

```json
{"mandates":[{"mandateId":"0x32-byte-id","agent":"0xAddress","merchant":"0xAddress","limitAtomic":"1000000","usedAtomic":"250000","perTaskCapAtomic":"200000","expiresAt":"1800000000","revoked":false}],"coverage":{"fromBlock":"1","toBlock":"123","complete":false}}
```

Coverage is mandatory and must not imply complete enumeration unless supported. The worker still revalidates live mandate state before session opening and every paid request.

## Runs

API and worker independently verify pinned chain/runtime identity; mandate owner, configured agent/merchant, revocation, expiry, remaining capacity and cap; current free collateral; task schema; budget at a consistent block; and kill-switch state. Enforce `budgetAtomic <= min(perTaskCap, limit - used, free(owner))` at admission and before every paid call.

### `POST /v1/runs`

Requires session and `Idempotency-Key` header (UUID). Strict JSON:

```json
{"task":"A bounded task description","targetAddress":"0xSupportedTarget","mandateId":"0x32-byte-mandate-id","budgetAtomic":"17000","idempotencyKey":"same UUID as header"}
```

Verify the authenticated challenge was issued for this task digest, mandate and budget. Bind unique `(owner, idempotencyKey)` to a canonical request hash. Same-key/body replay returns the same run; same key with a different body returns `409 IDEMPOTENCY_CONFLICT`. Response `{ "runId": "stable opaque id", "status": "queued", "statusMessage": "safe status", "reportAvailable": false }`.

### `GET /v1/runs/{runId}`

Owner-scoped, uncached response `{ "runId": "…", "status": "queued|running|reconciling|pending_settlement|settled|failed|cancelled", "statusMessage": "safe status", "reportAvailable": false }`.

### `GET /v1/runs/{runId}/events` (optional)

Owner-scoped append-only progress with monotonic IDs and bounded retention. Exclude chain-of-thought, credentials, arbitrary tool arguments, and raw provider errors.

### `POST /v1/runs/{runId}/cancel`

Owner-scoped and idempotent. Response `{ "runId": "…", "status": "cancelling|reconciling|cancelled|settled|failed", "statusMessage": "safe status" }`. Stop new paid calls but retain and reconcile accepted obligations; do not claim cancellation complete early.

### `GET /v1/runs/{runId}/report`

Return `409 REPORT_NOT_READY` until an artifact is available. Then return schema `settlelayer.run-report.v1`:

```json
{
  "schemaVersion":"settlelayer.run-report.v1","validated":true,"summary":"Evidence-bounded summary",
  "financials":{"reservedAtomic":"20000","acceptedSpendAtomic":"17000","paidAtomic":"17000","returnedAtomic":"3000","decimals":6,"symbol":"tUSD8"},
  "settlementStatus":"pending|confirmed|failed|not_started",
  "serviceResults":[{"name":"service","status":"complete","summary":"actual result"}],
  "findings":[{"title":"finding","severity":"info|low|medium|high|critical","summary":"validated claim","evidence":["artifact reference"]}],
  "technical":{"sessionId":"0x…","transactionHashes":["0x…"],"artifactHash":"sha256:…"}
}
```

Values illustrate shape only. Build reports from durable runner artifacts, authenticated merchant ledger, and confirmed receipts/events. `validated` is true only after schema, provenance, paid-call ledger, voucher progression, chain receipts, and final session state are cross-checked. Report collateral release only after confirmed release. Preserve failed attempts and incomplete obligations.

## Operational invariants

- API, worker, and merchant are separate trust boundaries. API gets no OpenAI or signing key. Worker receives only its isolated agent identity; merchant settlement keys remain in merchant boundary. Prefer KMS/HSM or isolated signers over raw-key mounts.
- Worker reuses the existing runner and merchant settlement path; this contract creates no duplicate AI loop, voucher implementation, or settlement logic.
- Persist one-use challenge consumption, sessions, owner/idempotency binding, task digest, mandate/run relationship, lifecycle, lease, artifact hash, reservation, cumulative spend, merchant request IDs, hashes/receipts, cancellation and reconciliation state.
- Use SQLite transactions/unique constraints and persistent volumes with one worker replica, process lock/lease, recovery and backups. Multiple workers require an approved transactional queue/database change.
- On restart, reconcile runner journal, pending payment, merchant ledger, and chain before new work for affected owner/mandate. Never infer settlement from HTTP acceptance.
- Logs are structured and sanitized; omit cookies, tokens, signatures, keys, prompts/responses, raw task payloads and provider errors.

## Safe errors

Use `{error,message}` with appropriate HTTP status: `400 INVALID_REQUEST`, `401 AUTH_REQUIRED|INVALID_SIGNATURE|CHALLENGE_EXPIRED`, `403 OWNER_MISMATCH|INVALID_ORIGIN|KILL_SWITCH_ACTIVE`, `404 RUN_NOT_FOUND`, `409 IDEMPOTENCY_CONFLICT|MANDATE_UNAVAILABLE|REPORT_NOT_READY`, `413 REQUEST_TOO_LARGE`, `429 RATE_LIMITED`, `503 ORCHESTRATION_UNAVAILABLE|CHAIN_UNAVAILABLE|WORKER_UNAVAILABLE`. Do not leak other owners' records.

## Approval boundary

This contract does not approve deployment or execution. Claude/owner approval is required for hosting topology, identities, secrets, model/data policy, kill-switch operation, backup/recovery, and release gates. Keep execution disabled until approval and local-fork/isolation tests pass.
