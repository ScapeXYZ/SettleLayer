# Managed orchestration: approval contract

## Decision requested from Claude

### Fastest secure implementation using the existing services

Approve a thin control plane around the existing execution path; do not replace the agent runner, merchant API, or settlement worker.

1. Keep `packages/settlelayer-agent` as the only task executor. Add an authenticated job-consumer entry point that calls its existing `runAgentAttempt` library and recovery/finalization functions with a validated per-run owner, mandate, target, budget, and opaque run ID. Keep its current evidence journal and verifier. Do not create a second model/tool loop or a second voucher implementation. Run one worker replica initially so the runner's existing SQLite attempt journal and pending-payment recovery remain single-writer; place its state on an encrypted persistent volume with backups and a process lock. Add a durable job row and idempotency constraint to that same service store, or use the deployment's existing managed Postgres if SQLite persistence/backup is not available.
2. Keep `packages/settlelayer-merchant` as a separate private service. Its existing `/v1/sessions/register`, paid endpoints, `/v1/sessions/:id`, and signed `/close` API remain the merchant boundary. Its existing `src/settlement/settler.ts` remains the only component that submits merchant settlement transactions. Do not move the merchant signing key into the runner or web service.
3. Put a small authenticated orchestration API in front of the runner, in the existing agent service deployment. The Next.js `/api/orchestration/*` route remains the browser's same-origin entry point. It performs the current request/origin checks, then authenticates to the private API with a server-only service credential (or platform mTLS). Never send that credential or either private service URL to browser JavaScript. The API owns wallet challenge/session cookies, per-owner authorization, job idempotency, cancellation requests, and report retrieval; the worker owns job execution. Keep the first deployment single-region and single-worker rather than adding a new general-purpose workflow platform.
4. Give the runner a dedicated, allowlisted managed agent address and the merchant a separately allowlisted address. A user's onchain mandate must explicitly bind that agent and merchant; reject unrecognized identities. The API reads the mandate and `free(owner)` from the pinned Aevum RPC before queueing, while the runner independently repeats the checks immediately before opening a session and before each paid call. Use the existing agent and merchant key isolation. For the first hosted testnet deployment, mount their distinct keys from the current secret manager into separate restricted service identities; use a KMS/HSM-backed signer when already available. Never copy the keys into the Next.js app, database, image, task report, or logs.
5. The runner calls the existing merchant HTTP API and settlement worker; after the task it calls the existing reconciliation/finalize path and verifier. Build a report from the runner artifact, merchant ledger/status, and confirmed vault receipts. Only mark settlement confirmed after the existing verifier cross-checks all three. Retain failed attempts, pending obligations, and recovery state. The frontend readiness gate stays closed until the exact deployment identity and full local-fork rehearsal pass.
6. Deployment order: (a) run the existing agent, merchant, and offchain package checks and local-fork runner-to-merchant settlement rehearsal; (b) deploy the merchant privately with its existing isolated config and settlement key; (c) deploy the one-replica runner/API privately with persistent state and its separate agent key; (d) deploy the Next.js BFF with only the internal API origin and service credential in server-side secret configuration; (e) confirm health, pinned code hash, token, chain, managed identities, recovery, and owner-isolation checks; (f) obtain Claude/owner approval for paid model requests and a disposable-wallet testnet run before enabling those actions. No frozen-vault change or production website deployment is part of this proposal.

Approval needed: confirm this reuse plan, the existing deployment host/private network and secret manager, the agent/merchant identity pair, the one-worker persistence choice, the model/data policy, and whether a paid API request plus a disposable-wallet testnet run may be authorized after local-fork acceptance. Until then, keep live execution disabled.

Approve or provide the following before live execution can be enabled:

