import { randomUUID } from "node:crypto";
import { access, mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createPublicClient, getAddress, http, parseAbi, type Address, type Hex } from "viem";
import { z } from "zod";
import {
  CreateJobRequestSchema,
  type CreateJobRequest,
  canTransitionJob,
  FinancialResultSchema,
  JobSchema,
  ValidatedReportSchema,
  type Job,
  type JobState,
} from "@settlelayer/orchestration-contract";
import {
  accountFromAgentPrivateKey,
  createProductionSessionPort,
  finalizeAgentAttempt,
  reconcilePendingPayment,
  recoverRunningAgentAttempts,
  runAgentAttempt,
} from "@settlelayer/agent-contract/runner";
import { createResponsesModel } from "@settlelayer/agent-contract/model";
import {
  aevumTestnet,
  assertExpectedLiveDeployment,
  assertOfficialLiveRpcEndpoint,
  fetchNoRpcRedirects,
  readOnchainMandate,
  verifyDeployment,
} from "@settlelayer/merchant/src/chain.js";
import type { MerchantConfig } from "@settlelayer/merchant/src/config.js";
import { settleLayerVaultAbi } from "@settlelayer/offchain";
import type { OrchestratorDatabase } from "./database.js";

const VAULT = getAddress("0xE04Fc3639B0C0f4f30eA87237d82d9389BC6Be13");
const TOKEN = getAddress("0x456569838f1d43009A91ebA4263147Afd7233483");
const RUNTIME_HASH = "0xaf5ec8ad85e41c63e60481dbd38e51d9cb063994e2fe008f25e9e2f48f337214" as Hex;
const RESERVATION = 20_000n;
const RUN_BUDGET = 15_000n;
const LEASE_MS = 30_000;
const WORKER_ENV_ALLOWLIST = new Set([
  "NODE_ENV", "PATH", "SystemRoot", "TEMP", "TMP", "ORCH_DATABASE_PATH", "ORCH_WORKER_HOST", "ORCH_WORKER_PORT",
  "ORCH_WORKER_EXECUTION_ENABLED", "ORCH_KILL_SWITCH_PATH", "ORCH_LIVE_EXECUTION_AUTHORIZED", "ORCH_OPENAI_KEY_ROTATED", "ORCH_HOST_NETWORK_SERVICES_AUTHORIZED",
  "ORCH_CONTAINER_BINDING_AUTHORIZED",
  "SETTLELAYER_AGENT_PRIVATE_KEY_FILE", "OPENAI_API_KEY_FILE", "SETTLELAYER_EVIDENCE_DIR", "SETTLELAYER_RPC_URL",
  "SETTLELAYER_MERCHANT_URL", "SETTLELAYER_VAULT_ADDRESS", "SETTLELAYER_TOKEN_ADDRESS",
  "SETTLELAYER_EXPECTED_VAULT_RUNTIME_HASH", "SETTLELAYER_SOURCE_COMMIT_HASH", "SETTLELAYER_SOURCE_TREE_CLEAN",
  "SETTLELAYER_MANAGED_AGENT_ADDRESS", "SETTLELAYER_MERCHANT_ADDRESS",
]);

export interface WorkerConfig {
  host: string;
  port: number;
  databasePath: string;
  killSwitchPath: string;
  agentKeyFile: string;
  openAiKeyFile: string;
  evidenceRoot: string;
  rpcUrl: string;
  merchantUrl: string;
  vault: Address;
  token: Address;
  runtimeHash: Hex;
  managedAgentAddress: Address;
  merchantAddress: Address;
  executionEnabled: boolean;
  liveExecutionAuthorized: boolean;
  openAiKeyRotated: boolean;
  sourceCommitHash: string;
  sourceTreeClean: boolean;
}

export function assertWorkerEnvironment(env: NodeJS.ProcessEnv): void {
  if (env.NODE_ENV === "production") {
    const unknown = Object.keys(env).filter((name) => !WORKER_ENV_ALLOWLIST.has(name));
    if (unknown.length) throw new Error("worker_environment_allowlist_violation");
  }
  if (env.OPENAI_API_KEY || env.SETTLELAYER_AGENT_PRIVATE_KEY || env.SETTLELAYER_MERCHANT_PRIVATE_KEY) {
    throw new Error("worker_secret_must_be_supplied_through_dedicated_file");
  }
  if (env.ORCH_LLM_PROVIDER && env.ORCH_LLM_PROVIDER !== "openai") {
    throw new Error("worker_provider_configuration_invalid");
  }
}

