import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { createPublicClient, createWalletClient, getAddress, http, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { privateKeyToAccount, type LocalAccount } from "viem/accounts";
import { assertCumulativeAmountIncreases, recoverCloseRequestSigner, recoverVoucherSigner, signCloseRequest, signVoucher, settleLayerVaultAbi, type CloseRequest } from "@settlelayer/offchain";
import { aevumTestnet, assertAnvilForkEndpoint, assertDisposableAnvilActors, assertOfficialLiveRpcEndpoint, assertExpectedLiveDeployment,
  fetchNoRpcRedirects, readOnchainMandate, readOnchainSession, verifyDeployment } from "@settlelayer/merchant/src/chain.js";
import type { MerchantConfig } from "@settlelayer/merchant/src/config.js";
import { AttemptIndexSchema, BudgetSnapshotSchema, EvidenceRecordSchema, FinancialObligationSchema, ReportSchema,
  RunArtifactSchema, RunEventSchema, SCHEMA_VERSION, ServiceResultSchema, ToolNameSchema, ValidatedArgumentsSchema,
  buildEvidenceFieldCatalog, validateReportAgainstEvidence, type RunArtifact, type RunEvent, type ServiceResult, type ValidatedArguments } from "./index.js";
import { assertSessionOpeningPreflight, simulateEstimateAndBroadcastSessionOpening } from "./execution-safety.js";
import { MAX_MODEL_REQUESTS, MAX_MODEL_REQUEST_TIMEOUT_MS, MAX_OUTPUT_TOKENS, MODEL_ID, type ModelAdapter, type ModelReply } from "./model.js";

const EXPECTED_PRICES = { address_summary: 2000n, token_flows: 5000n, contract_check: 3000n } as const;
const RESERVATION = 20_000n;
const RUN_BUDGET = 15_000n;
const MAX_PAID_CALLS = 6;
const MAX_MERCHANT_RETRIES = 2;
const MAX_RUN_TIME_MS = 10 * 60_000;
const MAX_EVENT_COUNT = 2000;
const MAX_TRANSCRIPT_ENTRIES = 200;
const MAX_ARTIFACT_BYTES = 2_000_000;
const MIN_SUCCESSFUL_PAID_CALLS = 3;

export interface AgentRunLimits {
  maxPaidCalls: number;
  maxModelRequests: number;
  maxOutputTokens: number;
  modelTimeoutMs: number;
  merchantTransportRetries: number;
  deadlineMs: number;
  reservation: bigint;
  runBudget: bigint;
}
export const DEFAULT_LIMITS: AgentRunLimits = { maxPaidCalls: MAX_PAID_CALLS, maxModelRequests: MAX_MODEL_REQUESTS,
  maxOutputTokens: MAX_OUTPUT_TOKENS, modelTimeoutMs: MAX_MODEL_REQUEST_TIMEOUT_MS,
  merchantTransportRetries: MAX_MERCHANT_RETRIES, deadlineMs: MAX_RUN_TIME_MS, reservation: RESERVATION, runBudget: RUN_BUDGET };

export function validateLimits(limits: AgentRunLimits): void {
  if (limits.maxPaidCalls < 1 || limits.maxPaidCalls > MAX_PAID_CALLS || limits.maxModelRequests < 1 || limits.maxModelRequests > MAX_MODEL_REQUESTS ||
      limits.maxOutputTokens < 64 || limits.maxOutputTokens > MAX_OUTPUT_TOKENS || limits.modelTimeoutMs < 1000 || limits.modelTimeoutMs > MAX_MODEL_REQUEST_TIMEOUT_MS ||
      limits.merchantTransportRetries < 0 || limits.merchantTransportRetries > MAX_MERCHANT_RETRIES || limits.deadlineMs < 1000 || limits.deadlineMs > MAX_RUN_TIME_MS ||
      limits.reservation !== RESERVATION || limits.runBudget !== RUN_BUDGET) throw new RangeError("execution_limits_exceed_authorized_bounds");
}

function canReachSuccessfulPaidCallMinimum(input: { completedPaidCalls: number; acceptedPaidCalls: number; acceptedSpend: bigint; limits: AgentRunLimits }): boolean {
  const callsNeeded = MIN_SUCCESSFUL_PAID_CALLS - input.completedPaidCalls;
  if (callsNeeded <= 0) return true;
  const remainingCallSlots = input.limits.maxPaidCalls - input.acceptedPaidCalls;
  const totalSpendLimit = input.limits.runBudget < input.limits.reservation ? input.limits.runBudget : input.limits.reservation;
  const remainingSpend = totalSpendLimit - input.acceptedSpend;
  return remainingCallSlots >= callsNeeded && remainingSpend >= EXPECTED_PRICES.address_summary * BigInt(callsNeeded);
}

export function assertCredentialIsolation(env: NodeJS.ProcessEnv): void {
  const forbidden = Object.keys(env).filter((name) => /(?:OWNER|MERCHANT).*(?:PRIVATE|SIGNING).*KEY|(?:PRIVATE|SIGNING).*KEY.*(?:OWNER|MERCHANT)/i.test(name));
  if (forbidden.length) throw new Error("owner_or_merchant_signing_credentials_present");
}

type EventPayload = RunEvent extends infer E ? E extends RunEvent ? Omit<E, "eventId" | "sequence" | "timestamp" | "runId" | "attemptId"> : never : never;

export interface SessionOpeningPort {
  openAndRegister(input: { mandateId: Hex; owner: Address; merchant: Address; merchantUrl: string; agent: LocalAccount; limits: AgentRunLimits; emit: (event: EventPayload) => Promise<void>;
    onBroadcast: (transactionHash: Hex) => Promise<void>;
    onOpened: (session: { sessionId: Hex; mandateId: Hex; reservation: bigint; runBudget: bigint; serviceEnd: bigint; claimDeadline: bigint }) => Promise<void> }): Promise<{
    sessionId: Hex; mandateId: Hex; reservation: bigint; runBudget: bigint; serviceEnd: bigint; claimDeadline: bigint; registeredAtBlock: bigint;
  }>;
}

export interface AgentRunOptions {
  rootDir: string;
  runId: string;
  attemptId?: string;
  owner: Address;
  mandateId: Hex;
  targetAddress: Address;
  goal: string;
  merchantUrl: string;
  vault: Address;
  token: Address;
  rpcUrl: string;
  expectedVaultRuntimeHash: Hex;
  agent: LocalAccount;
  model: ModelAdapter;
  sessionPort: SessionOpeningPort;
  limits?: AgentRunLimits;
  fetchImpl?: typeof fetch;
  liveAuthorized?: boolean;
  allowLocalFork?: boolean;
  sourceCommitHash?: string;
  sourceTreeClean?: boolean;
  deploymentVerifier?: (client: ReturnType<typeof createPublicClient>, config: MerchantConfig) => Promise<void>;
  /** Test-only local-fork state adapter. Live execution always reads the configured RPC directly. */
  financialStateReader?: (input: { sessionId: Hex; artifact: RunArtifact }) => Promise<{ agent: Address; merchant: Address; mandateId: Hex; maxAmount: bigint; redeemed: bigint; claimDeadline: bigint; status: number }>;
  assertMayExecute?: (point: "before_session_open" | "before_model_iteration" | "before_paid_service_call") => Promise<void> | void;
  onAttemptCreated?: (artifactPath: string) => Promise<void>;
  onProgress?: (state: "opening" | "running" | "finalizing", details: { sessionId?: Hex; openTransactionHash?: Hex }) => Promise<void>;
}

interface PendingPayment { toolCallId: string; requestId: string; toolName: string; arguments: unknown; cumulativeAmount: string; price: string; voucherSignature: Hex; createdAt: string; state: "pending" }

function safeText(value: unknown, max = 500): string {
  const text = (typeof value === "string" ? value : "unspecified_error").replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/-----BEGIN [^-]+ PRIVATE KEY-----[\s\S]*?-----END [^-]+ PRIVATE KEY-----/gi, "[redacted]")
    .replace(/\bBearer\s+\S+/gi, "[redacted]").replace(/\b(?:sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b/g, "[redacted]")
    .replace(/\b(?:API[_-]?KEY|PRIVATE[_-]?KEY|AUTHORIZATION|ACCESS[_-]?TOKEN|PASSWORD|SECRET)\s*[:=]\s*\S+/gi, "[redacted]");
  return text.slice(0, max) || "unspecified_error";
}

async function atomicWrite(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, data, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await rename(temp, path);
}

function structuralJson(value: unknown): string { return JSON.stringify(value, (_key, v: unknown) => typeof v === "bigint" ? v.toString() : v); }
function eventId(): string { return `evt-${randomUUID()}`; }
function bytes32Id(): Hex { return `0x${randomBytes(32).toString("hex")}` as Hex; }
function nowIso(): string { return new Date().toISOString(); }

// The model summary is free-form and citations only validate exact field values.
// Publish a deterministic summary whose claims are limited to recorded validation outcomes.
function groundedReportSummary(acceptedFindingCount: number): string {
  return `The report contains ${acceptedFindingCount} finding${acceptedFindingCount === 1 ? "" : "s"} whose citation values matched recorded evidence. Citation-value matching does not semantically verify finding statements.`;
}

class AttemptJournal {
  readonly artifactPath: string;
  readonly pendingPath: string;
  readonly indexPath: string;
  readonly artifact: RunArtifact;
  constructor(root: string, attemptId: string, artifact: RunArtifact) {
    const base = join(root, "attempts", attemptId);
    this.artifactPath = join(base, "agent-run.json"); this.pendingPath = join(base, "pending-payment.json");
    this.indexPath = join(root, "attempts-index.json"); this.artifact = artifact;
  }
  static async create(rootDir: string, runId: string, attemptId: string, metadata: RunArtifact["metadata"]): Promise<AttemptJournal> {
    const root = resolve(rootDir); await mkdir(root, { recursive: true });
    let index: z.infer<typeof AttemptIndexSchema>;
    try { index = AttemptIndexSchema.parse(JSON.parse(await readFile(join(root, "attempts-index.json"), "utf8"))); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("attempt_index_invalid"); index = { schemaVersion: SCHEMA_VERSION, runId, attempts: [] }; }
    if (index.runId !== runId || index.attempts.length >= 3 || index.attempts.some((x) => x.status === "running")) throw new Error("attempt_index_limit_or_recovery_required");
    for (const previous of index.attempts) {
      try { await readFile(join(root, "attempts", previous.attemptId, "pending-payment.json")); throw new Error("pending_payment_reconciliation_required"); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
    const id = z.string().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/).parse(attemptId);
    if (index.attempts.some((x) => x.attemptId === id)) throw new Error("attempt_id_already_exists");
    const path = `evidence/attempts/${id}/agent-run.json`;
    index.attempts.push({ attemptId: id, index: index.attempts.length + 1, status: "running", startedAt: metadata.startedAt, finishedAt: null, artifactPath: path, failureCode: null });
    AttemptIndexSchema.parse(index);
    await atomicWrite(join(root, "attempts-index.json"), JSON.stringify(index, null, 2));
    const artifact = { metadata, lifecycleStatus: "failed" as const, session: null, events: [], evidence: [], financialObligations: [],
      budget: { reservation: RESERVATION.toString(), acceptedSpend: "0", remainingRunBudget: RUN_BUDGET.toString(), redeemedAmount: "0", releasedCollateral: "0" },
      closeAuthorization: null, financialRecovery: { state: "not_started", failureClassification: null, authorizedCumulativeAmount: null,
        merchantHighestAccepted: null, onchainRedeemed: null, claimDeadline: null, pendingCollateralRelease: false, closeAttempts: 0,
        closeAuthorization: null, closeHistory: [], merchantResponses: [], lastError: null },
      settlementReceipts: [], report: null, transcript: [], tokenUsage: { input: "0", output: "0", total: "0" } } as unknown as RunArtifact;
    const journal = new AttemptJournal(root, id, artifact); await journal.flush(); return journal;
  }
  async emit(payload: EventPayload): Promise<void> {
    if (this.artifact.events.length >= MAX_EVENT_COUNT) throw new Error("event_limit_exceeded");
    const base = { eventId: eventId(), sequence: this.artifact.events.length + 1, timestamp: nowIso(), runId: this.artifact.metadata.runId, attemptId: this.artifact.metadata.attemptId };
    const event = RunEventSchema.parse({ ...base, ...payload }); this.artifact.events.push(event); await this.flush();
  }
  async persistPending(pending: PendingPayment): Promise<void> { await atomicWrite(this.pendingPath, JSON.stringify(pending, null, 2)); }
  async clearPending(): Promise<void> { await rm(this.pendingPath, { force: true }); }
  async flush(): Promise<void> {
    const json = JSON.stringify(this.artifact, null, 2);
    if (Buffer.byteLength(json) > MAX_ARTIFACT_BYTES) throw new Error("artifact_size_limit_exceeded");
    await atomicWrite(this.artifactPath, json);
  }
  async finish(status: "successful" | "failed" | "interrupted", failureCode: string | null): Promise<void> {
    const finishedAt = nowIso(); this.artifact.metadata.finishedAt = finishedAt; await this.flush();
    const index = AttemptIndexSchema.parse(JSON.parse(await readFile(this.indexPath, "utf8"))) as z.infer<typeof AttemptIndexSchema>;
    const row = index.attempts.find((x) => x.attemptId === this.artifact.metadata.attemptId);
    if (!row) throw new Error("attempt_index_row_missing");
    row.status = status; row.finishedAt = finishedAt; row.failureCode = status === "failed" ? safeText(failureCode, 128).replace(/[^A-Za-z0-9._:-]/g, "_") : null;
    AttemptIndexSchema.parse(index); await atomicWrite(this.indexPath, JSON.stringify(index, null, 2));
  }
}

async function getJson(fetchImpl: typeof fetch, url: string, init?: RequestInit): Promise<{ response: Response; body: unknown }> {
  const response = await fetchWithTimeout(fetchImpl, url, init ?? {}, 15_000);
  const text = await readBoundedText(response, 64_000);
  let body: unknown; try { body = JSON.parse(text); } catch { throw new Error("merchant_response_invalid_json"); }
  return { response, body };
}

async function readBoundedText(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  for (;;) {
    const part = await reader.read(); if (part.done) break;
    size += part.value.byteLength;
    if (size > limit) { await reader.cancel(); throw new Error("merchant_response_too_large"); }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

const PricingSchema = z.object({ chainId: z.literal(44005), vault: z.string().regex(/^0x[\da-fA-F]{40}$/), token: z.string().regex(/^0x[\da-fA-F]{40}$/),
  merchant: z.string().regex(/^0x[\da-fA-F]{40}$/), tokenDecimals: z.literal(6), prices: z.object({ addressSummary: z.string(), tokenFlows: z.string(), contractCheck: z.string() }).strict(),
  sessionPolicy: z.object({ requiredOnchainStatus: z.literal("open"), minimumReservation: z.string(), serviceEndMinimumRemainingSeconds: z.number().int(), claimDeadlineMinimumRemainingSeconds: z.number().int() }).strict() }).passthrough();
const SessionStatusSchema = z.object({ sessionId: z.string().regex(/^0x[\da-fA-F]{64}$/), status: z.string(), lifecycleState: z.string(), onchainStatus: z.enum(["open", "closed"]),
  serviceEnd: z.string(), redeemed: z.string(), highestCumulativeAmount: z.string(), maxAmount: z.string(), claimDeadline: z.string() }).passthrough();

async function validatePricing(fetchImpl: typeof fetch, merchantUrl: string, vault: Address, token: Address): Promise<Address> {
  const { response, body } = await getJson(fetchImpl, `${merchantUrl.replace(/\/$/, "")}/v1/pricing`);
  const pricing = PricingSchema.safeParse(body);
  if (!response.ok || !pricing.success || getAddress(pricing.data.vault) !== vault || getAddress(pricing.data.token) !== token ||
      pricing.data.tokenDecimals !== 6 || pricing.data.prices.addressSummary !== "2000" || pricing.data.prices.tokenFlows !== "5000" ||
      pricing.data.prices.contractCheck !== "3000" || BigInt(pricing.data.sessionPolicy.minimumReservation) > RESERVATION) throw new Error("merchant_policy_mismatch");
  return getAddress(pricing.data.merchant);
}

async function fetchWithTimeout(fetchImpl: typeof fetch, input: string, init: RequestInit, ms: number): Promise<Response> {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), ms);
  try { return await fetchImpl(input, { ...init, signal: controller.signal }); } finally { clearTimeout(timer); }
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("model_request_timeout")), ms); })]); }
  finally { if (timer) clearTimeout(timer); }
}