1. An authenticated HTTPS orchestration origin for the app's same-origin BFF, with a named operator and environment (testnet only for the first release).
2. The server-side `SETTLELAYER_ORCHESTRATION_URL` value, `SETTLELAYER_ORCHESTRATION_SERVICE_TOKEN` provisioning/rotation owner, and deployment ownership for the Next.js BFF. Set `SETTLELAYER_ORCHESTRATION_APPROVED=true` only after approval. The token must be a high-entropy value of at least 32 characters, rotated from the secret manager, and scoped only to the private orchestration API. Do not use a `NEXT_PUBLIC_*` variable for private service origins or credentials.
3. Managed agent and merchant addresses plus their ownership/verification source. The UI reads identities from the owner's current onchain permission and does not silently substitute addresses.
4. KMS/HSM or isolated signing-service ownership for agent voucher/session keys and merchant settlement keys. Provide no private keys to the browser, worker environment files, run reports, or ordinary logs.
5. Secret-manager ownership for model credentials, the model allowlist, supported task schema, budget defaults, and data-retention policy.
6. Durable job database/queue, worker lease and recovery operator, backup/restore procedure, service SLO, rate limits, alerting, and incident contact.
7. Approval of the security/release gates in the secure orchestration integration note, including multi-owner isolation, idempotency/replay, cancellation and crash-recovery tests, and a local-fork end-to-end settlement rehearsal.

Until all items are supplied and the service is deployed, the frontend reports live execution unavailable and sends no task requests. Recorded execution remains accessible.

## Frontend API contract

The app talks only to `/api/orchestration/*`, a same-origin Next.js route handler. Set `SETTLELAYER_ORCHESTRATION_URL` on the Next.js server to the approved upstream HTTPS base URL, `SETTLELAYER_ORCHESTRATION_SERVICE_TOKEN` to the private API's high-entropy service credential, and `SETTLELAYER_ORCHESTRATION_APPROVED=true` only after approval. The token is added server-side as an `Authorization: Bearer` header and is never forwarded from or returned to the browser. The BFF readiness endpoint calls upstream `/healthz/ready`; it enables the live form only when chain ID, token decimals/address, frozen-vault address/runtime hash, worker, and signing service all report the expected ready state. The BFF allowlists methods and paths, checks POST origin, caps JSON bodies at 16 KiB, forwards only the upstream-issued user session cookie and a validated idempotency key, disables caching and redirects, and strips all other inbound headers. The upstream must issue a host-only `Secure; HttpOnly; SameSite=Strict; Path=/` cookie suitable for this reverse proxy. Do not enable permissive CORS.

All amounts in API payloads are decimal strings in token atomic units. The initial deployment is pinned to Aevum Testnet chain `44005`, tUSD8 address `0x456569838f1d43009A91ebA4263147Afd7233483`, six decimals, and the unchanged vault address `0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13`.

`GET /healthz/ready` is unauthenticated and returns only readiness metadata (no secrets): `{ "ready": true, "chainId": 44005, "tokenDecimals": 6, "tokenAddress": "0x456569838f1d43009A91ebA4263147Afd7233483", "vaultAddress": "0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13", "vaultRuntimeHash": "0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214", "workerAvailable": true, "signingServiceAvailable": true }`. The BFF compares these against its pinned values; an unready response disables live execution.

### Wallet challenge

`POST /v1/auth/challenges`

```json
{
  "address": "0xOwner",
  "chainId": 44005,
  "action": "view_permissions | run_task",
  "mandateId": "0xBytes32 (run_task only)",
  "budgetAtomic": "17000 (run_task only)",
  "taskDigest": "0xKeccak256 over task, supported targetAddress, mandateId, and budgetAtomic (run_task only)"
}
```

Return `{ "challengeId": "opaque one-use ID", "message": "exact EIP-191 personal_sign text", "expiresAt": "ISO-8601 UTC" }`. The message must bind the exact normalized owner, chain, origin, action, mandate, budget, task digest, nonce, issue time, and expiry. Nonces are unpredictable, one use, and expire within five minutes. Reject any payload that differs from its issued challenge.

`POST /v1/auth/sessions` body `{ "challengeId": "…", "address": "0xOwner", "signature": "0x…" }`. Recover the signer, atomically consume the challenge, then issue `__Host-settlelayer-session` with `Secure; HttpOnly; SameSite=Strict; Path=/` and no `Domain`. Do not return a bearer secret to browser JavaScript. Every later read and write must authorize the cookie owner; re-check origin/CSRF protections on mutations.

### Permissions and runs

