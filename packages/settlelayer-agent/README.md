# SettleLayer agent runner

The package contains a library, CLI, persisted attempt schema, and independent evidence verifier. The live path calls the Responses API with model `gpt-5.4-mini-2026-03-17`; automated tests inject a scripted fake `ModelAdapter` and never call OpenAI. There is no model access to wallet signing, filesystem, arbitrary network, or transaction tools.

## Configuration and isolation

The CLI reads only these explicit variables and never loads a dotenv file, including the repository root `.env`:

- `SETTLELAYER_AGENT_PRIVATE_KEY`: dedicated agent signer for this process.
- `OPENAI_API_KEY`: provider credential. Rotate this key before the first real model request and set `SETTLELAYER_OPENAI_KEY_ROTATED=YES` only after rotation.
- `SETTLELAYER_RPC_URL`, `SETTLELAYER_MERCHANT_URL`, `SETTLELAYER_VAULT_ADDRESS`, `SETTLELAYER_TOKEN_ADDRESS`, and `SETTLELAYER_EXPECTED_VAULT_RUNTIME_HASH`.
- `SETTLELAYER_OWNER_ADDRESS`, `SETTLELAYER_MANDATE_ID`, `SETTLELAYER_TARGET_ADDRESS`, and `SETTLELAYER_RUN_ID`.
- Optional `SETTLELAYER_RUN_GOAL` and `SETTLELAYER_EVIDENCE_DIR` (default `evidence`).
- Live-only `SETTLELAYER_LIVE_EXECUTION=I_REVIEWED_PREFLIGHT_AND_AUTHORIZE_LIVE_EXECUTION`.

Startup refuses environment variable names that indicate owner or merchant signing keys. It does not inspect key files or load merchant configuration. The merchant must run separately with its own credentials. Environment-based agent key loading is convenient but does not provide hardware-backed isolation; use an isolated OS account/process and protect its environment and filesystem.

The run opens a session under an existing owner-created mandate; it does not deposit, create mandates, or start the merchant. Reservation is 20,000 atomic tUSD8 and run spending is capped at 15,000. Published prices are checked against 2,000 / 5,000 / 3,000 before opening and before every new paid request.

Hard execution limits: 6 accepted paid calls, 12 model requests including one report repair, 2,048 output tokens per request, 45 seconds per model request, 2 transport retries per merchant request, and a 10-minute orchestration deadline. All token and payment accounting uses `bigint` internally and canonical decimal strings in artifacts.

## Commands

Set the required configuration in the isolated runner process. Live execution remains disabled until the explicit acknowledgment above is set.

```powershell
pnpm.cmd --filter @settlelayer/agent-contract run run
pnpm.cmd --filter @settlelayer/agent-contract run recover
pnpm.cmd --filter @settlelayer/agent-contract run reconcile -- evidence/attempts/<attemptId>/agent-run.json
pnpm.cmd --filter @settlelayer/agent-contract run finalize -- evidence/attempts/<attemptId>/agent-run.json
pnpm.cmd --filter @settlelayer/merchant verify:evidence
pnpm.cmd --filter @settlelayer/merchant verify:merchant-run
```

The owner first checks `/health`, `/v1/pricing`, the onchain mandate/session identity, vault runtime hash, token, agent and merchant addresses, 20,000 reservation, service deadline, claim deadline, and merchant settlement status. Owner deposit and mandate creation remain separate owner-controlled actions.

## Live Attempt 2 checkpoint configuration

For a 20,000-unit reservation, use the configuration-only value `"checkpointAmount": "20001"` in the dedicated merchant JSON configuration. It prevents ordinary checkpoints within that reservation and leaves the existing forced close for a claim-deadline margin under 300 seconds unchanged. At authenticated close, the settler can submit a closing redemption if the model-selected cumulative amount exceeds the amount already redeemed. Apply only this field to the dedicated live merchant configuration after review; the live configuration has not been changed.

`run` waits for the session-open transaction receipt, registers it, and lets the model select among the four strict tools. A signed close accepted by the merchant is recorded as pending. Run `finalize` to reconcile the merchant status and fetch/decode actual settlement receipts. A timeout or nonclosed session remains pending/interrupted and is never labeled completed.

## Recovery and artifacts

Artifacts are written atomically under `evidence/attempts/<attemptId>/agent-run.json`; `evidence/attempts-index.json` allows at most three ordered attempts. Existing attempt IDs and artifacts are never replaced. A running index row blocks a new attempt; `recover` appends interruption state and keeps the earlier event history intact. An ambiguous voucher is persisted to `pending-payment.json`; the runner refuses to start another attempt until reconciliation. Exact request IDs, arguments, cumulative amount, and signature are replayed together. If reconciliation cannot determine acceptance, stop and preserve the pending journal.

In the Attempt 1 release-first reconciliation addendum, `accounting.feesWei` is the combined gas fee for the checkpoint transaction and the release transaction. The release transaction's own fee is calculated separately from `releaseReceipt.gasUsed * releaseReceipt.effectiveGasPrice`.

The versioned artifact stores normalized evidence, validated arguments, model-selected tool calls, request and settlement events, actual provider token usage, the structured report, and any accepted payment whose intelligence response failed validation. It does not store raw provider responses, private reasoning, credentials, headers, environment values, or raw malformed tool arguments. A rejected result's SHA-256 digest and sanitized reason preserve its financial obligation without persisting the response body. Public voucher signatures, close signatures, and transaction hashes are retained.

Each Responses request uses the pinned model ID `gpt-5.4-mini-2026-03-17`; the adapter requires the provider's returned model ID to match and records that returned ID on the corresponding `model_response` event.

Every accepted factual finding must cite an evidence ID, own-property field path, and structurally equal JSON value. This validates the cited data relationship; it does not prove broader narrative or causal interpretation. The verifier reports cryptographically checked chain facts separately from recorded transcript claims.

## Verification

Run package suites, workspace typechecks, and evidence checks from the repository root. Agent evidence verification can be added to the existing verifier with `--agent-run`, `--agent-attempt-index`, `--agent-ledger`, `--agent-rpc`, `--agent-vault`, and `--agent-vault-hash`. The evidence verifier validates the Task 4A artifact, session-open receipt, agent voucher and close signatures, accepted request rows in merchant SQLite, settlement transaction receipts/events, final onchain status and accounting, and attempt-index consistency. Schema filtering and secret scanning do not guarantee absence of secrets; review exact exported artifacts before sharing them.

The local-fork integration uses disposable generated test accounts and a fake model adapter. Its outputs are test-only synthetic evidence; they are never live evidence. No real OpenAI call, public transaction, deployment, or merchant credential is used by the test.