function normalizedResult(toolName: string, result: unknown): ServiceResult {
  const candidate = typeof result === "object" && result !== null ? { kind: toolName, ...result } : result;
  return ServiceResultSchema.parse(candidate);
}

function usageNumber(n: number): string { return Number.isSafeInteger(n) && n >= 0 ? String(n) : "0"; }

export async function runAgentAttempt(options: AgentRunOptions): Promise<{ artifactPath: string; lifecycleStatus: string }> {
  assertCredentialIsolation(process.env);
  const limits = options.limits ?? DEFAULT_LIMITS; validateLimits(limits);
  if (!options.liveAuthorized && !options.allowLocalFork) throw new Error("live_execution_disabled_requires_explicit_authorization");
  if (options.allowLocalFork && !/^http:\/\/127\.0\.0\.1(?::\d+)?\/?$/.test(options.rpcUrl)) throw new Error("local_fork_mode_requires_exact_127_0_0_1_rpc");
  if (options.liveAuthorized && (options.allowLocalFork || /^http:\/\/127\.0\.0\.1(?::\d+)?\/?$/i.test(options.rpcUrl))) throw new Error("live_execution_rejects_rehearsal_endpoint");
  if (options.agent.address === getAddress("0x0000000000000000000000000000000000000000")) throw new Error("invalid_agent_address");
  const fetchImpl = options.fetchImpl ?? fetch; const startMs = Date.now(); const deadline = startMs + limits.deadlineMs;
  const attemptId = options.attemptId ?? `attempt-${new Date().toISOString().replace(/[^0-9TZ]/g, "")}-${randomBytes(3).toString("hex")}`;
  if (options.liveAuthorized && (!options.sourceCommitHash || options.sourceTreeClean === undefined)) throw new Error("live_execution_provenance_required");
  const metadata = { schemaVersion: SCHEMA_VERSION, runId: options.runId, attemptId, chainId: 44005, vault: options.vault, agent: options.agent.address,
    merchant: "0x0000000000000000000000000000000000000000" as Address, targetAddress: options.targetAddress, goal: safeText(options.goal, 4000), modelId: MODEL_ID,
    sourceCommitHash: options.sourceCommitHash ?? null, sourceTreeClean: options.sourceTreeClean ?? null,
    createdAt: nowIso(), startedAt: nowIso(), finishedAt: null };
  const journal = await AttemptJournal.create(options.rootDir, options.runId, attemptId, metadata);
  await options.onAttemptCreated?.(journal.artifactPath);
  const emit = (e: EventPayload) => journal.emit(e);
  let sessionOpened = false;
  let sigintReceived = false; let rejectSigint!: (error: Error) => void;
  const sigintPromise = new Promise<never>((_resolve, reject) => { rejectSigint = reject; });
  const onSigint = () => { sigintReceived = true; rejectSigint(new Error("sigint_best_effort_interrupted")); };
  process.once("SIGINT", onSigint);
  try {
    if (Date.now() > deadline) throw new Error("orchestration_deadline_exceeded");
    await emit({ type: "run_started" });
    if (options.liveAuthorized) {
      assertOfficialLiveRpcEndpoint(options.rpcUrl);
      assertExpectedLiveDeployment({ vault: options.vault, token: options.token, runtimeHash: options.expectedVaultRuntimeHash });
    }
    const client = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(options.rpcUrl, { timeout: 10_000, retryCount: 0, fetchFn: fetchNoRpcRedirects }) });
    const merchantConfig: MerchantConfig = { chainId: 44005, rpcUrl: options.rpcUrl, vaultAddress: options.vault, tokenAddress: options.token, tokenDecimals: 6,
      signerKeyPath: "unread-agent-runner-placeholder", databasePath: "unread-agent-runner-placeholder", rpcTimeoutMs: 10_000, requestBodyLimitBytes: 32768,
      firstAevumBlock: 0n, checkpointAmount: 10_000n, broadcastEnabled: false, expectedRuntimeCodeHash: options.expectedVaultRuntimeHash };
    if (options.deploymentVerifier && !options.allowLocalFork) throw new Error("deployment_verifier_override_local_only");
    await (options.deploymentVerifier ?? verifyDeployment)(client, merchantConfig);
    const merchant = await validatePricing(fetchImpl, options.merchantUrl, options.vault, options.token);
    (journal.artifact.metadata as { merchant: Address }).merchant = merchant;
    await options.assertMayExecute?.("before_session_open");
    await options.onProgress?.("opening", {});
    const session = await options.sessionPort.openAndRegister({ mandateId: options.mandateId, owner: options.owner, merchant, merchantUrl: options.merchantUrl,
      agent: options.agent, limits, emit, onOpened: async (opened) => {
        sessionOpened = true;
        journal.artifact.session = { mandateId: opened.mandateId, sessionId: opened.sessionId, reservation: opened.reservation.toString(), runBudget: opened.runBudget.toString(),
          serviceDeadline: new Date(Number(opened.serviceEnd) * 1000).toISOString(), claimDeadline: new Date(Number(opened.claimDeadline) * 1000).toISOString() };
        journal.artifact.budget.reservation = opened.reservation.toString(); journal.artifact.budget.remainingRunBudget = opened.runBudget.toString(); await journal.flush();
        await options.onProgress?.("running", { sessionId: opened.sessionId });
      }, onBroadcast: async (transactionHash) => options.onProgress?.("opening", { openTransactionHash: transactionHash }) });
    const evidence = journal.artifact.evidence;
    const input: unknown[] = [{ role: "user", content: `${options.goal}\n\nSubject address: ${options.targetAddress}` }];
    journal.artifact.transcript.push({ role: "user", content: safeText(`${options.goal} Subject address: ${options.targetAddress}`, 8000) });
    let paidCallCount = 0; let reportRepairUsed = false; let finalReport: z.infer<typeof ReportSchema> | null = null;
    for (let requestIndex = 0; requestIndex < limits.maxModelRequests; requestIndex++) {
      await options.assertMayExecute?.("before_model_iteration");
      if (sigintReceived) throw new Error("sigint_best_effort_interrupted");
      const remaining = deadline - Date.now(); if (remaining <= 0) throw new Error("orchestration_deadline_exceeded");
      const requestTimeout = Math.min(limits.modelTimeoutMs, remaining);
      const reply: ModelReply = await withTimeout(Promise.race([options.model.request(input, requestTimeout, limits.maxOutputTokens), sigintPromise]), requestTimeout);
      const usage = reply.usage;
      if (reply.modelId !== undefined && reply.modelId !== MODEL_ID) throw new Error("model_response_id_mismatch");
      journal.artifact.tokenUsage.input = (BigInt(journal.artifact.tokenUsage.input) + BigInt(usageNumber(usage.input))).toString();
      journal.artifact.tokenUsage.output = (BigInt(journal.artifact.tokenUsage.output) + BigInt(usageNumber(usage.output))).toString();
      journal.artifact.tokenUsage.total = (BigInt(journal.artifact.tokenUsage.total) + BigInt(usageNumber(usage.total))).toString();
      await emit({ type: "model_response", responseId: `model-${requestIndex + 1}`, modelId: reply.modelId ?? MODEL_ID, outputText: "",
        tokenUsage: { input: usageNumber(usage.input), output: usageNumber(usage.output), total: usageNumber(usage.total) } });
      if (reply.calls.length > 1) throw new Error("parallel_model_tools_rejected");
      if (reply.calls.length === 0) {
        if (!reply.finalText) throw new Error("model_returned_no_structured_report");
        let decoded: unknown; try { decoded = JSON.parse(reply.finalText); } catch { decoded = null; }
        const reportShape = ReportSchema.safeParse(decoded);
        if (!reportShape.success) {
          if (reportRepairUsed) throw new Error("report_invalid_after_repair");
          reportRepairUsed = true;
          input.push(...reply.outputItems, { role: "user", content: "Repair the report to match the required structured schema. Keep every factual finding evidence-cited; do not invent evidence." });
          continue;
        }
        const validation = validateReportAgainstEvidence(reportShape.data, evidence);
        if (!reportRepairUsed && validation.rejected.length > reportShape.data.rejectedFindings.length) {
          reportRepairUsed = true;
          const catalog = buildEvidenceFieldCatalog(evidence);
          const rejectedDetails = validation.rejected.slice(reportShape.data.rejectedFindings.length).map((item, index) => {
            const candidate = item.finding as { citations?: Array<{ evidenceId?: string; field?: string }> };
            const citationIds = [...new Set((candidate.citations ?? []).map((citation) => citation.evidenceId).filter((id): id is string => typeof id === "string"))];
            return { index, rejectionReasons: item.rejectionReasons, evidence: citationIds.map((evidenceId) => ({ evidenceId,
              validPaths: catalog.find((entry) => entry.evidenceId === evidenceId)?.fields.map((field) => field.field) ?? [] })) };
          });
          input.push(...reply.outputItems, { role: "user", content: `Repair only the rejected findings below. Keep exact values and canonical paths; move unsupported findings into rejectedFindings. Rejections: ${JSON.stringify(rejectedDetails)}` });
          continue;
        }
        const completedPaidCalls = journal.artifact.events.filter((event) => event.type === "tool_completed" && event.paid).length;
        if (completedPaidCalls < MIN_SUCCESSFUL_PAID_CALLS) {
          if (!canReachSuccessfulPaidCallMinimum({ completedPaidCalls, acceptedPaidCalls: paidCallCount,
            acceptedSpend: BigInt(journal.artifact.budget.acceptedSpend), limits })) {
            throw new Error("minimum_paid_calls_unreachable_within_execution_limits");
          }
          input.push(...reply.outputItems, { role: "user", content: `The report is premature: ${completedPaidCalls} accepted paid calls with validated results are recorded, but successful completion requires at least ${MIN_SUCCESSFUL_PAID_CALLS}. Continue using the existing tools you select to gather additional evidence within the remaining budget. Do not invent or automatically repeat paid calls. Return the report only after the minimum is reached.` });
          continue;
        }
        finalReport = { summary: groundedReportSummary(validation.accepted.length), findings: validation.accepted, rejectedFindings: validation.rejected };
        await emit({ type: "report_validation", accepted: validation.accepted, rejected: validation.rejected });
        if (validation.accepted.length === 0) throw new Error("report_has_no_validated_findings");
        break;
      }
      const call = reply.calls[0]!;
      input.push(...reply.outputItems);
      const toolNameParsed = ToolNameSchema.safeParse(call.name);
      if (!toolNameParsed.success) {
        await emit({ type: "tool_rejected", toolCallId: safeText(call.callId, 128), requestedToolName: safeText(call.name, 100), rejectionCode: "unknown_tool", reason: "tool is not authorized" });
        input.push({ type: "function_call_output", call_id: call.callId, output: JSON.stringify({ error: "unsupported_tool" }) }); continue;
      }
      let parsedArgs: unknown; try { parsedArgs = JSON.parse(call.argumentsJson); } catch { parsedArgs = null; }
      const validated = ValidatedArgumentsSchema.safeParse({ toolName: call.name, arguments: parsedArgs });
      if (!validated.success) {
        await emit({ type: "tool_rejected", toolCallId: safeText(call.callId, 128), requestedToolName: call.name, rejectionCode: "malformed_arguments", reason: "arguments failed strict validation" });
        input.push({ type: "function_call_output", call_id: call.callId, output: JSON.stringify({ error: "invalid_arguments" }) }); continue;
      }
      const args = validated.data as ValidatedArguments;
      await emit({ type: "tool_requested", toolCallId: safeText(call.callId, 128), request: args });
      if (args.toolName !== "get_budget" && args.arguments.address.toLowerCase() !== options.targetAddress.toLowerCase()) {
        await emit({ type: "tool_rejected", toolCallId: safeText(call.callId, 128), requestedToolName: call.name, rejectionCode: "target_mismatch", reason: "tool address must match the report subject" });
        input.push({ type: "function_call_output", call_id: call.callId, output: JSON.stringify({ error: "target_mismatch" }) }); continue;
      }
      if (args.toolName === "get_budget") {
        const result = BudgetSnapshotSchema.parse({ ...journal.artifact.budget, runBudget: session.runBudget.toString(),
          acceptedSpend: journal.artifact.budget.acceptedSpend, remainingRunBudget: journal.artifact.budget.remainingRunBudget });
        await emit({ type: "tool_completed", toolCallId: safeText(call.callId, 128), toolName: "get_budget", requestId: `read-${randomUUID()}`, result,
          paid: false, acceptedOffchain: false, settlementConfirmed: false, evidenceId: null, arguments: args, observedBlock: null, price: "0", cumulativeAmount: null, voucherSignature: null });
        input.push({ type: "function_call_output", call_id: call.callId, output: structuralJson(result) }); continue;
      }
      const price = EXPECTED_PRICES[args.toolName];
      const currentSpend = BigInt(journal.artifact.budget.acceptedSpend);
      if (paidCallCount >= limits.maxPaidCalls || currentSpend + price > limits.runBudget || currentSpend + price > session.reservation) {
        await emit({ type: "tool_rejected", toolCallId: safeText(call.callId, 128), requestedToolName: call.name, rejectionCode: "budget_exceeded", reason: "paid call would exceed configured call or spending limit" });
        input.push({ type: "function_call_output", call_id: call.callId, output: JSON.stringify({ error: "budget_exceeded" }) }); continue;
      }
      const currentPricingMerchant = await validatePricing(fetchImpl, options.merchantUrl, options.vault, options.token);
      if (currentPricingMerchant !== merchant) throw new Error("merchant_identity_changed");
      const statusReply = await getJson(fetchImpl, `${options.merchantUrl.replace(/\/$/, "")}/v1/sessions/${session.sessionId}`);
      const sessionStatus = SessionStatusSchema.safeParse(statusReply.body);
      if (!statusReply.response.ok || !sessionStatus.success || sessionStatus.data.status !== "open" || sessionStatus.data.lifecycleState !== "open" || sessionStatus.data.onchainStatus !== "open" ||
          BigInt(sessionStatus.data.highestCumulativeAmount) !== currentSpend || BigInt(sessionStatus.data.maxAmount) < currentSpend + price || BigInt(sessionStatus.data.claimDeadline) < BigInt(Math.floor(Date.now() / 1000)) + 300n) {
        throw new Error("session_or_merchant_policy_changed");
      }
      if (BigInt(sessionStatus.data.serviceEnd) < BigInt(Math.floor(Date.now() / 1000)) + 300n || BigInt(sessionStatus.data.maxAmount) !== session.reservation) throw new Error("session_policy_changed");
      assertCumulativeAmountIncreases(currentSpend, currentSpend + price);
      const requestId = `agent-${randomUUID()}`; const nextCumulative = currentSpend + price;
      await options.assertMayExecute?.("before_paid_service_call");
      const signature = await signVoucher(options.agent, { verifyingContract: options.vault }, { sessionId: session.sessionId, cumulativeAmount: nextCumulative });
      const pending: PendingPayment = { toolCallId: safeText(call.callId, 128), requestId, toolName: args.toolName, arguments: args.arguments, cumulativeAmount: nextCumulative.toString(), price: price.toString(), voucherSignature: signature, createdAt: nowIso(), state: "pending" };
      await journal.persistPending(pending);
      const endpoint = { address_summary: "/v1/address-summary", token_flows: "/v1/token-flows", contract_check: "/v1/contract-check" }[args.toolName];
      const query = new URLSearchParams({ address: args.arguments.address });
      if (args.toolName === "token_flows" && "fromBlock" in args.arguments && args.arguments.fromBlock) query.set("fromBlock", args.arguments.fromBlock);
      if (args.toolName === "token_flows" && "toBlock" in args.arguments && args.arguments.toBlock) query.set("toBlock", args.arguments.toBlock);
      const headers = { "x-settlelayer-request-id": requestId, "x-settlelayer-session-id": session.sessionId, "x-settlelayer-cumulative-amount": nextCumulative.toString(), "x-settlelayer-voucher-signature": signature };
      let paidResponse: Response | undefined; let transportError: unknown;
      let paidCallGateChecked = false;
      for (let retry = 0; retry <= limits.merchantTransportRetries; retry++) {
        if (retry > 0) await emit({ type: "tool_retry", toolCallId: safeText(call.callId, 128), requestId, retryOfRequestId: requestId, reason: "transport retry reuses identical voucher binding" });
        try {
          if (!paidCallGateChecked) {
            await options.assertMayExecute?.("before_paid_service_call");
            paidCallGateChecked = true;
          }
          paidResponse = await fetchWithTimeout(fetchImpl, `${options.merchantUrl.replace(/\/$/, "")}${endpoint}?${query.toString()}`, { method: "GET", headers }, Math.min(15_000, Math.max(1000, deadline - Date.now())));
          break;
        } catch (error) {
          if (error instanceof Error && error.message === "kill_switch_enabled") { await journal.clearPending(); throw error; }
          transportError = error;
        }
      }
      if (!paidResponse) {
        const reconcile = await getJson(fetchImpl, `${options.merchantUrl.replace(/\/$/, "")}/v1/sessions/${session.sessionId}`).catch(() => null);
        if (reconcile?.response.ok) {
          const current = SessionStatusSchema.safeParse(reconcile.body);
          if (current.success && BigInt(current.data.highestCumulativeAmount) === currentSpend) {
            await journal.clearPending();
            await emit({ type: "tool_rejected", toolCallId: safeText(call.callId, 128), requestedToolName: call.name, rejectionCode: "merchant_rejected", reason: "reconciled merchant session shows no accepted cumulative advance" });
            input.push({ type: "function_call_output", call_id: call.callId, output: JSON.stringify({ error: "request_not_accepted" }) }); continue;
          }
          if (current.success && BigInt(current.data.highestCumulativeAmount) === nextCumulative) {
            const responseDigest = `0x${createHash("sha256").update("accepted_response_unavailable").digest("hex")}` as Hex;
            const obligation = FinancialObligationSchema.parse({ toolName: args.toolName, requestId, arguments: args, price: price.toString(), cumulativeAmount: nextCumulative.toString(), voucherSignature: signature,
              responseDigest, rejectionReason: "session reconciliation confirms accepted payment but the result response was lost" });
            journal.artifact.financialObligations.push(obligation); journal.artifact.budget.acceptedSpend = nextCumulative.toString();
            paidCallCount++;
            journal.artifact.budget.remainingRunBudget = (session.runBudget - nextCumulative).toString();
            await emit({ type: "paid_result_rejected", toolCallId: safeText(call.callId, 128), toolName: args.toolName, requestId, arguments: args, price: price.toString(),
              cumulativeAmount: nextCumulative.toString(), voucherSignature: signature, responseDigest, rejectionReason: obligation.rejectionReason, acceptedOffchain: true, settlementConfirmed: false });
            await journal.clearPending(); await journal.flush();
            input.push({ type: "function_call_output", call_id: call.callId, output: JSON.stringify({ error: "accepted_payment_response_lost", obligationRecorded: true }) }); continue;
          }
        }
        await emit({ type: "tool_rejected", toolCallId: safeText(call.callId, 128), requestedToolName: call.name, rejectionCode: "transport_ambiguous", reason: safeText(transportError, 400) });
        throw new Error("paid_request_outcome_ambiguous_pending_preserved");
      }
      let responseText: string;
      try { responseText = await readBoundedText(paidResponse, 64_000); }
      catch {
        // A successful HTTP status may already have committed the voucher; retain its obligation without retaining the body.
        const responseDigest = `0x${createHash("sha256").update("oversized_or_invalid_utf8_response").digest("hex")}` as Hex;
        const obligation = FinancialObligationSchema.parse({ toolName: args.toolName, requestId, arguments: args, price: price.toString(), cumulativeAmount: nextCumulative.toString(), voucherSignature: signature,
          responseDigest, rejectionReason: "merchant accepted payment but response exceeded safe parsing limit" });
        journal.artifact.financialObligations.push(obligation); journal.artifact.budget.acceptedSpend = nextCumulative.toString();
        paidCallCount++;
        journal.artifact.budget.remainingRunBudget = (session.runBudget - nextCumulative).toString();
        await emit({ type: "paid_result_rejected", toolCallId: safeText(call.callId, 128), toolName: args.toolName, requestId, arguments: args, price: price.toString(),
          cumulativeAmount: nextCumulative.toString(), voucherSignature: signature, responseDigest, rejectionReason: obligation.rejectionReason, acceptedOffchain: true, settlementConfirmed: false });
        await journal.clearPending(); await journal.flush();
        input.push({ type: "function_call_output", call_id: call.callId, output: JSON.stringify({ error: "accepted_payment_response_rejected", obligationRecorded: true }) }); continue;
      }
      const responseDigest = `0x${createHash("sha256").update(responseText).digest("hex")}` as Hex;
      let envelope: unknown; try { envelope = JSON.parse(responseText); } catch { envelope = null; }
      if (paidResponse.status !== 200) {
        await journal.clearPending();
        await emit({ type: "tool_rejected", toolCallId: safeText(call.callId, 128), requestedToolName: call.name, rejectionCode: "merchant_rejected", reason: `merchant rejected request with HTTP ${paidResponse.status}` });
        input.push({ type: "function_call_output", call_id: call.callId, output: JSON.stringify({ error: "merchant_rejected", status: paidResponse.status }) }); continue;
      }
      const wrap = z.object({ requestId: z.string(), sessionId: z.string(), endpoint: z.string(), price: z.string(), cumulativeAmount: z.string(), observedAtBlock: z.string(), result: z.unknown() }).passthrough().safeParse(envelope);
      const acceptedOffchain = wrap.success && wrap.data.requestId === requestId && wrap.data.sessionId.toLowerCase() === session.sessionId.toLowerCase() &&
        wrap.data.price === price.toString() && wrap.data.cumulativeAmount === nextCumulative.toString() && wrap.data.endpoint === endpoint;
      if (!acceptedOffchain) {
        journal.artifact.budget.acceptedSpend = nextCumulative.toString(); journal.artifact.budget.remainingRunBudget = (session.runBudget - nextCumulative).toString();
        const obligation = FinancialObligationSchema.parse({ toolName: args.toolName, requestId, arguments: args, price: price.toString(), cumulativeAmount: nextCumulative.toString(), voucherSignature: signature,
          responseDigest, rejectionReason: "merchant accepted payment but response envelope was invalid; response content withheld" });
        journal.artifact.financialObligations.push(obligation);
        paidCallCount++;
        await emit({ type: "paid_result_rejected", toolCallId: safeText(call.callId, 128), toolName: args.toolName, requestId, arguments: args, price: price.toString(),
          cumulativeAmount: nextCumulative.toString(), voucherSignature: signature, responseDigest, rejectionReason: obligation.rejectionReason, acceptedOffchain: true, settlementConfirmed: false });
        await journal.clearPending(); await journal.flush();
        input.push({ type: "function_call_output", call_id: call.callId, output: JSON.stringify({ error: "accepted_payment_response_rejected", obligationRecorded: true }) }); continue;
      }
      let normalized: ServiceResult;
      try { normalized = normalizedResult(args.toolName, wrap.data.result); }
      catch {
        journal.artifact.budget.acceptedSpend = nextCumulative.toString(); journal.artifact.budget.remainingRunBudget = (session.runBudget - nextCumulative).toString();
        const obligation = FinancialObligationSchema.parse({ toolName: args.toolName, requestId, arguments: args, price: price.toString(), cumulativeAmount: nextCumulative.toString(), voucherSignature: signature,
          responseDigest, rejectionReason: "merchant accepted payment but normalized intelligence result failed validation" });
        journal.artifact.financialObligations.push(obligation);
        paidCallCount++;
        await emit({ type: "paid_result_rejected", toolCallId: safeText(call.callId, 128), toolName: args.toolName, requestId, arguments: args, price: price.toString(),
          cumulativeAmount: nextCumulative.toString(), voucherSignature: signature, responseDigest, rejectionReason: obligation.rejectionReason, acceptedOffchain: true, settlementConfirmed: false });
        await journal.clearPending(); await journal.flush();
        input.push({ type: "function_call_output", call_id: call.callId, output: JSON.stringify({ error: "accepted_payment_result_rejected", obligationRecorded: true }) }); continue;
      }
      const observedBlock = normalized.observedAtBlock;
      if (normalized.address.toLowerCase() !== options.targetAddress.toLowerCase() || wrap.data.observedAtBlock !== observedBlock) throw new Error("merchant_result_binding_mismatch_after_acceptance");
      const evidenceId = `evidence-${randomUUID()}`;
      const record = EvidenceRecordSchema.parse({ evidenceId, toolName: args.toolName, requestId, arguments: args, observedBlock,
        price: price.toString(), cumulativeAmount: nextCumulative.toString(), voucherSignature: signature, result: normalized });
      journal.artifact.evidence.push(record); journal.artifact.budget.acceptedSpend = nextCumulative.toString();
      journal.artifact.budget.remainingRunBudget = (session.runBudget - nextCumulative).toString();
      paidCallCount++;
      await emit({ type: "tool_completed", toolCallId: safeText(call.callId, 128), toolName: args.toolName, requestId, result: normalized, paid: true,
        acceptedOffchain: true, settlementConfirmed: false, evidenceId, arguments: args, observedBlock, price: price.toString(), cumulativeAmount: nextCumulative.toString(), voucherSignature: signature });
      await journal.clearPending(); await journal.flush();
      input.push({ type: "function_call_output", call_id: call.callId, output: structuralJson({ evidenceId, result: normalized, citationCatalog: buildEvidenceFieldCatalog(evidence) }) });
    }
    if (!finalReport) throw new Error("model_iteration_limit_or_report_missing");
    journal.artifact.report = finalReport;
    await options.onProgress?.("finalizing", { sessionId: session.sessionId });
    recoveryState(journal.artifact).failureClassification = "successful";
    await closeSession(options, merchant, session.sessionId, BigInt(journal.artifact.budget.acceptedSpend), journal, emit);
    journal.artifact.lifecycleStatus = "pending_settlement";
    await journal.flush(); await journal.finish("interrupted", null);
    return { artifactPath: journal.artifactPath, lifecycleStatus: journal.artifact.lifecycleStatus };
  } catch (error) {
    const ambiguous = error instanceof Error && error.message.includes("ambiguous_pending_preserved");
    const interrupted = ambiguous || sigintReceived || (error instanceof Error && error.message.includes("sigint_best_effort_interrupted"));
    const terminal = interrupted ? { type: "run_interrupted" as const, reason: safeText(error instanceof Error ? error.message : "interrupted") } : { type: "run_failed" as const, code: safeText(error instanceof Error ? error.message : "runner_failure", 128).replace(/[^A-Za-z0-9._:-]/g, "_"), message: safeText(error) };
    try {
      const recovery = recoveryState(journal.artifact);
      recovery.failureClassification = interrupted ? "interrupted" : "failed";
      if (sessionOpened && journal.artifact.session) {
        if (ambiguous) {
          recovery.state = "blocked"; recovery.lastError = "ambiguous payment must be reconciled before close authorization";
        } else if (journal.artifact.events.some((event) => event.type === "session_registered") && recovery.closeAttempts < 2) {
          try { await authorizeAndClose(options, journal, journal.artifact.metadata.merchant as Address, journal.artifact.session.sessionId as Hex, true); }
          catch (recoveryError) {
            recovery.lastError = safeText(recoveryError instanceof Error ? recoveryError.message : "financial_finalization_failed", 300);
            if (recovery.state !== "closed_offchain" && recovery.state !== "close_accepted" && recovery.state !== "settled") recovery.state = "unavailable";
          }
        } else if (!journal.artifact.events.some((event) => event.type === "session_registered")) {
          recovery.state = "blocked"; recovery.lastError = "session is not merchant registered; manual recovery required";
        }
      }
      if (ambiguous) {
        journal.artifact.lifecycleStatus = "payment_reconciliation";
        journal.artifact.metadata.finishedAt = nowIso();
        const pending = JSON.parse(await readFile(journal.pendingPath, "utf8")) as PendingPayment;
        await emit({ type: "payment_pending", toolCallId: pending.toolCallId, toolName: pending.toolName as "address_summary" | "token_flows" | "contract_check",
          requestId: pending.requestId, arguments: { toolName: pending.toolName, arguments: pending.arguments } as ValidatedArguments,
          price: pending.price, cumulativeAmount: pending.cumulativeAmount, voucherSignature: pending.voucherSignature, createdAt: pending.createdAt });
      } else {
        const registered = journal.artifact.events.some((e) => e.type === "session_registered");
        journal.artifact.lifecycleStatus = sessionOpened ? registered ? interrupted ? "interrupted" : "failed" : "session_opened_unregistered" : "pre_session_failure";
        journal.artifact.metadata.finishedAt = nowIso();
        await emit(terminal as never);
      }
      await journal.flush(); await journal.finish(interrupted ? "interrupted" : "failed", interrupted ? null : (terminal as { code?: string }).code ?? "runner_failure");
    } catch { /* retain last atomically persisted artifact and running index for explicit recovery */ }
    throw new Error(safeText(error instanceof Error ? error.message : "runner_failure"));
  } finally { process.off("SIGINT", onSigint); }
}

