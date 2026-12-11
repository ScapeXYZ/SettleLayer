import { randomBytes, randomUUID } from "node:crypto";
import { getAddress, recoverMessageAddress } from "viem";
import {
  ChallengeRequestSchema,
  ChallengeResponseSchema,
  VerifyRequestSchema,
  VerifyResponseSchema,
  LogoutResponseSchema,
} from "@settlelayer/orchestration-contract";
import type { ApiConfig } from "./config.js";
import { OrchestratorDatabase } from "./database.js";

export const SESSION_COOKIE = "__Host-settlelayer-session";
export const CSRF_HEADER = "X-CSRF-Token";
export const CSRF_VALUE = "settlelayer-v1";
const CHALLENGE_TTL_MS = 5 * 60_000;
const SESSION_TTL_MS = 60 * 60_000;

export class AuthService {
  constructor(
    private readonly db: OrchestratorDatabase,
    private readonly config: ApiConfig,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  rateIp(ip: string): boolean {
    return this.db.incrementRate(`ip:${ip}`, this.clock(), 60_000) <= 20;
  }

  rateWallet(address: string): boolean {
    return this.db.incrementRate(`wallet:${address.toLowerCase()}`, this.clock(), 60_000) <= 10;
  }

  challenge(input: unknown, origin: string) {
    const parsed = ChallengeRequestSchema.safeParse(input);
    if (!parsed.success) return { status: 400, body: error("INVALID_REQUEST", "Invalid challenge request") };
    const address = getAddress(parsed.data.address);
    if (!this.config.allowedWallets.has(address.toLowerCase())) return { status: 403, body: error("FORBIDDEN", "Wallet is not approved") };
    if (!this.rateWallet(address)) return { status: 429, body: error("RATE_LIMITED", "Rate limit exceeded") };

    const now = this.clock();
    const nonce = randomBytes(16).toString("hex");
    const id = randomBytes(24).toString("hex");
    const expiresAt = now + CHALLENGE_TTL_MS;
    const message = [
      "SettleLayer orchestration sign-in",
      `Address: ${address}`,
      "Chain ID: 44005",
      `Origin: ${origin}`,
      `Nonce: ${nonce}`,
      `Issued At: ${new Date(now).toISOString()}`,
      `Expiration Time: ${new Date(expiresAt).toISOString()}`,
    ].join("\n");
    this.db.createChallenge({ id, nonce, address, origin, chainId: 44005, message, expiresAt }, now);
    return {
      status: 200,
      body: ChallengeResponseSchema.parse({ challengeId: id, nonce, message, chainId: 44005, origin, expiresAt: new Date(expiresAt).toISOString() }),
    };
  }

  async verify(input: unknown, origin: string) {
    const parsed = VerifyRequestSchema.safeParse(input);
    if (!parsed.success) return { status: 400, body: error("INVALID_REQUEST", "Invalid verification request") };
    const address = getAddress(parsed.data.address);
    const challenge = this.db.getChallenge(parsed.data.challengeId);
    if (!challenge || challenge.expiresAt <= this.clock() || challenge.origin !== origin ||
        challenge.address.toLowerCase() !== address.toLowerCase() || challenge.chainId !== 44005) {
      return { status: 401, body: error("UNAUTHENTICATED", "Challenge is invalid or expired") };
    }
    if (!this.config.allowedWallets.has(address.toLowerCase())) return { status: 403, body: error("FORBIDDEN", "Wallet is not approved") };
    if (!this.rateWallet(address)) return { status: 429, body: error("RATE_LIMITED", "Rate limit exceeded") };

    let signer: string;
    try {
      signer = (await recoverMessageAddress({ message: challenge.message, signature: parsed.data.signature as `0x${string}` })).toLowerCase();
    } catch {
      return { status: 401, body: error("UNAUTHENTICATED", "Signature is invalid") };
    }
    if (signer !== address.toLowerCase()) return { status: 401, body: error("UNAUTHENTICATED", "Signature is invalid") };
    const now = this.clock();
    if (!this.db.consumeChallenge(challenge.id, now)) return { status: 401, body: error("UNAUTHENTICATED", "Challenge is invalid or expired") };

    const token = randomBytes(32).toString("base64url");
    const expiresAt = now + SESSION_TTL_MS;
    this.db.createSession(token, address, now, expiresAt);
    return {
      status: 200,
      body: VerifyResponseSchema.parse({ address, expiresAt: new Date(expiresAt).toISOString() }),
      cookie: { value: token, maxAge: Math.floor(SESSION_TTL_MS / 1000) },
    };
  }

  session(token: string | undefined) {
    if (!token || token.length > 128) return undefined;
    const row = this.db.getSession(token, this.clock());
    return row && { address: getAddress(row.address), expiresAt: new Date(row.expiresAt).toISOString() };
  }

  logout(token: string | undefined) {
    if (token && token.length <= 128) this.db.revokeSession(token, this.clock());
    return { status: 200, body: LogoutResponseSchema.parse({ ok: true as const }) };
  }
}

function error(code: "INVALID_REQUEST" | "UNAUTHENTICATED" | "FORBIDDEN" | "RATE_LIMITED", message: string) {
  return { error: { code, message, requestId: randomUUID() } };
}