const workerEnvSchema = z.object({
  ORCH_WORKER_HOST: z.string().default("127.0.0.1"),
  ORCH_WORKER_PORT: z.coerce.number().int().min(1024).max(65535).default(8790),
  ORCH_DATABASE_PATH: z.string().min(1).default("./var/orchestrator.sqlite"),
  ORCH_KILL_SWITCH_PATH: z.string().min(1).default("./policy/kill-switch"),
  ORCH_WORKER_EXECUTION_ENABLED: z.enum(["true", "false"]).default("false"),
  ORCH_LIVE_EXECUTION_AUTHORIZED: z.string().default(""),
  ORCH_OPENAI_KEY_ROTATED: z.string().default(""),
  SETTLELAYER_AGENT_PRIVATE_KEY_FILE: z.string().min(1),
  OPENAI_API_KEY_FILE: z.string().min(1),
  SETTLELAYER_EVIDENCE_DIR: z.string().min(1).default("./var/settlelayer-agent"),
  SETTLELAYER_RPC_URL: z.string().url().default("https://rpc-test.qday.info"),
  SETTLELAYER_MERCHANT_URL: z.string().url().default("http://merchant:8787"),
  SETTLELAYER_VAULT_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{40}$/).default(VAULT),
  SETTLELAYER_TOKEN_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{40}$/).default(TOKEN),
  SETTLELAYER_EXPECTED_VAULT_RUNTIME_HASH: z.string().regex(/^0x[0-9a-fA-F]{64}$/).default(RUNTIME_HASH),
  SETTLELAYER_MANAGED_AGENT_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  SETTLELAYER_MERCHANT_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  SETTLELAYER_SOURCE_COMMIT_HASH: z.string().regex(/^[0-9a-f]{40}$/).default("0000000000000000000000000000000000000000"),
  SETTLELAYER_SOURCE_TREE_CLEAN: z.enum(["true", "false"]).default("false"),
}).passthrough();

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  assertWorkerEnvironment(env);
  if (env.ORCH_WORKER_HOST === "0.0.0.0" && env.ORCH_CONTAINER_BINDING_AUTHORIZED !== "1") {
    throw new Error("container_worker_binding_requires_explicit_authorization");
  }
  const parsed = workerEnvSchema.parse(env);
  const vault = getAddress(parsed.SETTLELAYER_VAULT_ADDRESS);
  const token = getAddress(parsed.SETTLELAYER_TOKEN_ADDRESS);
  const runtimeHash = parsed.SETTLELAYER_EXPECTED_VAULT_RUNTIME_HASH as Hex;
  const managedAgentAddress = getAddress(parsed.SETTLELAYER_MANAGED_AGENT_ADDRESS);
  const merchantAddress = getAddress(parsed.SETTLELAYER_MERCHANT_ADDRESS);
  if (vault !== VAULT || token !== TOKEN || runtimeHash !== RUNTIME_HASH || parsed.SETTLELAYER_RPC_URL !== "https://rpc-test.qday.info") {
    throw new Error("worker_chain_configuration_mismatch");
  }
  const merchantUrl = new URL(parsed.SETTLELAYER_MERCHANT_URL);
  const privateMerchantUrl = merchantUrl.protocol === "http:" && merchantUrl.hostname === "merchant" && merchantUrl.port === "8787";
  const authorizedLoopbackMerchantUrl = env.ORCH_HOST_NETWORK_SERVICES_AUTHORIZED === "1" && merchantUrl.protocol === "http:" &&
    merchantUrl.hostname === "127.0.0.1" && merchantUrl.port === "8800";
  if (env.NODE_ENV === "production" && !privateMerchantUrl && !authorizedLoopbackMerchantUrl) {
    throw new Error("merchant_service_must_use_private_container_network");
  }
  const sourceTreeClean = parsed.SETTLELAYER_SOURCE_TREE_CLEAN === "true";
  const sourceCommitHash = parsed.SETTLELAYER_SOURCE_COMMIT_HASH;
  const openAiKeyRotated = parsed.ORCH_OPENAI_KEY_ROTATED === "YES";
  return {
    host: parsed.ORCH_WORKER_HOST,
    port: parsed.ORCH_WORKER_PORT,
    databasePath: resolve(parsed.ORCH_DATABASE_PATH),
    killSwitchPath: resolve(parsed.ORCH_KILL_SWITCH_PATH),
    agentKeyFile: resolve(parsed.SETTLELAYER_AGENT_PRIVATE_KEY_FILE),
    openAiKeyFile: resolve(parsed.OPENAI_API_KEY_FILE),
    evidenceRoot: resolve(parsed.SETTLELAYER_EVIDENCE_DIR),
    rpcUrl: parsed.SETTLELAYER_RPC_URL,
    merchantUrl: parsed.SETTLELAYER_MERCHANT_URL,
    vault,
    token,
    runtimeHash,
    managedAgentAddress,
    merchantAddress,
    executionEnabled: parsed.ORCH_WORKER_EXECUTION_ENABLED === "true",
    liveExecutionAuthorized: parsed.ORCH_LIVE_EXECUTION_AUTHORIZED === "I_REVIEWED_PREFLIGHT_AND_AUTHORIZE_LIVE_EXECUTION" &&
      openAiKeyRotated && sourceTreeClean && sourceCommitHash !== "0000000000000000000000000000000000000000",
    openAiKeyRotated,
    sourceCommitHash,
    sourceTreeClean,
  };
}