export async function finalizeAgentAttempt(input: { artifactPath: string; attemptIndexPath: string; merchantUrl: string; rpcUrl: string; vault: Address; token: Address;
  expectedVaultRuntimeHash: Hex; maxWaitMs?: number; fetchImpl?: typeof fetch }): Promise<"pending_settlement" | "completed" | "failed_settled"> {
  const fetchImpl = input.fetchImpl ?? fetch; const maxWaitMs = Math.min(120_000, Math.max(0, input.maxWaitMs ?? 20_000));
  const artifact = RunArtifactSchema.parse(JSON.parse(await readFile(input.artifactPath, "utf8"))) as RunArtifact;
  const successfulRun = artifact.lifecycleStatus === "pending_settlement";
  const failedRecovery = artifact.lifecycleStatus === "failed" || artifact.lifecycleStatus === "interrupted";
  if (!artifact.session || (!successfulRun && !failedRecovery) || (successfulRun && (!artifact.closeAuthorization || !artifact.report)) ||
      (failedRecovery && !artifact.financialRecovery)) throw new Error("attempt_not_ready_for_settlement_finalization");
  const client = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(input.rpcUrl, { timeout: 10_000, retryCount: 0, fetchFn: fetchNoRpcRedirects }) });
  const config = { chainId: 44005, rpcUrl: input.rpcUrl, vaultAddress: input.vault, tokenAddress: input.token, tokenDecimals: 6, signerKeyPath: "unused",
    databasePath: "unused", rpcTimeoutMs: 10_000, requestBodyLimitBytes: 32768, firstAevumBlock: 0n, checkpointAmount: 10_000n, broadcastEnabled: false,
    expectedRuntimeCodeHash: input.expectedVaultRuntimeHash } satisfies MerchantConfig;
  await verifyDeployment(client, config);
  const sessionId = artifact.session.sessionId as Hex;
  const close = artifact.closeAuthorization;
  if (close) {
    const typedClose: CloseRequest = { sessionId, merchant: artifact.metadata.merchant as Address, finalCumulativeAmount: BigInt(close.finalCumulativeAmount),
      requestId: close.requestId as Hex, expiresAt: BigInt(close.expiresAtUnix ?? Math.floor(Date.parse(close.expiresAt) / 1000)) };
    if (typedClose.finalCumulativeAmount.toString() !== artifact.budget.acceptedSpend ||
        (await recoverCloseRequestSigner(input.vault, typedClose, close.signature as Hex)).toLowerCase() !== artifact.metadata.agent.toLowerCase()) throw new Error("close_signature_invalid");
  }
  for (const evidence of artifact.evidence) {
    const recovered = await recoverVoucherSigner({ verifyingContract: input.vault }, { sessionId, cumulativeAmount: BigInt(evidence.cumulativeAmount) }, evidence.voucherSignature as Hex);
    if (recovered.toLowerCase() !== artifact.metadata.agent.toLowerCase()) throw new Error("voucher_signature_invalid");
  }
  const sessionUrl = `${input.merchantUrl.replace(/\/$/, "")}/v1/sessions/${sessionId}`;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() <= deadline) {
    const sessionResponse = await getJson(fetchImpl, sessionUrl);
    if (!sessionResponse.response.ok || typeof sessionResponse.body !== "object" || sessionResponse.body === null) throw new Error("merchant_session_reconciliation_failed");
    const settlementTransactions = (sessionResponse.body as { settlementTransactions?: Array<Record<string, unknown>> }).settlementTransactions ?? [];
    let cumulative = 0n; const receipts: RunArtifact["settlementReceipts"] = [];
    let finalUnused = 0n; let closed = false;
    for (const tx of settlementTransactions) {
      if (tx.state !== "confirmed" || typeof tx.transactionHash !== "string") continue;
      const receipt = await client.getTransactionReceipt({ hash: tx.transactionHash as Hex });
      if (receipt.status !== "success") throw new Error("settlement_transaction_reverted");
      const minedBlock = await client.getBlock({ blockNumber: receipt.blockNumber });
      const redeems = parseEventLogs({ abi: settleLayerVaultAbi, logs: receipt.logs, eventName: "Redeemed", strict: false })
        .filter((e) => e.args.sessionId?.toLowerCase() === sessionId.toLowerCase());
      const closes = parseEventLogs({ abi: settleLayerVaultAbi, logs: receipt.logs, eventName: "SessionClosed", strict: false })
        .filter((e) => e.args.sessionId?.toLowerCase() === sessionId.toLowerCase());
      const redeem = redeems.at(-1);
      const payment = redeem?.args.payment;
      if (redeem) {
        const next = redeem.args.cumulativeAmount; const increment = payment;
        if (next === undefined || increment === undefined) throw new Error("redemption_event_fields_missing");
        if (next - cumulative !== increment) throw new Error("decoded_settlement_increment_mismatch");
        cumulative = next;
      }
      const closeEvent = closes.at(-1); if (closeEvent) {
        const unusedReturned = closeEvent.args.unusedReturned;
        if (unusedReturned === undefined) throw new Error("session_closed_event_fields_missing");
        closed = true; finalUnused += unusedReturned;
      }
      const unusedReturned = closeEvent?.args.unusedReturned;
      if (redeem || closeEvent) receipts.push({ transactionHash: receipt.transactionHash, status: "confirmed", kind: closeEvent ? closeEvent.args.reason === 2 ? "release" : "redemption" : "checkpoint",
        blockNumber: receipt.blockNumber.toString(), cumulativeRedeemedAmount: cumulative.toString(), incrementalPayment: payment?.toString() ?? "0",
        closeStatus: closeEvent ? "closed" : "open", releasedCollateral: unusedReturned?.toString() ?? "0", confirmedAt: new Date(Number(minedBlock.timestamp) * 1000).toISOString() });
    }
    const live = await readOnchainSession(client, config, sessionId);
    if (live.session.status === 2 && live.session.redeemed === BigInt(artifact.budget.acceptedSpend) && closed && cumulative === live.session.redeemed &&
        finalUnused === BigInt(artifact.session.reservation) - live.session.redeemed) {
      artifact.settlementReceipts = receipts; artifact.budget.redeemedAmount = cumulative.toString(); artifact.budget.releasedCollateral = finalUnused.toString();
      if (successfulRun) {
        artifact.lifecycleStatus = "completed";
        for (const receipt of receipts) await appendEvent(artifact, { type: "settlement_confirmed", receipt, acceptedOffchain: true, settlementConfirmed: true });
        await appendEvent(artifact, { type: "run_completed", report: artifact.report! });
      } else {
        const terminalIndex = artifact.events.findIndex((event) => event.type === "run_failed" || event.type === "run_interrupted");
        if (terminalIndex < 0) throw new Error("failed_attempt_terminal_classification_missing");
        const terminal = artifact.events.splice(terminalIndex, 1)[0]!;
        for (const receipt of receipts) await appendEvent(artifact, { type: "settlement_confirmed", receipt, acceptedOffchain: true, settlementConfirmed: true });
        artifact.events.push({ ...terminal, sequence: artifact.events.length + 1, timestamp: nowIso() } as RunEvent);
        recoveryState(artifact).state = "settled"; recoveryState(artifact).pendingCollateralRelease = false;
      }
      artifact.metadata.finishedAt = nowIso();
      RunArtifactSchema.parse(artifact);
      await atomicWrite(input.artifactPath, JSON.stringify(artifact, null, 2));
      const attemptIndex = AttemptIndexSchema.parse(JSON.parse(await readFile(input.attemptIndexPath, "utf8")));
      const row = attemptIndex.attempts.find((a) => a.attemptId === artifact.metadata.attemptId);
      if (!row || (successfulRun ? row.status !== "interrupted" : row.status !== "failed" && row.status !== "interrupted")) throw new Error("attempt_index_recovery_row_invalid");
      if (successfulRun) { row.status = "successful"; row.failureCode = null; }
      row.finishedAt = artifact.metadata.finishedAt;
      AttemptIndexSchema.parse(attemptIndex); await atomicWrite(input.attemptIndexPath, JSON.stringify(attemptIndex, null, 2));
      return successfulRun ? "completed" : "failed_settled";
    }
    if (Date.now() >= deadline) return "pending_settlement";
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 1000));
  }
  return "pending_settlement";
}

