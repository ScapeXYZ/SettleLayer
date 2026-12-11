# Managed orchestration API v1

Base URL is same-origin `/api`. All JSON bodies use `Content-Type: application/json` and unknown fields are rejected. Requests are bounded to 16 KiB. Authenticated responses are `Cache-Control: no-store`.

## Authentication

1. `POST /auth/challenge` — body `{ "address": "0x…" }`; returns `challengeId`, random nonce, exact EIP-191 `message`, chain ID 44005, approved `origin`, and `expiresAt`. Challenges expire after five minutes and are one-use.
2. `POST /auth/verify` — body `{ "challengeId": "…", "address": "0x…", "signature": "0x…" }`; verifies recovered signer and wallet allowlist. Success sets the opaque session cookie (`HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=3600`) and returns `{ "address", "expiresAt" }`.
3. `POST /auth/logout` — authenticated; requires `X-CSRF-Token` and valid Origin; invalidates session and clears cookie; returns `{ "ok": true }`.

The challenge response's nonce/message is public and short-lived. Browser must sign the exact returned message and must never persist the session token outside the cookie.

## Configuration and jobs

`serviceAvailable` indicates the API can durably accept authenticated queued work. `readiness.ready` is an independent execution gate and stays false until worker and mandatory acceptance are complete. Accepted jobs remain `queued` with an explicit execution-disabled event while the worker gate is closed; no report or settlement is fabricated.

- `GET /config` — safe public network, contract/token/managed addresses, fixed reservation and budget, service availability and readiness. Never includes credentials, internal URLs, allowlist contents, or operator controls.
- `POST /jobs` — authenticated; requires `Origin`, `X-CSRF-Token`, and `Idempotency-Key` header. Body `{ "task": "…", "targetAddress": "0x…", "mandateId": "0x…", "idempotencyKey": "…" }`; the body key must match the header. The owner is taken only from the verified session. `mandateId` is mandatory and the worker checks that exact chain mandate belongs to the owner and names the dedicated agent and merchant; no mandate is selected implicitly. `targetAddress` is mandatory and is the address analyzed by the existing runner. Financial limits are server policy and cannot be supplied. Returns `{ "job", "replayed" }` with 202 for new work or 200 for exact replay. Different input under the same key is 409.
- `GET /jobs/:id` — authenticated; returns `{ "job" }`; jobs are scoped to the verified wallet (foreign IDs return 404).
- `GET /jobs?limit=20&cursor=…` — authenticated; returns `{ "jobs", "nextCursor" }`, newest first, scoped to the verified wallet.

Every job contains one of `queued`, `preflight`, `opening`, `running`, `finalizing`, `settled`, `failed`, `awaiting_release`, `released`, `needs_attention`; validated `report` and `financial` status are separate. A job is `settled` only when report validation and financial reconciliation both agree. See `canTransitionJob` and `VALID_JOB_TRANSITIONS` in `src/index.ts` for the allowed graph. There is no cancellation route. Clients poll `GET /jobs/:id` (suggested interval 2 seconds, exponential backoff to 10 seconds); WebSockets are not used.

All errors use `{ "error": { "code": "…", "message": "…", "requestId": "…" } }`. Codes are exported as `ApiErrorCodeSchema`. Expected HTTP mappings: 400 invalid request/CSRF, 401 unauthenticated, 404 not found (including foreign job), 409 idempotency/active-job conflicts, 429 rate or daily cap, 503 unavailable/kill switch.

## Frontend integration

Depend on workspace package `@settlelayer/orchestration-contract`; import request and response schemas and parse at the network boundary. Use same-origin `/api` with `credentials: "same-origin"`; the Next.js proxy must allow only the seven routes above and their declared methods, forwarding only `Content-Type`, `Origin`, `X-CSRF-Token`, `Idempotency-Key`, and the session cookie. Do not trust a browser owner ID. Show `report` and `financial.status` independently; display accepted spend, confirmed payment, reserved funds, released collateral and receipt references directly from the server. Keep live execution disabled until `/config` readiness is true and the approved service is configured. Test-only mocks must be gated to `NODE_ENV=test` and fail closed in hosted configuration.