export class OrchestratorWorker {
  private readonly workerId = randomUUID();
  private leaseHeld = false;
  private stopping = false;
  private started = false;
  private activeTick: Promise<void> | undefined;
  private recoveryComplete = false;
  private activeRecovery: Promise<void> | undefined;
  private loopTimer: ReturnType<typeof setTimeout> | undefined;
  private leaseTimer: ReturnType<typeof setInterval> | undefined;
  private readonly client;
  private readonly merchantConfig: MerchantConfig;

  constructor(private readonly config: WorkerConfig, private readonly db: OrchestratorDatabase) {
    this.client = createPublicClient({ chain: aevumTestnet, cacheTime: 0,
      transport: http(config.rpcUrl, { timeout: 10_000, retryCount: 0, fetchFn: fetchNoRpcRedirects }) });
    this.merchantConfig = { chainId: 44005, rpcUrl: config.rpcUrl, vaultAddress: config.vault, tokenAddress: config.token, tokenDecimals: 6,
      signerKeyPath: "worker-does-not-read-merchant-key", databasePath: "merchant-database-isolated", rpcTimeoutMs: 10_000,
      requestBodyLimitBytes: 32768, firstAevumBlock: 0n, checkpointAmount: 10_000n, broadcastEnabled: false,
      expectedRuntimeCodeHash: config.runtimeHash };
  }

  async start(): Promise<void> {
    if (this.started || this.stopping) throw new Error("worker_already_started");

    this.started = true;
    await mkdir(dirname(this.config.databasePath), { recursive: true });
    if (this.stopping) throw new Error("worker_start_cancelled");

    this.leaseHeld = this.db.acquireWorkerLease(this.workerId, Date.now(), LEASE_MS);
    if (!this.leaseHeld) throw new Error("worker_lease_unavailable");

    this.started = true;

    this.leaseTimer = setInterval(() => {
      if (!this.leaseHeld) return;
      try {
        this.leaseHeld = this.db.renewWorkerLease(this.workerId, Date.now(), LEASE_MS);
      } catch {
        this.leaseHeld = false;
      }
    }, Math.floor(LEASE_MS / 3));

    try {
      this.db.setExecutionEnabled(false, Date.now());
      this.activeRecovery = this.recoverBeforeAdmission();
      try {
        await this.activeRecovery;
        this.recoveryComplete = true;
      } finally {
        this.activeRecovery = undefined;
      }
      this.assertLease();

      // Managed execution remains disabled pending acceptance tests.
      this.schedule(0);
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.loopTimer) clearTimeout(this.loopTimer);

    try {
      await this.activeRecovery?.catch(() => undefined);
      await this.activeTick;
    } finally {
      if (this.leaseTimer) clearInterval(this.leaseTimer);
      this.db.releaseWorkerLease(this.workerId);
      this.leaseHeld = false;
      this.started = false;
    }
  }

  private assertLease(): void {
    if (!this.leaseHeld || !this.db.ownsWorkerLease(this.workerId, Date.now())) {
      this.leaseHeld = false;
      throw new Error("worker_lease_lost");
    }
  }