export async function reconcilePendingPayment(input: { artifactPath: string; merchantUrl: string; fetchImpl?: typeof fetch }): Promise<"accepted_and_recorded" | "confirmed_not_accepted"> {
  const artifact = RunArtifactSchema.parse(JSON.parse(await readFile(input.artifactPath, "utf8"))) as RunArtifact;
  if (!artifact.session) throw new Error("attempt_has_no_ambiguous_payment");
  const pendingPath = join(dirname(input.artifactPath), "pending-payment.json");
  const pending = z.object({ toolCallId: z.string(), requestId: z.string(), toolName: z.enum(["address_summary", "token_flows", "contract_check"]),
    arguments: z.unknown(), cumulativeAmount: z.string().regex(/^(0|[1-9][0-9]*)$/), price: z.string().regex(/^(0|[1-9][0-9]*)$/),
    voucherSignature: z.string().regex(/^0x[\da-fA-F]{130}$/), createdAt: z.string().datetime({ offset: true }), state: z.literal("pending") }).strict().parse(JSON.parse(await readFile(pendingPath, "utf8")));
  const alreadyRecorded = artifact.evidence.some((e) => e.requestId === pending.requestId) || artifact.financialObligations.some((e) => e.requestId === pending.requestId);
  if (artifact.lifecycleStatus === "interrupted" && alreadyRecorded) { await rm(pendingPath, { force: true }); return "accepted_and_recorded"; }
  if (artifact.lifecycleStatus !== "payment_reconciliation") throw new Error("attempt_has_no_ambiguous_payment");
  const args = ValidatedArgumentsSchema.parse({ toolName: pending.toolName, arguments: pending.arguments });
  const fetchImpl = input.fetchImpl ?? fetch; const base = input.merchantUrl.replace(/\/$/, ""); const sessionId = artifact.session.sessionId;
  const status = await getJson(fetchImpl, `${base}/v1/sessions/${sessionId}`);
  if (!status.response.ok) throw new Error("pending_payment_reconciliation_unavailable");
  const current = SessionStatusSchema.parse(status.body);
  const oldSpend = BigInt(artifact.budget.acceptedSpend); const next = BigInt(pending.cumulativeAmount);
  const finishRecovered = async (reason: string) => {
    artifact.lifecycleStatus = "interrupted";
    await appendEvent(artifact, { type: "run_interrupted", reason });
    artifact.metadata.finishedAt = nowIso();
    RunArtifactSchema.parse(artifact); await atomicWrite(input.artifactPath, JSON.stringify(artifact, null, 2)); await rm(pendingPath, { force: true });
    const indexPath = join(dirname(dirname(dirname(input.artifactPath))), "attempts-index.json");
    const index = AttemptIndexSchema.parse(JSON.parse(await readFile(indexPath, "utf8")));
    const row = index.attempts.find((a) => a.attemptId === artifact.metadata.attemptId);
    if (!row || row.status !== "interrupted") throw new Error("attempt_index_recovery_row_invalid");
    row.finishedAt = artifact.metadata.finishedAt; AttemptIndexSchema.parse(index); await atomicWrite(indexPath, JSON.stringify(index, null, 2));
  };
  if (artifact.evidence.some((e) => e.requestId === pending.requestId) || artifact.financialObligations.some((e) => e.requestId === pending.requestId)) {
    await finishRecovered("ambiguous paid request already reconciled into this attempt"); return "accepted_and_recorded";
  }
  if (BigInt(current.highestCumulativeAmount) === oldSpend) {
    await finishRecovered("merchant session confirms ambiguous request was not accepted"); return "confirmed_not_accepted";
  }
  if (BigInt(current.highestCumulativeAmount) !== next) throw new Error("merchant_session_cumulative_conflicts_with_pending_request");
  const retryEvent = { eventId: eventId(), sequence: artifact.events.length + 1, timestamp: nowIso(), runId: artifact.metadata.runId, attemptId: artifact.metadata.attemptId,
    type: "tool_retry" as const, toolCallId: pending.toolCallId, requestId: pending.requestId, retryOfRequestId: pending.requestId,
    reason: "recovery replays the exact persisted request ID and voucher" };
  artifact.events.push(RunEventSchema.parse(retryEvent));
  const endpoint = { address_summary: "/v1/address-summary", token_flows: "/v1/token-flows", contract_check: "/v1/contract-check" }[pending.toolName];
  const argsObj = args.arguments;
  const query = new URLSearchParams({ address: argsObj.address });
  if (pending.toolName === "token_flows" && "fromBlock" in argsObj && argsObj.fromBlock) query.set("fromBlock", argsObj.fromBlock);
  if (pending.toolName === "token_flows" && "toBlock" in argsObj && argsObj.toBlock) query.set("toBlock", argsObj.toBlock);
  const response = await fetchImpl(`${base}${endpoint}?${query.toString()}`, { headers: {
    "x-settlelayer-request-id": pending.requestId, "x-settlelayer-session-id": sessionId,
    "x-settlelayer-cumulative-amount": pending.cumulativeAmount, "x-settlelayer-voucher-signature": pending.voucherSignature,
  } });
  const bodyText = await readBoundedText(response, 64_000);
  const responseDigest = `0x${createHash("sha256").update(bodyText).digest("hex")}` as Hex;
  let envelope: unknown; try { envelope = JSON.parse(bodyText); } catch { envelope = null; }
  const parsed = z.object({ requestId: z.string(), sessionId: z.string(), endpoint: z.string(), price: z.string(), cumulativeAmount: z.string(), observedAtBlock: z.string(), result: z.unknown() }).passthrough().safeParse(envelope);
  let normalized: ServiceResult | undefined;
  if (response.status === 200 && parsed.success && parsed.data.requestId === pending.requestId && parsed.data.sessionId.toLowerCase() === sessionId.toLowerCase() &&
      parsed.data.endpoint === endpoint && parsed.data.price === pending.price && parsed.data.cumulativeAmount === pending.cumulativeAmount) {
    try { normalized = normalizedResult(pending.toolName, parsed.data.result); } catch { normalized = undefined; }
  }
  const price = BigInt(pending.price);
  if (normalized) {
    const evidenceId = `evidence-${randomUUID()}`;
    const record = EvidenceRecordSchema.parse({ evidenceId, toolName: pending.toolName, requestId: pending.requestId, arguments: args,
      observedBlock: normalized.observedAtBlock, price: pending.price, cumulativeAmount: pending.cumulativeAmount,
      voucherSignature: pending.voucherSignature, result: normalized });
    artifact.evidence.push(record);
    await appendEvent(artifact, { type: "tool_completed", toolCallId: pending.toolCallId, toolName: pending.toolName, requestId: pending.requestId,
      result: normalized, paid: true, acceptedOffchain: true, settlementConfirmed: false, evidenceId, arguments: args,
      observedBlock: normalized.observedAtBlock, price: pending.price, cumulativeAmount: pending.cumulativeAmount, voucherSignature: pending.voucherSignature });
  } else {
    const obligation = FinancialObligationSchema.parse({ toolName: pending.toolName, requestId: pending.requestId, arguments: args, price: pending.price,
      cumulativeAmount: pending.cumulativeAmount, voucherSignature: pending.voucherSignature, responseDigest,
      rejectionReason: "accepted payment response remained invalid during idempotent recovery; body withheld" });
    artifact.financialObligations.push(obligation);
    await appendEvent(artifact, { type: "paid_result_rejected", toolCallId: pending.toolCallId, toolName: pending.toolName, requestId: pending.requestId,
      arguments: args, price: pending.price, cumulativeAmount: pending.cumulativeAmount, voucherSignature: pending.voucherSignature,
      responseDigest, rejectionReason: obligation.rejectionReason, acceptedOffchain: true, settlementConfirmed: false });
  }
  artifact.budget.acceptedSpend = next.toString(); artifact.budget.remainingRunBudget = (BigInt(artifact.session.runBudget) - next).toString();
  await finishRecovered("ambiguous request reconciled; model loop remains interrupted and requires a new attempt");
  return "accepted_and_recorded";
}

