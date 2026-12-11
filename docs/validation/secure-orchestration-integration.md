# Secure AI orchestration integration boundary

## Current status

Live AI execution is unavailable in this frontend. The existing runner is a server-side/local CLI (`packages/settlelayer-agent/src/runner.ts` and `src/cli.ts`); the merchant service is a separately configured HTTP service (`packages/settlelayer-merchant/src/app.ts` and `src/http-server.ts`). Neither is a browser-facing, authenticated, durable multi-user orchestration API. Do not expose either service or credentials to the browser. Run controls render only after the explicit approval and upstream readiness gates pass; no upstream is currently approved or configured.

## Required API

- `POST /v1/auth/challenges`: issue a cryptographically random, one-use nonce bound to wallet address, chain 44005, origin, intended action, issued time and short expiry.
- `POST /v1/auth/sessions`: verify a wallet signature over the exact challenge; atomically consume the nonce and issue a short-lived HttpOnly, Secure, SameSite session. Enforce origin/CSRF protections. Do not trust a browser-supplied owner without signature verification.
- `GET /v1/mandates`: return only mandates read from the pinned vault for the authenticated owner, with indexed coverage stated.
- `POST /v1/runs`: require authenticated owner, request idempotency key, task schema, supported target, mandate ID, budget and explicit authorization. Re-read mandate owner/agent/merchant/expiry/revocation/remaining capacity and live free collateral at a consistent block before enqueueing. Enforce budget <= mandate per-task cap and remaining capacity.
- `GET /v1/runs/{runId}` and `GET /v1/runs/{runId}/events`: owner-authorized durable status and append-only progress (SSE optional). No provider chain-of-thought.
- `POST /v1/runs/{runId}/cancel`: idempotent safe cancellation request; cancellation cannot erase accepted merchant obligations or skip reconciliation.
- `GET /v1/runs/{runId}/report`: return the canonical artifact and schema version, validated findings, citations, financial obligations, actual results, status, receipt links and settlement/release state.

## Identity, credentials and isolation

Agent signing keys and merchant settlement keys must be separately stored in a KMS/HSM or isolated signing service; neither key may enter browser bundles, API responses, logs or ordinary run rows. Bind each agent key to an explicit owner/mandate authorization policy. OpenAI credentials belong in a server secret manager, with model allowlists and bounded request/output sizes. The browser receives only short-lived user auth and redacted run data. Enforce per-owner authorization on every read/write, rate limits by address and IP, CSRF/origin controls, and strict input schemas.

## Durable execution, budgets and concurrency

Persist auth nonces, sessions, run/idempotency records, normalized task inputs, lifecycle events, artifact path/hash, mandate and owner binding, reservation, accepted spend, remaining budget, accepted obligations, voucher progress, transaction hashes, receipts, cancellation state, lease/worker ID and reconciliation state. Use SQLite transactions with unique constraints for idempotency, nonce consumption, request IDs and one active owner/mandate run. SQLite needs durable encrypted storage, backups, integrity monitoring and a single-writer/lease design; do not horizontally scale workers across ephemeral disks. If hosting requires multiple workers, move job state to a managed transactional database/queue before launch.

Enforce a budget ceiling in the worker independently of model instructions. Check cumulative spending before every paid request, bind every service response to the run/session/request ID, and update accounting atomically with the merchant idempotency key. Cancellation stops new requests but waits for accepted obligations to reconcile. On restart, resume from append-only state, reconcile `pending-payment.json` idempotently, inspect live session and merchant status, and use the existing runner's recovery pathways (`reconcilePendingPayment`, `recoverAttemptCloseAuthorization`) before any close or release decision. Never infer settlement from HTTP acceptance; require verified chain receipts and decoded events. Alert on any mismatch between artifact, merchant ledger and onchain state.

## Hosting and release gates

Use an authenticated HTTPS origin, private networking to signer/merchant services, egress allowlists, secret manager, durable database and backups, structured redacted audit logs, health checks, rate limits, worker leases and an operator reconciliation procedure. Do not point the public frontend at a developer localhost service. Before enabling Run, complete independent security review, multi-user isolation tests, replay/idempotency and crash-recovery tests, local-fork settlement tests, key rotation and incident recovery exercises, and explicit architecture/hosting approval.
