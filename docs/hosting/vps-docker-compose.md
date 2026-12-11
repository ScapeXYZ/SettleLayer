# Existing VPS deployment preparation

**Local preparation only. Not approved or deployable.** No VPS, remote Docker daemon, firewall, domain, Cloudflare account, proxy configuration, credential, or existing service was inspected or changed. The local Docker context could not be read due permission denial. Do not run Compose against the VPS until the context is verified and explicit authorization is given.

## Topology and current limitations

`deploy/vps/compose.yaml` defines separate API, worker and merchant containers with no host `ports` mappings. The API joins a required external ingress network, whose name must be identified from the existing VPS proxy after authorized inspection. The worker and merchant communicate over a private internal network; the API has no network path to the merchant. The merchant has no public network route or published port. The worker also has an API network for private job coordination. A separate bridge provides outbound RPC/model connectivity; host egress restrictions remain to be inspected and approved.

The API and managed queue-worker services do not yet exist in this repository. Their image references require immutable, reviewed image digests. The current agent is a CLI, not a durable multi-user worker, and there is no authenticated orchestration API. Consequently this Compose file is a topology template only; it must not be launched until those services implement the shared contract, secure job ownership, durable SQLite/idempotency/recovery, secret-file support, health checks, and kill-switch enforcement.

The API health endpoints required by the template are `/healthz/live` and contract-defined `/healthz/ready`. Worker liveness is `/healthz/live` on its private port. Merchant liveness uses its existing `/health`. Readiness is distinct from liveness and must fail closed for wrong chain/runtime, unavailable worker/signer, or a stopped/unknown kill switch.

## Container boundaries

Compose declares a separate environment allowlist for every service and has no shared env file. The API receives chain configuration, API database path, worker URL, kill-switch path, a BFF service token file and session secret file. **It receives no agent/merchant signing key and no OpenAI key.** The worker receives its isolated agent-key and OpenAI-key files, API/merchant private URLs, chain identity and worker state path. Merchant receives only its config path and internal bind host, and only the merchant settlement signer secret. No app container mounts the Docker socket.

API, worker and merchant each have separate named persistent SQLite volumes. The worker is initially single-replica; cross-container SQLite sharing is prohibited. API admission/jobs and worker attempt journal need durable idempotency/leases and restart reconciliation. The merchant keeps its existing ledger and settlement implementation. Do not introduce a second agent loop, voucher system or settlement engine.

All containers run as distinct non-root numeric UIDs, with read-only root filesystems, dropped capabilities, `no-new-privileges`, bounded `/tmp`, health checks, graceful stop windows, and controlled restart policies. The image build must make volume mount points writable only by their service UIDs. Application logs must be structured and redact cookies, signatures, keys, prompts, task payloads, and provider errors. Bounded Docker log retention must be reconciled with the VPS's existing logging policy before use.

The compose kill switch starts at `STOP` and is mounted read-only to API and worker. Future code must check it before run admission and each paid call; missing, unreadable, or unknown state means stop. Restart must never clear it. An operator kill procedure stops new work, waits for accepted obligations to reconcile, and verifies both services observed the stopped state. Clearing the switch is not authorized by this preparation.

## Merchant image

`deploy/vps/Dockerfile.merchant` builds the existing merchant package on Node 22/pnpm. `deploy/vps/merchant.config.example.json` shows the required config; copy it into ignored `deploy/vps/private/merchant.config.json` only on the approved host, and replace the deployment-block placeholder with the verified value. It keeps `broadcastEnabled: false`. The merchant bind-host override defaults to loopback and allows only loopback or `0.0.0.0`; Compose uses the latter inside its private container network. It does not publish that port to the VPS host.

The Docker build should be reviewed and scanned, then published and pinned by digest after approval. API and worker images remain implementation blockers, not placeholders to run. Image values and the ingress network in `.env.example` are deliberately invalid until supplied after approval.

## VPS inspection before allocations or changes

After separate authorization for read-only inspection, record:

1. Active Docker context/endpoint; Docker/Compose versions; running containers, networks, volumes, restart policies, listeners and resource use.
2. Existing HTTPS proxy type/version, network attachments, listening host ports, loaded routing, TLS automation and renewal status.
3. Existing firewall provider/rules and management access path; Cloudflare DNS/proxy/TLS mode if present.
4. Disk/filesystems, memory/CPU, backup target, time synchronization, log retention and secret-manager capability.
5. Whether the frontend BFF can securely reach and validate the proposed HTTPS API origin without putting its service credential in browser code.

No host port, route, domain, firewall rule or Cloudflare change is proposed here. Do not modify/reload existing proxy services or firewall rules until the owner reviews an inspection report and approves an exact change plan. Keep TLS termination in existing HTTPS infrastructure where appropriate; no proxy configuration is generated without knowing its type and topology.

## Secret files and local preparation

Provision five secret files from an approved secret manager: BFF service token, session secret, agent signing key, OpenAI key, and merchant signing key. Do not put values into Git, Compose, `.env`, image layers, shell arguments or logs. Keep signing identities separate. On Linux, set host secret files to administrator/service-readable-only (normally mode `0400`) and verify ownership. Standalone Compose file-backed secrets are mounts; do not assume Compose mode metadata changed the host file permissions. API must not mount signing or OpenAI secrets.

Copy the merchant config example and prepare the secret files only after authorization. Set the external ingress network only to a name observed during VPS inspection. Start with execution disabled and kill switch `STOP`; the compose file contains no `ports` bindings.

## Firewall posture

No host firewall rule is included. After inspecting existing policy, propose default-deny inbound while preserving current administration and HTTPS ingress. Restrict outbound to the Aevum RPC, approved model endpoint, and controlled image/package update sources. Exact addresses, ports and rule commands require provider/VPS inspection and a reviewed plan; do not apply generic firewall commands from this document. Merchant is never exposed through public ingress. Keep API mutations protected by wallet auth, BFF service auth, origin/CSRF checks and rate limiting; no permissive CORS.

## Backup and recovery

1. Define encrypted off-host backup destination, access/key custody, retention, RPO/RTO and an accountable operator before deployment.
2. Persist kill switch `STOP`, reject new runs, let current work reconcile, verify no active state transitions, then stop worker/API/merchant gracefully. Do not snapshot during settlement.
3. Snapshot all three named volumes as a single labeled set. With services stopped, run SQLite `PRAGMA integrity_check` on each database. Encrypt, checksum and transfer off-host; the backup utility must not receive signer secrets.
4. Record source commit, image digests, schema versions, volume snapshot IDs, time and kill-switch state in a sanitized manifest. Secret backup/rotation recovery stays under the secret manager.
5. Restore only to isolated volumes with broadcast disabled. Verify database integrity/schema, job idempotency, runner pending-payment journal, merchant ledger, and reconcile outstanding obligations with chain receipts before any re-enable approval.
6. Test restore periodically in isolation. Never exercise restore by replacing active production volumes.

## Approval boundary

Claude/owner approval is required for VPS topology, inspected ingress/network, firewall/egress plan, data retention, image provenance, secret-manager identities, API/worker implementation, SQLite recovery, kill-switch operations, and any paid model/testnet execution. This change prepares local files only: no deployment, credential provisioning, host-port allocation, production website change or VPS access.
