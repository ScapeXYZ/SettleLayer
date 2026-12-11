# Frontend and backend development release

Status: locally prepared; no push or deployment performed. Original `main` and `submission-v1` remain preserved.

## Synchronized configuration

- Frontend development origin: `http://localhost:3178`.
- API local integration target: `http://127.0.0.1:8789`; this configured local listener was observed to be an older incompatible API. The exact UI/API probe therefore did not pass, and no process was replaced.
- VPS API/worker/merchant loopback ports: `8798` / `8799` / `8800`.
- Owner allowlist: `0x39E072Ae3a3826416D8e968D2D0cC6edef15820c`; chain ID `44005`.
- Mandate remaining limit and per-session cap must each be at least `20000` atomic units. The UI reads current chain state and the worker independently checks its preflight.
- VPS host networking is explicitly authorized with `ORCH_HOST_NETWORK_SERVICES_AUTHORIZED=1`; merchant listens on loopback only. No Docker or sudo is required by this process layout.

The sanitized evidence for the successful post-submission AI attempt is displayed separately from the original submission at `/execution`. It includes receipt hashes and artifact digests, omits raw transcripts and signed close authorizations, and documents limitations. The evidence was generated after submission and is not represented as original submission evidence.

## VPS prerequisites and credentials

The reported VPS has Node `v22.23.2`, Corepack pnpm `10.8.1`, PM2, and the required ports; this is sufficient to run the three Node processes without Docker. A public HTTPS reverse proxy/domain is still required for a Vercel frontend; none was provided or verified. Run only behind an existing approved TLS proxy that forwards to loopback `8798` and enforces the agreed origin/network policy.

Provision these files out of band with owner-only permissions (never in Git, PM2 command arguments, or environment values):

- Worker agent private key at `SETTLELAYER_AGENT_PRIVATE_KEY_FILE`, matching `SETTLELAYER_MANAGED_AGENT_ADDRESS`.
- Rotated OpenAI key at `OPENAI_API_KEY_FILE`.
- Merchant signer key referenced by `signerKeyFile` in the dedicated `SETTLELAYER_MERCHANT_CONFIG` JSON file. It must be a separately approved merchant key; never reuse the worker key.
- An HTTPS RPC URL and verified deployed chain/vault/token/merchant/agent addresses. No RPC URL or deploy-specific addresses are embedded here.

Worker readiness stays false until credentials are readable and valid, recovery completes, its lease is held, explicit activation is authorized and the kill switch reads `RUN`. Keep execution disabled for a development release. Merchant `broadcastEnabled` must remain `false`; do not set `SETTLELAYER_LIVE_RUN_CONFIRM`.

## VPS startup (development, execution disabled)

From the VPS shell, use the existing checkout at `~/settlelayer/app`. Set the placeholders from verified deployment values; keep secrets only in restricted files. API and worker share the same SQLite path.

```bash
cd ~/settlelayer/app
git status --short --branch
corepack pnpm install --frozen-lockfile

export NODE_ENV=production
export ORCH_API_HOST=127.0.0.1 ORCH_API_PORT=8798
export ORCH_ALLOWED_ORIGINS='<exact approved Vercel preview origin>'
export ORCH_ALLOWED_WALLETS=0x39E072Ae3a3826416D8e968D2D0cC6edef15820c
export ORCH_MANAGED_AGENT_ADDRESS='<verified worker address>'
export ORCH_MERCHANT_ADDRESS='<verified merchant address>'
export ORCH_DATABASE_PATH="$HOME/settlelayer/app/var/orchestrator.sqlite"
export ORCH_WORKER_HOST=127.0.0.1 ORCH_WORKER_PORT=8799
export ORCH_HOST_NETWORK_SERVICES_AUTHORIZED=1
pm2 start 'corepack pnpm --filter @settlelayer/orchestrator-api start' --name settlelayer-api --cwd "$HOME/settlelayer/app"

export ORCH_KILL_SWITCH_PATH="$HOME/settlelayer/app/policy/kill-switch"
export ORCH_WORKER_EXECUTION_ENABLED=false
export ORCH_LIVE_EXECUTION_AUTHORIZED=''
export ORCH_OPENAI_KEY_ROTATED=''
export SETTLELAYER_AGENT_PRIVATE_KEY_FILE='<restricted worker key file>'
export OPENAI_API_KEY_FILE='<restricted rotated OpenAI key file>'
export SETTLELAYER_MANAGED_AGENT_ADDRESS='<address derived from worker key>'
export SETTLELAYER_MERCHANT_ADDRESS='<verified merchant address>'
export SETTLELAYER_RPC_URL='<approved HTTPS RPC URL>'
export SETTLELAYER_MERCHANT_URL=http://127.0.0.1:8800
pm2 start 'corepack pnpm --filter @settlelayer/orchestrator-api start:worker' --name settlelayer-worker --cwd "$HOME/settlelayer/app"

export SETTLELAYER_MERCHANT_BIND_HOST=127.0.0.1 SETTLELAYER_MERCHANT_PORT=8800
export SETTLELAYER_MERCHANT_CONFIG='<restricted merchant JSON config path; broadcastEnabled false>'
pm2 start 'corepack pnpm --filter @settlelayer/merchant start' --name settlelayer-merchant --cwd "$HOME/settlelayer/app"
pm2 status
curl --fail http://127.0.0.1:8798/healthz/live
curl --fail http://127.0.0.1:8800/healthz
curl --include http://127.0.0.1:8799/healthz/ready
```

`/healthz/ready` should fail closed until all readiness gates are genuinely satisfied; do not activate execution for this development release. PM2 `save`/boot integration was not requested or verified; with no sudo, durable reboot startup needs an existing user-level process supervisor configuration.

## Local validation and publication commands

Focused checks completed before commit: API tests 25/25 and typecheck; merchant tests 44 passed, one fork-only test skipped, and typecheck; frontend typecheck, production build and traceability script results are reported with the release commit. Changed-file secret scans passed for source/docs/evidence after exact ignores for the public test token address. Never scan generated `.next` caches as source; build output contains generated preview keys.

After owner confirmation and review, push only the two integration branches (not `main` or `submission-v1`):

```bash
git -C C:/dev/settlelayer/orchestrator push origin post-submission/orchestration
git -C C:/dev/settlelayer/frontend-integration push origin post-submission/frontend-integration
```

For a Vercel preview, first set the project’s Preview environment variables to `SETTLELAYER_ORCHESTRATION_URL=https://<approved-api-domain>` and `SETTLELAYER_ORCHESTRATION_APPROVED=true`, then:

```bash
cd C:/dev/settlelayer/frontend-integration
vercel deploy
```

Add the exact resulting preview origin to the API allowlist before testing wallet-authenticated requests. Do not use HTTP or mark the API approved until the HTTPS ingress exists and has been verified.

For a VPS code update after approval, preserve the prepared files and use the committed backend branch/tag chosen for release; do not pull `main` or `submission-v1` implicitly:

```bash
cd ~/settlelayer/app
git fetch origin
git checkout post-submission/orchestration
git pull --ff-only origin post-submission/orchestration
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @settlelayer/orchestrator-api typecheck
corepack pnpm --filter @settlelayer/merchant typecheck
pm2 reload settlelayer-api settlelayer-worker settlelayer-merchant --update-env
pm2 status
```

Hosted wallet submission/AI execution was not validated against this VPS or a Vercel preview. The old local API listener was incompatible, so no live task was submitted. No paid task, OpenAI request, push or deployment was performed.
