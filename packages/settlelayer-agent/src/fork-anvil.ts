import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { basename } from "node:path";
import { assertAnvilForkEndpoint, EXPECTED_AEVUM_FORK_BLOCK, EXPECTED_AEVUM_FORK_URL } from "@settlelayer/merchant/src/chain.js";
import type { AnvilForkIdentity } from "@settlelayer/merchant/src/execution-safety.js";

export const ANVIL_UPSTREAM_TIMEOUT_MS = 45_000;
export const ANVIL_UPSTREAM_RETRIES = 5;
const STARTUP_TIMEOUT_MS = ANVIL_UPSTREAM_TIMEOUT_MS * (ANVIL_UPSTREAM_RETRIES + 1) + 5_000;
const LOCAL_PROBE_TIMEOUT_MS = 5_000;
const DIAGNOSTIC_LIMIT = 2_000;

export type AnvilExitInfo = { code: number | null; signal: NodeJS.Signals | null; diagnostic: string };
export type DisposableAnvilFork = { child: ChildProcess; executable: string; identity: AnvilForkIdentity; diagnostic: () => string };

type ExecutableLookup = (command: string, args: string[]) => string;

export function resolveAnvilExecutable(platform = process.platform,
  lookup: ExecutableLookup = (command, args) => execFileSync(command, args, { encoding: "utf8", windowsHide: true })): string {
  const command = platform === "win32" ? "where.exe" : "which";
  const name = platform === "win32" ? "anvil.exe" : "anvil";
  const output = lookup(command, [name]);
  const executable = output.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (!executable) throw new Error("disposable_anvil_executable_not_found");
  return executable;
}

export function buildAnvilArgs(input: { port: string; mnemonic: string }): string[] {
  return ["--host", "127.0.0.1", "--port", input.port, "--chain-id", "44005", "--mnemonic", input.mnemonic,
    "--accounts", "10", "--fork-url", EXPECTED_AEVUM_FORK_URL, "--fork-block-number", EXPECTED_AEVUM_FORK_BLOCK.toString(),
    "--hardfork", "shanghai", "--timeout", String(ANVIL_UPSTREAM_TIMEOUT_MS), "--retries", String(ANVIL_UPSTREAM_RETRIES)];
}

export function sanitizeAnvilDiagnostic(value: string, mnemonic = ""): string {
  return value.replaceAll(mnemonic, "[redacted-mnemonic]")
    .replace(/\b(mnemonic|seed phrase)\s*[:=].*$/gim, "$1=[redacted]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted-url]")
    .replace(/0x[\da-f]{40,64}\b/gi, "[redacted-hex]")
    .replace(/\b[\da-f]{64}\b/gi, "[redacted-hex]")
    .replace(/\b(authorization)\s*[:=][^\r\n]*/gi, "$1=[redacted]")
    .replace(/\b((?:[a-z0-9_]+_)?(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|token|authorization|private[_ -]?key|password|secret|credentials?))\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1=[redacted]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .slice(-DIAGNOSTIC_LIMIT).trim();
}

export async function startDisposableAnvilFork(input: { rpcUrl: string; mnemonic: string }): Promise<DisposableAnvilFork> {
  const endpoint = new URL(input.rpcUrl);
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || !endpoint.port || endpoint.username || endpoint.password || endpoint.pathname !== "/" || endpoint.search || endpoint.hash) {
    throw new Error("fork_rpc_must_be_exact_127_0_0_1_http_endpoint");
  }
  try {
    await fetch(endpoint, { signal: AbortSignal.timeout(500) });
    throw new Error("rehearsal_rpc_already_running_refusing_unowned_endpoint");
  } catch (error) {
    if (error instanceof Error && error.message === "rehearsal_rpc_already_running_refusing_unowned_endpoint") throw error;
  }

  const executable = resolveAnvilExecutable();
  const child = spawn(executable, buildAnvilArgs({ port: endpoint.port, mnemonic: input.mnemonic }),
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  const collect = (chunk: Buffer) => { output = `${output}${chunk.toString("utf8")}`.slice(-DIAGNOSTIC_LIMIT * 2); };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  const diagnostic = () => sanitizeAnvilDiagnostic(output, input.mnemonic);
  const terminal = new Promise<{ kind: "error"; error: Error } | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("error", (error) => resolve({ kind: "error", error }));
    child.once("exit", (code, signal) => resolve({ kind: "exit", code, signal }));
  });
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  let lastProbeError = "not_ready";
  while (Date.now() < deadline) {
    const probe = assertAnvilForkEndpoint(input.rpcUrl, (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(LOCAL_PROBE_TIMEOUT_MS) }))
      .then((identity) => ({ kind: "ready" as const, identity }), (error: unknown) => ({ kind: "probe_error" as const, error }));
    const result = await Promise.race([probe, terminal.then((status) => ({ kind: "terminal" as const, status }))]);
    if (result.kind === "ready") {
      process.stdout.write(`ANVIL_READY ${JSON.stringify({ executable: basename(executable), chainId: result.identity.chainId,
        forkBlockNumber: result.identity.forkBlockNumber.toString(), startupDiagnostic: diagnostic() })}\n`);
      return { child, executable, identity: result.identity, diagnostic };
    }
    if (result.kind === "terminal") {
      const status = result.status;
      const details = status.kind === "error" ? `spawnError=${sanitizeAnvilDiagnostic(status.error.message, input.mnemonic)}` : `exitCode=${status.code} signal=${status.signal}`;
      throw new Error(`disposable_anvil_fork_start_failed ${details} lastProbe=${lastProbeError} diagnostic=${diagnostic() || "<none>"}`);
    }
    lastProbeError = result.error instanceof Error ? sanitizeAnvilDiagnostic(result.error.message, input.mnemonic) : "unknown_probe_error";
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
  }

  const exit = await stopDisposableAnvilFork({ child, diagnostic });
  throw new Error(`disposable_anvil_fork_startup_timeout exitCode=${exit.code} signal=${exit.signal} lastProbe=${lastProbeError} diagnostic=${exit.diagnostic || "<none>"}`);
}

export async function stopDisposableAnvilFork(fork: Pick<DisposableAnvilFork, "child" | "diagnostic">): Promise<AnvilExitInfo> {
  const child = fork.child;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    const finish = (code: number | null, signal: NodeJS.Signals | null) => resolve({ code, signal });
    child.once("exit", finish);
    if (child.exitCode !== null || child.signalCode !== null) finish(child.exitCode, child.signalCode);
  });
  const waitForExit = async (timeoutMs: number) => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); });
    const result = await Promise.race([exited, timeout]);
    if (timer) clearTimeout(timer);
    return result;
  };
  let exit = child.exitCode !== null || child.signalCode !== null ? { code: child.exitCode, signal: child.signalCode } : undefined;
  if (!exit) {
    child.kill();
    exit = await waitForExit(5_000);
  }
  if (!exit) {
    child.kill("SIGKILL");
    exit = await waitForExit(5_000);
  }
  if (!exit) throw new Error(`disposable_anvil_fork_shutdown_timeout diagnostic=${fork.diagnostic() || "<none>"}`);
  return { ...exit, diagnostic: fork.diagnostic() };
}