export async function recoverRunningAgentAttempts(rootDir: string): Promise<number> {
  const root = resolve(rootDir); const indexPath = join(root, "attempts-index.json");
  const index = AttemptIndexSchema.parse(JSON.parse(await readFile(indexPath, "utf8"))) as z.infer<typeof AttemptIndexSchema>;
  const running = index.attempts.filter((a) => a.status === "running");
  for (const row of running) {
    const folder = join(root, "attempts", row.attemptId); const artifactPath = join(folder, "agent-run.json");
    const artifact = JSON.parse(await readFile(artifactPath, "utf8")) as RunArtifact;
    if (artifact.metadata.runId !== index.runId || artifact.metadata.attemptId !== row.attemptId) throw new Error("running_attempt_metadata_mismatch");
    if (artifact.events.length === 0) await appendEvent(artifact, { type: "run_started" });
    if (artifact.events.at(-1)?.type === "run_completed" || artifact.events.at(-1)?.type === "run_failed" || artifact.events.at(-1)?.type === "run_interrupted") throw new Error("running_attempt_has_terminal_event");
    const pendingPath = join(folder, "pending-payment.json"); let pending: PendingPayment | undefined;
    try { pending = JSON.parse(await readFile(pendingPath, "utf8")) as PendingPayment; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("pending_payment_file_invalid"); }
    if (pending) {
      if (!artifact.session) throw new Error("pending_payment_without_session_metadata_requires_manual_reconciliation");
      artifact.lifecycleStatus = "payment_reconciliation";
      if (!artifact.events.some((e) => e.type === "payment_pending")) {
        await appendEvent(artifact, { type: "payment_pending", toolCallId: pending.toolCallId, toolName: pending.toolName as "address_summary" | "token_flows" | "contract_check",
          requestId: pending.requestId, arguments: { toolName: pending.toolName, arguments: pending.arguments } as ValidatedArguments,
          price: pending.price, cumulativeAmount: pending.cumulativeAmount, voucherSignature: pending.voucherSignature, createdAt: pending.createdAt });
      }
    } else if (artifact.session) {
      const opened = artifact.events.some((e) => e.type === "session_opened"); const registered = artifact.events.some((e) => e.type === "session_registered");
      artifact.lifecycleStatus = opened && !registered ? "session_opened_unregistered" : "interrupted";
      await appendEvent(artifact, { type: "run_interrupted", reason: "process ended before the attempt was finalized; prior events retained" });
    } else {
      if (artifact.events[0]?.type !== "run_started") throw new Error("pre_session_attempt_cannot_be_recovered_safely");
      if (artifact.events.some((e) => e.type === "session_opened")) throw new Error("opened_session_missing_metadata_requires_chain_reconciliation");
      artifact.lifecycleStatus = "interrupted";
      await appendEvent(artifact, { type: "run_interrupted", reason: "process ended before session creation; prior events retained" });
    }
    artifact.metadata.finishedAt = nowIso(); RunArtifactSchema.parse(artifact); await atomicWrite(artifactPath, JSON.stringify(artifact, null, 2));
    row.status = "interrupted"; row.finishedAt = artifact.metadata.finishedAt; row.failureCode = null;
  }
  if (running.length) { AttemptIndexSchema.parse(index); await atomicWrite(indexPath, JSON.stringify(index, null, 2)); }
  return running.length;
}