  private schedule(delayMs: number): void {
    if (this.stopping || !this.leaseHeld) return;

    this.loopTimer = setTimeout(() => {
      this.activeTick = this.tick()
        .catch(() => {
          this.stopping = true;
        })
        .finally(() => {
          this.activeTick = undefined;
          if (!this.stopping && this.leaseHeld) this.schedule(1000);
        });
    }, delayMs);
  }

  private async tick(): Promise<void> {
    this.assertLease();
    if (this.stopping || !(await this.mayStartNewWork())) return;
    this.assertLease();

    const row = this.db.claimQueuedJob(this.workerId, Date.now());
    if (!row) return;

    await this.execute(row.owner, JobSchema.parse(row.job), CreateJobRequestSchema.parse(row.request));
  }

  private async mayStartNewWork(): Promise<boolean> {
    if (!this.recoveryComplete || !this.config.executionEnabled || !this.config.liveExecutionAuthorized || !this.config.openAiKeyRotated || !this.db.executionEnabled() ||
        !(await this.executionCredentialsAvailable())) return false;
    try { return (await readFile(this.config.killSwitchPath, "utf8")).trim() === "RUN"; }
    catch { return false; }
  }

  async readiness(): Promise<{ ready: boolean; recoveryComplete: boolean; leaseOwned: boolean; executionEnabled: boolean; killSwitchClear: boolean; credentialsAvailable: boolean; reasons: string[] }> {
    const reasons: string[] = [];
    let leaseOwned = false;
    try { this.assertLease(); leaseOwned = true; } catch { reasons.push("worker_lease_not_owned"); }
    if (!this.recoveryComplete || this.activeRecovery) reasons.push("worker_recovery_incomplete");
    if (!this.config.executionEnabled || !this.config.liveExecutionAuthorized || !this.config.openAiKeyRotated || !this.db.executionEnabled()) reasons.push("execution_not_authorized_or_enabled");
    const credentialsAvailable = await this.executionCredentialsAvailable();
    if (!credentialsAvailable) reasons.push("worker_credentials_unavailable_or_invalid");
    let killSwitchClear = false;
    try { killSwitchClear = (await readFile(this.config.killSwitchPath, "utf8")).trim() === "RUN"; } catch { /* fail closed */ }
    if (!killSwitchClear) reasons.push("kill_switch_engaged");
    const ready = reasons.length === 0;
    return { ready, recoveryComplete: this.recoveryComplete && !this.activeRecovery, leaseOwned,
      executionEnabled: this.config.executionEnabled && this.config.liveExecutionAuthorized && this.db.executionEnabled(),
      killSwitchClear, credentialsAvailable, reasons };
  }

  async activateExecution(authorization: string): Promise<void> {
    if (authorization !== "I_REVIEWED_PREFLIGHT_AND_AUTHORIZE_LIVE_EXECUTION") throw new Error("execution_activation_authorization_invalid");
    this.assertLease();
    if (!this.started || !this.recoveryComplete || this.activeRecovery || !this.config.executionEnabled || !this.config.liveExecutionAuthorized || !this.config.openAiKeyRotated) {
      throw new Error("execution_activation_preconditions_failed");
    }
    if (!(await this.executionCredentialsAvailable())) throw new Error("execution_activation_credentials_unavailable");
    let killSwitchClear = false;
    try { killSwitchClear = (await readFile(this.config.killSwitchPath, "utf8")).trim() === "RUN"; } catch { /* fail closed */ }
    if (!killSwitchClear) throw new Error("execution_activation_kill_switch_engaged");
    this.db.setExecutionEnabled(true, Date.now());
    this.assertLease();
  }

  private async executionCredentialsAvailable(): Promise<boolean> {
    try {
      const agentKey = (await readFile(this.config.agentKeyFile, "utf8")).trim();
      const openAiKey = (await readFile(this.config.openAiKeyFile, "utf8")).trim();
      if (!agentKey || !openAiKey) return false;
      const account = accountFromAgentPrivateKey(agentKey);
      return account.address.toLowerCase() === this.config.managedAgentAddress.toLowerCase();
    } catch { return false; }
  }

  private async assertMayExecute(): Promise<void> {
    this.assertLease();
    if (this.stopping || !(await this.mayStartNewWork())) throw new Error("kill_switch_enabled");
    this.assertLease();
  }