`GET /v1/auth/session` returns `{ "address": "0xOwner", "expiresAt": "ISO-8601 UTC" }` for the authenticated session.

`GET /v1/mandates` returns `{ "mandates": [...], "coverage": { "fromBlock": "…", "toBlock": "…", "complete": false } }`. Each item contains `{ "mandateId", "agent", "merchant", "limitAtomic", "usedAtomic", "perTaskCapAtomic", "expiresAt" }`; all fields come from chain reads/events, scoped to the cookie owner. State the index coverage. Never claim a complete list while owner-wide enumeration is unavailable.

Before queueing, the backend independently verifies the pinned chain/runtime identity, mandate owner, agent/merchant, expiry, revocation, remaining capacity, `perTaskCap`, live `free(owner)`, supported task schema, and requested budget at a consistent block. Enforce `budget <= min(perTaskCap, limit-used, free(owner))` both at run admission and before each paid request. Bind the authenticated owner, mandate ID, and task digest to an idempotent run record.

`POST /v1/runs` body `{ "task": "…", "targetAddress": "0x…", "mandateId": "0x…", "budgetAtomic": "…", "idempotencyKey": "UUID" }` with the same UUID in the `Idempotency-Key` header. The challenge digest is Keccak-256 of the normalized JSON object containing task, lowercased target, mandate ID, and atomic budget. The server must independently recompute it. Return `{ "runId": "opaque stable ID", "status": "queued", "statusMessage": "…", "reportAvailable": false }`. Replaying the same key and body returns the same run; reusing the key with a different body is a conflict.

`GET /v1/runs/{runId}` returns owner-scoped `{ "runId", "status", "statusMessage", "reportAvailable" }`. Status is one of `queued`, `running`, `reconciling`, `pending_settlement`, `settled`, `failed`, or `cancelled`. Poll responses are uncached. `POST /v1/runs/{runId}/cancel` is idempotent; it stops new work but must retain and reconcile accepted merchant obligations. `GET /v1/runs/{runId}/events` may provide append-only progress; never return model chain-of-thought.

### Genuine report response

`GET /v1/runs/{runId}/report` returns a durable, owner-authorized JSON artifact:

```json
{
  "schemaVersion": "settlelayer.run-report.v1",
  "validated": true,
  "summary": "Validated result summary",
  "financials": {
    "reservedAtomic": "20000",
    "acceptedSpendAtomic": "17000",
    "paidAtomic": "17000",
    "returnedAtomic": "3000",
    "decimals": 6,
    "symbol": "tUSD8"
  },
  "settlementStatus": "confirmed",
  "serviceResults": [{ "name": "…", "status": "complete", "summary": "…" }],
  "findings": [{ "title": "…", "severity": "info", "summary": "…", "evidence": ["receipt or source reference"] }],
  "technical": { "sessionId": "0x…", "transactionHashes": ["0x…"], "artifactHash": "sha256:…" }
}
```

The example values above document field shape only; never return them for a new run unless measured. The service must calculate values from its append-only run record and reconcile them against actual merchant receipts and chain events. The paid amount cannot exceed accepted spend; returned collateral is only reported after its release is confirmed; a pending or failed receipt keeps settlement pending/failed. Include evidence references and preserve failed attempts. `validated` means schema, task result provenance, service-call ledger, voucher/payment progression, chain receipts, and final session state were all cross-checked; explain partial validation as `false` and state the failed check. Do not return fabricated reports for incomplete jobs.

## Readiness gates

- Same-origin adapter returns `503 ORCHESTRATION_UNAVAILABLE` until the approved server origin is configured; no browser API key or private upstream URL is required.
- Challenge replay, wrong-wallet, wrong-origin, expiry, CSRF, owner isolation, mandate revocation/expiry, insufficient funds, budget overflow, duplicate request, worker restart, provider timeout, merchant idempotency, cancellation, and partial settlement are tested.
- A disposable test wallet completes a local-fork end-to-end task through actual voucher redemption and final settlement; no production transaction is needed for approval.
- UI is enabled only after upstream deployment and a successful readiness check. A configured URL alone is not evidence that execution is healthy.