async function appendEvent(artifact: RunArtifact, payload: EventPayload): Promise<void> {
  const parsed = RunEventSchema.parse({ ...payload, eventId: eventId(), sequence: artifact.events.length + 1, timestamp: nowIso(),
    runId: artifact.metadata.runId, attemptId: artifact.metadata.attemptId });
  artifact.events.push(parsed);
}

async function locallyAuthorizedCumulative(artifact: RunArtifact, vault: Address): Promise<bigint> {
  if (!artifact.session) throw new Error("financial_recovery_session_missing");
  const payments = [...artifact.evidence.map((item) => ({ cumulative: item.cumulativeAmount, price: item.price, signature: item.voucherSignature })),
    ...artifact.financialObligations.map((item) => ({ cumulative: item.cumulativeAmount, price: item.price, signature: item.voucherSignature }))]
    .sort((a, b) => BigInt(a.cumulative) < BigInt(b.cumulative) ? -1 : BigInt(a.cumulative) > BigInt(b.cumulative) ? 1 : 0);
  let cumulative = 0n;
  for (const payment of payments) {
    cumulative += BigInt(payment.price);
    if (cumulative.toString() !== payment.cumulative) throw new Error("authorized_payment_cumulative_conflict");
    const recovered = await recoverVoucherSigner({ verifyingContract: vault }, { sessionId: artifact.session.sessionId as Hex, cumulativeAmount: cumulative }, payment.signature as Hex);
    if (recovered.toLowerCase() !== artifact.metadata.agent.toLowerCase()) throw new Error("authorized_payment_signer_conflict");
  }
  if (cumulative.toString() !== artifact.budget.acceptedSpend || cumulative > BigInt(artifact.session.runBudget) || cumulative > BigInt(artifact.session.reservation)) {
    throw new Error("authorized_payment_amount_outside_local_budget");
  }
  return cumulative;
}