  private async execute(owner: string, initial: Job, request: CreateJobRequest): Promise<void> {
    let job = initial;
    let attemptPath: string | undefined;
    try {
      await this.assertMayExecute();
      if (job.state !== "preflight") throw new Error("job_not_atomically_claimed");
      await this.verifyPreflight(owner, request);
      await this.assertMayExecute();
      job = await this.updateJob(owner, job, "opening", "Preflight passed; preparing session");

      const agentKey = (await readFile(this.config.agentKeyFile, "utf8")).trim();
      const agent = accountFromAgentPrivateKey(agentKey);
      const openAiKey = (await readFile(this.config.openAiKeyFile, "utf8")).trim();
      const model = createResponsesModel(openAiKey);
      const sessionPort = await createProductionSessionPort({ clientUrl: this.config.merchantUrl, vault: this.config.vault, rpcUrl: this.config.rpcUrl });
      const result = await runAgentAttempt({
        rootDir: resolve(this.config.evidenceRoot, job.id), runId: job.id, attemptId: "attempt-1", owner: getAddress(owner),
        mandateId: request.mandateId as Hex, targetAddress: getAddress(request.targetAddress), goal: request.task,
        merchantUrl: this.config.merchantUrl, vault: this.config.vault, token: this.config.token, rpcUrl: this.config.rpcUrl,
        expectedVaultRuntimeHash: this.config.runtimeHash, agent, model, sessionPort, liveAuthorized: true,
        sourceCommitHash: this.config.sourceCommitHash, sourceTreeClean: this.config.sourceTreeClean,
        assertMayExecute: async () => this.assertMayExecute(),
        onAttemptCreated: async (path) => { attemptPath = path; await this.saveArtifactPath(owner, job, path); },
        onProgress: async (state, details) => {
          const target = state as JobState;
          job = await this.updateJob(owner, job, target, state === "opening" ? "Session opening" : state === "running" ? "Analysis running" : "Financial finalization started",
            { attemptPath, sessionId: details.sessionId, openTransactionHash: details.openTransactionHash });
        },
      });
      attemptPath = result.artifactPath;
      job = await this.updateJob(owner, job, "finalizing", "Agent run complete; checking merchant and chain ledgers", { attemptPath });
      await this.finalizeJob(owner, job, attemptPath, false);
    } catch {
      if (!attemptPath) {
        await this.updateJob(owner, job, "failed", "Execution stopped before an attempt artifact was created");
        return;
      }
      await this.recoverAttempt(owner, job, attemptPath);
    }
  }

  private async verifyPreflight(owner: string, request: CreateJobRequest): Promise<void> {
    assertOfficialLiveRpcEndpoint(this.config.rpcUrl);
    assertExpectedLiveDeployment({ vault: this.config.vault, token: this.config.token, runtimeHash: this.config.runtimeHash });
    const [chainId, block] = await Promise.all([this.client.getChainId(), this.client.getBlock({ blockTag: "latest" })]);
    if (chainId !== 44005) throw new Error("chain_identity_mismatch");
    await verifyDeployment(this.client, this.merchantConfig);
    const mandateId = request.mandateId as Hex;
    const [mandate, free, pricing] = await Promise.all([
      readOnchainMandate(this.client, this.merchantConfig, mandateId, block.number),
      this.client.readContract({ address: this.config.vault, abi: parseAbi(["function free(address) view returns (uint256)"]),
        functionName: "free", args: [getAddress(owner)], blockNumber: block.number }),
      fetch(`${this.config.merchantUrl.replace(/\/$/, "")}/v1/pricing`, { redirect: "error", signal: AbortSignal.timeout(10_000) }),
    ]);
    const body: unknown = await pricing.json();
    const identity = z.object({ chainId: z.literal(44005), vault: z.string(), token: z.string(), merchant: z.string(), tokenDecimals: z.literal(6) }).passthrough().parse(body);
    const workerAgent = accountFromAgentPrivateKey((await readFile(this.config.agentKeyFile, "utf8")).trim());
    const merchantAddress = getAddress(identity.merchant);
    if (!pricing.ok || getAddress(identity.vault) !== this.config.vault || getAddress(identity.token) !== this.config.token ||
        workerAgent.address.toLowerCase() !== this.config.managedAgentAddress.toLowerCase() ||
        merchantAddress.toLowerCase() !== this.config.merchantAddress.toLowerCase() || identity.chainId !== chainId ||
        mandate.owner.toLowerCase() !== getAddress(owner).toLowerCase() || mandate.agent.toLowerCase() !== this.config.managedAgentAddress.toLowerCase() ||
        mandate.merchant.toLowerCase() !== this.config.merchantAddress.toLowerCase() || mandate.revoked || mandate.expiresAt <= block.timestamp ||
        mandate.limit - mandate.used < RESERVATION || mandate.perSessionCap < RESERVATION || free < RESERVATION) {
      throw new Error("mandate_or_collateral_preflight_failed");
    }
    const gasPrice = await this.client.getGasPrice();
    const gasBalance = await this.client.getBalance({ address: workerAgent.address, blockNumber: block.number });
    const serviceEnd = block.timestamp + 1800n;
    const gas = await this.client.estimateContractGas({ address: this.config.vault, abi: settleLayerVaultAbi, functionName: "openSession",
      args: [getAddress(owner), mandateId, RESERVATION, serviceEnd, 900], account: workerAgent, type: "legacy", gasPrice });
    if (gasBalance < gas * gasPrice * 120n / 100n) throw new Error("agent_gas_preflight_failed");
  }

