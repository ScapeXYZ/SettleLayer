import { z } from "zod";

export const CHAIN_ID = 44005;
export const FIXED_RESERVATION_ATOMIC = "20000";
export const FIXED_SPENDING_BUDGET_ATOMIC = "15000";
export const JOB_STATES = [
  "queued", "preflight", "opening", "running", "finalizing", "settled",
  "failed", "awaiting_release", "released", "needs_attention",
] as const;
export const JobStateSchema = z.enum(JOB_STATES);
export type JobState = z.infer<typeof JobStateSchema>;

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const atomic = z.string().regex(/^(0|[1-9][0-9]*)$/);
const isoDate = z.string().datetime({ offset: true });

export const ApiErrorCodeSchema = z.enum([
  "UNAUTHENTICATED", "FORBIDDEN", "NOT_FOUND", "INVALID_REQUEST", "CSRF_REQUIRED",
  "RATE_LIMITED", "IDEMPOTENCY_CONFLICT", "ACTIVE_JOB_EXISTS", "DAILY_LIMIT",
  "SERVICE_UNAVAILABLE", "KILL_SWITCH_ENABLED", "INTERNAL_ERROR",
]);
export const ApiErrorSchema = z.object({
  error: z.object({ code: ApiErrorCodeSchema, message: z.string().max(500), requestId: z.string().optional() }).strict(),
}).strict();
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const ChallengeRequestSchema = z.object({ address }).strict();
export const ChallengeResponseSchema = z.object({
  challengeId: z.string().min(16).max(128), nonce: z.string().min(32).max(128),
  message: z.string().max(1024), chainId: z.literal(CHAIN_ID), origin: z.string().url(), expiresAt: isoDate,
}).strict();
export const VerifyRequestSchema = z.object({
  challengeId: z.string().min(16).max(128), address, signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
}).strict();
export const VerifyResponseSchema = z.object({ address, expiresAt: isoDate }).strict();
export const LogoutResponseSchema = z.object({ ok: z.literal(true) }).strict();

export const ReadinessSchema = z.object({
  ready: z.boolean(), serviceAvailable: z.boolean(), reasons: z.array(z.string().max(160)),
  checkedAt: isoDate,
}).strict();
export const PublicConfigSchema = z.object({
  chainId: z.literal(CHAIN_ID), network: z.string(), rpcUrl: z.string().url(),
  vaultAddress: address, tokenAddress: address, tokenSymbol: z.string(), tokenDecimals: z.literal(6),
  managedAgentAddress: address, merchantAddress: address,
  reservationAtomic: z.literal(FIXED_RESERVATION_ATOMIC), spendingBudgetAtomic: z.literal(FIXED_SPENDING_BUDGET_ATOMIC),
  serviceAvailable: z.boolean(), readiness: ReadinessSchema,
}).strict();

// Report fields contain validated findings only. Raw prompts, model traces and credentials are never part of this contract.
export const ValidatedFindingSchema = z.object({
  id: z.string().min(1).max(80), title: z.string().min(1).max(240), status: z.enum(["pass", "fail", "warning"]),
  summary: z.string().max(2000), evidenceRefs: z.array(z.string().max(500)).max(30),
}).strict();
export const ValidatedReportSchema = z.object({
  valid: z.boolean(), summary: z.string().max(5000), findings: z.array(ValidatedFindingSchema).max(100),
  validatedAt: isoDate, validationErrors: z.array(z.string().max(500)).max(50),
}).strict();
export const FinancialResultSchema = z.object({
  reservationAtomic: z.literal(FIXED_RESERVATION_ATOMIC), spendingBudgetAtomic: z.literal(FIXED_SPENDING_BUDGET_ATOMIC),
  acceptedSpendAtomic: atomic, confirmedPaymentAtomic: atomic, reservedFundsAtomic: atomic,
  releasedCollateralAtomic: atomic, sessionId: hash.nullable(), openTransactionHash: hash.nullable(),
  settlementTransactionHash: hash.nullable(), receiptRefs: z.array(z.string().max(500)).max(50),
  reconciled: z.boolean(), status: z.enum(["pending", "settled", "awaiting_release", "released", "mismatch"]),
}).strict();
export const JobEventSchema = z.object({ state: JobStateSchema, at: isoDate, message: z.string().max(500) }).strict();
export const JobSchema = z.object({
  id: z.string().uuid(), state: JobStateSchema, createdAt: isoDate, updatedAt: isoDate,
  report: ValidatedReportSchema.nullable(), financial: FinancialResultSchema,
  events: z.array(JobEventSchema).max(500),
}).strict();
export const CreateJobRequestSchema = z.object({
  task: z.string().trim().min(1).max(4000),
  targetAddress: address,
  mandateId: hash,
  idempotencyKey: z.string().min(16).max(128),
}).strict();
export const CreateJobResponseSchema = z.object({ job: JobSchema, replayed: z.boolean() }).strict();
export const GetJobResponseSchema = z.object({ job: JobSchema }).strict();
export const ListJobsQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20), cursor: z.string().optional() }).strict();
export const ListJobsResponseSchema = z.object({ jobs: z.array(JobSchema).max(100), nextCursor: z.string().nullable() }).strict();

// A transition is permitted only when present here; terminal states have no outgoing transitions.
export const VALID_JOB_TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  queued: ["preflight", "failed", "needs_attention"],
  preflight: ["opening", "failed", "needs_attention"],
  opening: ["running", "awaiting_release", "failed", "needs_attention"],
  running: ["finalizing", "awaiting_release", "failed", "needs_attention"],
  finalizing: ["settled", "released", "awaiting_release", "failed", "needs_attention"],
  settled: [], failed: [], awaiting_release: ["released", "needs_attention"], released: [], needs_attention: [],
};
export function canTransitionJob(from: JobState, to: JobState): boolean {
  return VALID_JOB_TRANSITIONS[from].includes(to);
}

export type ChallengeRequest = z.infer<typeof ChallengeRequestSchema>;
export type ChallengeResponse = z.infer<typeof ChallengeResponseSchema>;
export type VerifyRequest = z.infer<typeof VerifyRequestSchema>;
export type PublicConfig = z.infer<typeof PublicConfigSchema>;
export type ValidatedReport = z.infer<typeof ValidatedReportSchema>;
export type FinancialResult = z.infer<typeof FinancialResultSchema>;
export type Job = z.infer<typeof JobSchema>;
export type CreateJobRequest = z.infer<typeof CreateJobRequestSchema>;