function recoveryState(artifact: RunArtifact) {
  artifact.financialRecovery ??= { state: "not_started", failureClassification: null, authorizedCumulativeAmount: null,
    merchantHighestAccepted: null, onchainRedeemed: null, claimDeadline: null, pendingCollateralRelease: false, closeAttempts: 0,
    closeAuthorization: null, closeHistory: [], merchantResponses: [], lastError: null };
  return artifact.financialRecovery;
}

async function verifiedFinancialSnapshot(options: { artifact: RunArtifact; merchantUrl: string; rpcUrl: string; vault: Address; token: Address;
  expectedVaultRuntimeHash: Hex; fetchImpl: typeof fetch; allowLocalFork?: boolean; financialStateReader?: AgentRunOptions["financialStateReader"] }): Promise<{
    amount: bigint; merchantStatus: z.infer<typeof SessionStatusSchema>;
    liveSession: { agent: Address; merchant: Address; mandateId: Hex; maxAmount: bigint; redeemed: bigint; claimDeadline: bigint; status: number } }> {
  const artifact = options.artifact; const meta = artifact.session; if (!meta) throw new Error("financial_recovery_session_missing");
  const recovery = recoveryState(artifact); const amount = await locallyAuthorizedCumulative(artifact, options.vault);
  const client = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(options.rpcUrl, { timeout: 10_000, retryCount: 0, fetchFn: fetchNoRpcRedirects }) });
  const config = { chainId: 44005, rpcUrl: options.rpcUrl, vaultAddress: options.vault, tokenAddress: options.token, tokenDecimals: 6,
    signerKeyPath: "unused", databasePath: "unused", rpcTimeoutMs: 10_000, requestBodyLimitBytes: 32768, firstAevumBlock: 0n,
    checkpointAmount: 10_000n, broadcastEnabled: false, expectedRuntimeCodeHash: options.expectedVaultRuntimeHash } satisfies MerchantConfig;
  if (options.financialStateReader) {
    if (!options.allowLocalFork) throw new Error("financial_state_reader_is_local_fork_only");
  } else await verifyDeployment(client, config);
  const pricing = await getJson(options.fetchImpl, `${options.merchantUrl.replace(/\/$/, "")}/v1/pricing`);
  const pricingBody = z.object({ merchant: z.string().regex(/^0x[\da-fA-F]{40}$/) }).passthrough().parse(pricing.body);
  if (!pricing.response.ok || getAddress(pricingBody.merchant).toLowerCase() !== artifact.metadata.merchant.toLowerCase()) throw new Error("financial_recovery_merchant_identity_mismatch");
  const sessionId = meta.sessionId as Hex;
  const statusResponse = await getJson(options.fetchImpl, `${options.merchantUrl.replace(/\/$/, "")}/v1/sessions/${sessionId}`);
  if (!statusResponse.response.ok) throw new Error("financial_recovery_merchant_status_unavailable");
  const merchantStatus = SessionStatusSchema.parse(statusResponse.body);
  if (merchantStatus.sessionId.toLowerCase() !== sessionId.toLowerCase() || merchantStatus.maxAmount !== meta.reservation ||
      BigInt(merchantStatus.highestCumulativeAmount) !== amount) throw new Error("financial_recovery_merchant_financial_state_mismatch");
  const liveSession = options.financialStateReader ? await options.financialStateReader({ sessionId, artifact }) :
    (await readOnchainSession(client, config, sessionId)).session;
  if (liveSession.agent.toLowerCase() !== artifact.metadata.agent.toLowerCase() || liveSession.merchant.toLowerCase() !== artifact.metadata.merchant.toLowerCase() ||
      liveSession.maxAmount.toString() !== meta.reservation || liveSession.mandateId.toLowerCase() !== meta.mandateId.toLowerCase() ||
      liveSession.redeemed > amount || BigInt(merchantStatus.redeemed) !== liveSession.redeemed ||
      (merchantStatus.onchainStatus === "closed") !== (liveSession.status === 2)) {
    throw new Error("financial_recovery_onchain_identity_or_state_mismatch");
  }
  recovery.authorizedCumulativeAmount = amount.toString(); recovery.merchantHighestAccepted = merchantStatus.highestCumulativeAmount;
  recovery.onchainRedeemed = liveSession.redeemed.toString(); recovery.claimDeadline = liveSession.claimDeadline.toString();
  if (merchantStatus.status === "closed_offchain") recovery.state = "closed_offchain";
  else if (!["close_authorized", "close_accepted"].includes(recovery.state)) recovery.state = "status_checked";
  recovery.pendingCollateralRelease = liveSession.status === 1;
  return { amount, merchantStatus, liveSession };
}