  private async finalizeJob(owner: string, job: Job, artifactPath: string, isRecovery: boolean): Promise<void> {
    try {
      const outcome = await finalizeAgentAttempt({ artifactPath,
        attemptIndexPath: resolve(dirname(dirname(dirname(artifactPath))), "attempts-index.json"),
        merchantUrl: this.config.merchantUrl, rpcUrl: this.config.rpcUrl, vault: this.config.vault, token: this.config.token,
        expectedVaultRuntimeHash: this.config.runtimeHash, maxWaitMs: 20_000 });
      const artifact = JSON.parse(await readFile(artifactPath, "utf8")) as Record<string, any>;
      const report = artifact.report ? this.publicReport(artifact.report, artifact.metadata.finishedAt) : null;
      const receipts = Array.isArray(artifact.settlementReceipts) ? artifact.settlementReceipts : [];
      const finalReceipt = [...receipts].reverse().find((receipt: any) => receipt.status === "confirmed" && receipt.closeStatus === "closed");
      const completed = outcome === "completed" || outcome === "failed_settled";
      const released = completed && finalReceipt?.kind === "release";
      const financial = FinancialResultSchema.parse({
        reservationAtomic: "20000", spendingBudgetAtomic: "15000",
        acceptedSpendAtomic: String(artifact.budget?.acceptedSpend ?? "0"),
        confirmedPaymentAtomic: String(artifact.budget?.redeemedAmount ?? artifact.financialRecovery?.onchainRedeemed ?? "0"),
        reservedFundsAtomic: completed ? "0" : String(artifact.session?.reservation ?? "0"),
        releasedCollateralAtomic: String(artifact.budget?.releasedCollateral ?? "0"),
        sessionId: artifact.session?.sessionId ?? null,
        openTransactionHash: this.openHashFromJob(job),
        settlementTransactionHash: finalReceipt?.transactionHash ?? null,
        receiptRefs: receipts.filter((receipt: any) => receipt.status === "confirmed").map((receipt: any) => receipt.transactionHash).slice(0, 50),
        reconciled: completed,
        status: completed ? released ? "released" : "settled" : "awaiting_release",
      });
      const target: JobState = completed ? outcome === "completed" ? released ? "released" : "settled" : "failed" : "awaiting_release";
      const message = completed ? "Merchant and onchain settlement reconciled" : "Accepted obligations are pending settlement or release";
      await this.updateJob(owner, job, target, message, { report, financial, attemptPath: artifactPath });
    } catch {
      await this.updateJob(owner, job, "needs_attention", isRecovery ? "Recovery requires operator reconciliation" : "Settlement ledgers did not reconcile",
        { attemptPath: artifactPath, financial: { ...job.financial, status: "mismatch", reconciled: false } });
    }
  }

