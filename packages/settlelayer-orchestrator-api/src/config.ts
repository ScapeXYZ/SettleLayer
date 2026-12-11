import { getAddress } from "viem";
import { isIP } from "node:net";
import { z } from "zod";

export const API_ENV_ALLOWLIST = ["NODE_ENV", "PATH", "SystemRoot", "TEMP", "TMP", "ORCH_API_HOST", "ORCH_API_PORT", "ORCH_DATABASE_PATH",
  "ORCH_WORKER_HOST", "ORCH_WORKER_PORT",
  "ORCH_CONTAINER_BINDING_AUTHORIZED",
  "ORCH_ALLOWED_ORIGINS", "ORCH_ALLOWED_WALLETS", "ORCH_MANAGED_AGENT_ADDRESS", "ORCH_MERCHANT_ADDRESS"] as const;

export interface ApiConfig {
  host: string; port: number; databasePath: string; allowedOrigins: Set<string>; allowedWallets: Set<string>;
  managedAgentAddress: `0x${string}`; merchantAddress: `0x${string}`; serviceAvailable: boolean; workerHealthUrl: string;
}
const address = z.string().regex(/^0x[\da-fA-F]{40}$/);

export function assertApiEnvironment(env: NodeJS.ProcessEnv): void {
  if (env.NODE_ENV === "production") {
    const allowed = new Set<string>(API_ENV_ALLOWLIST);
    const unknown = Object.keys(env).filter((key) => !allowed.has(key));
    if (unknown.length) throw new Error("api_environment_allowlist_violation");
  }
  const exposed = Object.keys(env).filter((key) => /(?:PRIVATE|SIGNING|OPENAI|API_KEY|SECRET|TOKEN)/i.test(key));
  if (exposed.length) throw new Error("api_process_credential_isolation_violation");
}

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  assertApiEnvironment(env);
  const origins = (env.ORCH_ALLOWED_ORIGINS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const wallets = (env.ORCH_ALLOWED_WALLETS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!origins.length || !wallets.length) throw new Error("api_allowlist_configuration_required");
  for (const origin of origins) if (new URL(origin).origin !== origin) throw new Error("api_origin_must_be_an_origin");
  const host = z.string().min(1).max(64).refine((value) => isIP(value) !== 0, "API host must be an IP address")
    .default("127.0.0.1").parse(env.ORCH_API_HOST ?? "127.0.0.1");
  if (host === "0.0.0.0" && env.ORCH_CONTAINER_BINDING_AUTHORIZED !== "1") {
    throw new Error("container_api_binding_requires_explicit_authorization");
  }
  const parsedAddresses = wallets.map((wallet) => getAddress(address.parse(wallet)).toLowerCase());
  const workerHost = z.string().min(1).max(253).regex(/^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*$/)
    .default("127.0.0.1").parse(env.ORCH_WORKER_HOST ?? "127.0.0.1");
  return {
    host,
    port: z.coerce.number().int().min(1024).max(65535).default(8788).parse(env.ORCH_API_PORT ?? "8788"),
    databasePath: z.string().min(1).default("./var/orchestrator.sqlite").parse(env.ORCH_DATABASE_PATH ?? "./var/orchestrator.sqlite"),
    allowedOrigins: new Set(origins), allowedWallets: new Set(parsedAddresses),
    managedAgentAddress: getAddress(address.parse(env.ORCH_MANAGED_AGENT_ADDRESS ?? "0x0000000000000000000000000000000000000000")),
    merchantAddress: getAddress(address.parse(env.ORCH_MERCHANT_ADDRESS ?? "0x0000000000000000000000000000000000000000")),
    workerHealthUrl: `http://${workerHost}:${z.coerce.number().int().min(1024).max(65535).default(8790).parse(env.ORCH_WORKER_PORT ?? "8790")}/healthz/ready`,
    // The authenticated API can persist queued work while worker execution remains gated separately.
    serviceAvailable: true,
  };
}