type CloseExecutionOptions = Pick<AgentRunOptions, "agent" | "merchantUrl" | "rpcUrl" | "vault" | "token" | "expectedVaultRuntimeHash" | "fetchImpl" | "allowLocalFork" | "financialStateReader">;
async function authorizeAndClose(options: CloseExecutionOptions, journal: AttemptJournal, expectedMerchant: Address, sessionId: Hex,
  recordLifecycleEvents: boolean): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch; const recovery = recoveryState(journal.artifact);
  const snapshot = await verifiedFinancialSnapshot({ artifact: journal.artifact, merchantUrl: options.merchantUrl, rpcUrl: options.rpcUrl,
    vault: options.vault, token: options.token, expectedVaultRuntimeHash: options.expectedVaultRuntimeHash, fetchImpl,
    allowLocalFork: options.allowLocalFork, financialStateReader: options.financialStateReader });
  if (expectedMerchant.toLowerCase() !== journal.artifact.metadata.merchant.toLowerCase() || snapshot.amount !== BigInt(journal.artifact.budget.acceptedSpend)) {
    throw new Error("close_amount_not_locally_authorized");
  }
  if (snapshot.liveSession.status === 2) { recovery.state = "settled"; recovery.pendingCollateralRelease = false; await journal.flush(); return; }
  if (snapshot.merchantStatus.status === "closed_offchain") {
    recovery.state = "closed_offchain"; recovery.pendingCollateralRelease = true; await journal.flush();
    return;
  }
  let lastStatus = 0;
  const firstAttempt = recovery.closeAttempts;
  for (let attempt = firstAttempt; attempt < 2; attempt++) {
    const requestId = bytes32Id(); const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 240);
    const typed: CloseRequest = { sessionId, merchant: expectedMerchant, finalCumulativeAmount: snapshot.amount, requestId, expiresAt };
    const signature = await signCloseRequest(options.agent, options.vault, typed);
    const authorization = { requestId, finalCumulativeAmount: snapshot.amount.toString(), expiresAt: new Date(Number(expiresAt) * 1000).toISOString(),
      expiresAtUnix: Number(expiresAt), signature };
    journal.artifact.closeAuthorization = authorization;
    recovery.closeAuthorization = { requestId, finalCumulativeAmount: snapshot.amount.toString(), expiresAtUnix: Number(expiresAt), signature };
    recovery.closeAttempts = attempt + 1; recovery.state = "close_authorized"; recovery.lastError = null;
    recovery.closeHistory.push({ requestId, finalCumulativeAmount: snapshot.amount.toString(), expiresAtUnix: Number(expiresAt), signature, responseStatus: null, responseBody: null });
    await journal.flush();
    const response = await fetchWithTimeout(fetchImpl, options.merchantUrl.replace(/\/$/, "") + `/v1/sessions/${sessionId}/close`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId, finalCumulativeAmount: snapshot.amount.toString(), expiresAt: Number(expiresAt), signature }) }, 15_000);
    lastStatus = response.status; const body = safeText(await readBoundedText(response, 16_000), 4000);
    const history = recovery.closeHistory.at(-1)!; history.responseStatus = response.status; history.responseBody = body;
    recovery.merchantResponses.push({ status: response.status, body }); recovery.merchantResponses = recovery.merchantResponses.slice(-4); await journal.flush();
    if (response.status === 202) {
      recovery.state = "close_accepted"; recovery.pendingCollateralRelease = true; await journal.flush();
      try {
        const afterClose = await verifiedFinancialSnapshot({ artifact: journal.artifact, merchantUrl: options.merchantUrl, rpcUrl: options.rpcUrl,
          vault: options.vault, token: options.token, expectedVaultRuntimeHash: options.expectedVaultRuntimeHash, fetchImpl,
          allowLocalFork: options.allowLocalFork, financialStateReader: options.financialStateReader });
        if (afterClose.merchantStatus.status === "closed_offchain") {
          recovery.state = "closed_offchain"; recovery.pendingCollateralRelease = true; await journal.flush();
        } else if (afterClose.liveSession.status === 2) {
          recovery.state = "settled"; recovery.pendingCollateralRelease = false; await journal.flush();
        }
      } catch (error) { recovery.lastError = safeText(error instanceof Error ? error.message : "post_close_status_unavailable", 300); await journal.flush(); }
      if (recordLifecycleEvents) {
        await journal.emit({ type: "close_requested", closeAuthorization: authorization, acceptedOffchain: false, settlementConfirmed: false });
        await journal.emit({ type: "close_accepted", requestId, acceptedAt: nowIso(), acceptedOffchain: true, settlementConfirmed: false });
        await journal.emit({ type: "settlement_pending", intentId: `close-${requestId}`, kind: "redemption", cumulativeRedeemedAmount: snapshot.amount.toString(), transactionHash: null, acceptedOffchain: true, settlementConfirmed: false });
      }
      return;
    }
    if (response.status !== 409 || attempt > 0) throw new Error(`signed_close_rejected_http_${response.status}`);
    const reread = await verifiedFinancialSnapshot({ artifact: journal.artifact, merchantUrl: options.merchantUrl, rpcUrl: options.rpcUrl,
      vault: options.vault, token: options.token, expectedVaultRuntimeHash: options.expectedVaultRuntimeHash, fetchImpl,
      allowLocalFork: options.allowLocalFork, financialStateReader: options.financialStateReader });
    if (reread.amount !== snapshot.amount || reread.merchantStatus.status === "closed_offchain" || reread.liveSession.status !== 1) {
      recovery.state = reread.merchantStatus.status === "closed_offchain" ? "closed_offchain" : "blocked";
      recovery.pendingCollateralRelease = reread.liveSession.status === 1; await journal.flush();
      throw new Error("close_conflict_not_reconciled_to_authorized_amount");
    }
  }
  throw new Error(`signed_close_rejected_http_${lastStatus}`);
}

async function closeSession(options: AgentRunOptions, merchant: Address, sessionId: Hex, _amount: bigint, journal: AttemptJournal,
  _emit: (event: EventPayload) => Promise<void>): Promise<void> {
  await authorizeAndClose(options, journal, merchant, sessionId, true);
  if (!journal.artifact.events.some((event) => event.type === "close_accepted")) throw new Error("close_not_accepted_by_merchant");
}

export async function recoverAttemptCloseAuthorization(input: { artifactPath: string; merchantUrl: string; rpcUrl: string; vault: Address; token: Address;
  expectedVaultRuntimeHash: Hex; agent: LocalAccount; fetchImpl?: typeof fetch }): Promise<string> {
  let artifact = RunArtifactSchema.parse(JSON.parse(await readFile(input.artifactPath, "utf8"))) as RunArtifact;
  const pendingPath = join(dirname(input.artifactPath), "pending-payment.json");
  let pendingExists = true;
  try { await readFile(pendingPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    pendingExists = false;
  }
  if (pendingExists) {
    await reconcilePendingPayment({ artifactPath: input.artifactPath, merchantUrl: input.merchantUrl, fetchImpl: input.fetchImpl });
    artifact = RunArtifactSchema.parse(JSON.parse(await readFile(input.artifactPath, "utf8"))) as RunArtifact;
  }
  if (!artifact.session || !["failed", "interrupted", "payment_reconciliation", "session_opened_unregistered"].includes(artifact.lifecycleStatus)) {
    throw new Error("attempt_not_eligible_for_financial_recovery");
  }
  const root = dirname(dirname(dirname(input.artifactPath)));
  const journal = new AttemptJournal(root, artifact.metadata.attemptId, artifact);
  const options: CloseExecutionOptions = { ...input, allowLocalFork: /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(input.rpcUrl) };
  try { await authorizeAndClose(options, journal, artifact.metadata.merchant as Address, artifact.session.sessionId as Hex, false); }
  catch (error) {
    const recovery = recoveryState(artifact); recovery.state = "unavailable";
    recovery.lastError = safeText(error instanceof Error ? error.message : "financial_recovery_failed", 300);
    await journal.flush(); throw error;
  }
  await journal.flush(); return recoveryState(artifact).state;
}

export async function createProductionSessionPort(input: { clientUrl: string; vault: Address; rpcUrl: string; forkRehearsal?: boolean }): Promise<SessionOpeningPort> {
  if (!input.forkRehearsal) assertOfficialLiveRpcEndpoint(input.rpcUrl);
  const client = createPublicClient({ chain: aevumTestnet, cacheTime: 0, transport: http(input.rpcUrl, { timeout: 10_000, retryCount: 0, fetchFn: fetchNoRpcRedirects }) });
  return { async openAndRegister(args) {
    if (input.forkRehearsal) {
      const forkIdentity = await assertAnvilForkEndpoint(input.rpcUrl);
      assertDisposableAnvilActors(forkIdentity, [args.owner, args.agent.address, args.merchant]);
    }
    const preflightBlock = await client.getBlockNumber();
    const [mandate, current, free, gasPrice] = await Promise.all([
      readOnchainMandate(client, { vaultAddress: input.vault } as MerchantConfig, args.mandateId, preflightBlock),
      client.getBlock({ blockTag: "latest" }),
      client.readContract({ address: input.vault, abi: parseAbi(["function free(address) view returns (uint256)"]), functionName: "free", args: [args.owner], blockNumber: preflightBlock }),
      client.getGasPrice(),
    ]);
    const serviceEnd = current.timestamp + 1800n;
    const claimWindow = 900;
    const claimDeadline = serviceEnd + BigInt(claimWindow);
    assertSessionOpeningPreflight({ mandate, owner: args.owner, agent: args.agent.address, merchant: args.merchant,
      reservation: args.limits.reservation, ownerFreeCollateral: free, now: current.timestamp, serviceEnd, claimDeadline });
    const base = { address: input.vault, abi: settleLayerVaultAbi, functionName: "openSession" as const,
      args: [args.owner, args.mandateId, args.limits.reservation, serviceEnd, claimWindow] as const,
      account: args.agent, type: "legacy" as const, gasPrice };
    const gasBalance = await client.getBalance({ address: args.agent.address, blockNumber: preflightBlock });
    const wallet = createWalletClient({ account: args.agent, chain: aevumTestnet, transport: http(input.rpcUrl, { timeout: 10_000, retryCount: 0, fetchFn: fetchNoRpcRedirects }) });
    const hash = await simulateEstimateAndBroadcastSessionOpening({ simulate: () => client.simulateContract(base),
      estimate: () => client.estimateContractGas(base), gasBalance, gasPrice,
      broadcast: (gas) => wallet.writeContract({ ...base, gas, gasPrice, type: "legacy" }) });
    await args.onBroadcast(hash);
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 45_000, pollingInterval: 200 });
    if (receipt.status !== "success") throw new Error("session_open_transaction_failed");
    const logs = parseEventLogs({ abi: settleLayerVaultAbi, logs: receipt.logs, eventName: "SessionOpened", strict: true });
    const sessionId = logs[0]?.args.sessionId; if (!sessionId) throw new Error("session_open_event_missing");
    const { session, blockNumber } = await readOnchainSession(client, { vaultAddress: input.vault } as MerchantConfig, sessionId);
    if (session.owner.toLowerCase() !== args.owner.toLowerCase() || session.agent.toLowerCase() !== args.agent.address.toLowerCase() ||
        session.merchant.toLowerCase() !== args.merchant.toLowerCase() || session.maxAmount !== args.limits.reservation) throw new Error("opened_session_binding_mismatch");
    await args.emit({ type: "session_opened", sessionId, reservation: session.maxAmount.toString(), transactionHash: hash, blockNumber: receipt.blockNumber.toString(), acceptedOffchain: false, settlementConfirmed: false });
    await args.onOpened({ sessionId, mandateId: session.mandateId, reservation: session.maxAmount, runBudget: args.limits.runBudget, serviceEnd: session.serviceEnd, claimDeadline: session.claimDeadline });
    const { response: regResponse, body } = await getJson(fetch, input.clientUrl.replace(/\/$/, "") + "/v1/sessions/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId }) });
    if (!regResponse.ok) throw new Error(`merchant_registration_failed_http_${regResponse.status}`);
    const registeredAtBlock = BigInt((body as { registeredAtBlock?: string }).registeredAtBlock ?? blockNumber.toString());
    await args.emit({ type: "session_registered", sessionId, registeredAtBlock: registeredAtBlock.toString(), acceptedOffchain: false, settlementConfirmed: false });
    return { sessionId, mandateId: session.mandateId, reservation: session.maxAmount, runBudget: args.limits.runBudget, serviceEnd: session.serviceEnd, claimDeadline: session.claimDeadline, registeredAtBlock };
  } };
}

export function accountFromAgentPrivateKey(key: string): LocalAccount {
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("agent_signing_key_invalid");
  return privateKeyToAccount(key as Hex);
}