  private async recoverAttempt(owner: string, job: Job, artifactPath: string): Promise<void> {
    try {
      const pending = resolve(dirname(artifactPath), "pending-payment.json");
      const attemptRoot = resolve(dirname(dirname(dirname(artifactPath))));
      await recoverRunningAgentAttempts(attemptRoot).catch(() => undefined);
      const artifact = JSON.parse(await readFile(artifactPath, "utf8")) as Record<string, any>;
      try {
        await access(pending);
        await reconcilePendingPayment({ artifactPath, merchantUrl: this.config.merchantUrl });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const refreshed = JSON.parse(await readFile(artifactPath, "utf8")) as Record<string, any>;
      if (refreshed.session && ["pending_settlement", "failed", "interrupted"].includes(refreshed.lifecycleStatus)) {
        const state = job.state === "opening" || job.state === "running" ? "finalizing" : job.state;
        const finalizingJob = state === job.state ? job : await this.updateJob(owner, job, "finalizing", "Recovering accepted payment obligations", { attemptPath: artifactPath });
        await this.finalizeJob(owner, finalizingJob, artifactPath, true);
        return;
      }
      await this.updateJob(owner, job, "needs_attention", "Session-open or payment outcome requires chain reconciliation", { attemptPath: artifactPath });
    } catch {
      await this.updateJob(owner, job, "needs_attention", "Recovery could not verify the durable attempt", { attemptPath: artifactPath });
    }
  }

  private async recoverBeforeAdmission(): Promise<void> {
    const recovery = this.db.jobsInRecovery();
    for (const row of recovery) {
      this.assertLease();
      if (this.stopping) return;
      const job = JobSchema.parse(row.job);
      if (!row.attemptPath) {
        await this.updateJob(row.owner, job, "needs_attention", "Persisted lifecycle has no attempt journal; duplicate execution is blocked");
      } else if (row.state === "opening" || row.state === "running" || row.state === "finalizing" || row.state === "awaiting_release") {
        await this.recoverAttempt(row.owner, job, row.attemptPath);
      }
    }
  }

  private async updateJob(owner: string, current: Job, state: JobState, message: string,
    extra: { report?: Job["report"] | undefined; financial?: Job["financial"] | undefined; attemptPath?: string | undefined;
      sessionId?: Hex | undefined; openTransactionHash?: Hex | undefined } = {}): Promise<Job> {
    this.assertLease();
    let financial = extra.financial ?? current.financial;
    if (extra.sessionId || extra.openTransactionHash) {
      financial = FinancialResultSchema.parse({ ...financial, sessionId: extra.sessionId ?? financial.sessionId,
        openTransactionHash: extra.openTransactionHash ?? financial.openTransactionHash,
        reservedFundsAtomic: extra.sessionId ? "20000" : financial.reservedFundsAtomic });
    }
    const report = extra.report === undefined ? current.report : extra.report;
    const now = new Date().toISOString();
    const events = state === current.state ? current.events : [...current.events, { state, at: now, message }].slice(-500);
    if (state !== current.state && !canTransitionJob(current.state, state)) throw new Error(`invalid_job_transition_${current.state}_${state}`);
    const updated = JobSchema.parse({ ...current, state, updatedAt: now, report, financial, events });
    this.db.updateJob({ workerId: this.workerId, id: current.id, owner: owner.toLowerCase(), job: updated, state, now: Date.now(), attemptPath: extra.attemptPath,
      openTransactionHash: extra.openTransactionHash });
    return updated;
  }

  private async saveArtifactPath(owner: string, job: Job, path: string): Promise<void> {
    await this.updateJob(owner, job, job.state, "Attempt journal created", { attemptPath: path });
  }

  private openHashFromJob(job: Job): Hex | null {
    return job.financial.openTransactionHash as Hex | null;
  }

  private publicReport(source: any, validatedAt: string | null): Job["report"] {
    const parsed = z.object({ summary: z.string().max(8000), findings: z.array(z.object({ findingId: z.string(), title: z.string(), statement: z.string(), citations: z.array(z.object({ evidenceId: z.string(), field: z.string() }).passthrough()) }).passthrough()), rejectedFindings: z.array(z.object({ rejectionReasons: z.array(z.string()) }).passthrough()) }).passthrough().parse(source);
    return ValidatedReportSchema.parse({ valid: parsed.findings.length > 0, summary: parsed.summary,
      findings: parsed.findings.map((finding) => ({ id: finding.findingId, title: finding.title, status: "warning",
        summary: finding.statement, evidenceRefs: finding.citations.map((citation) => `${citation.evidenceId}:${citation.field}`).slice(0, 30) })),
      validatedAt: validatedAt ?? new Date().toISOString(),
      validationErrors: parsed.rejectedFindings.flatMap((finding) => finding.rejectionReasons).slice(0, 50) });
  }
}

export async function openWorkerDatabase(path: string): Promise<OrchestratorDatabase> {
  await mkdir(dirname(path), { recursive: true });
  const { OrchestratorDatabase } = await import("./database.js");
  return new OrchestratorDatabase(path);
}
