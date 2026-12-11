"use client";

import { useEffect, useState, type FormEvent } from "react";
import { decodeEventLog, formatUnits, getAddress, isAddress, toEventSelector, toHex, type Address, type Hex } from "viem";
import { useWallet } from "@/components/WalletProvider";
import { publicClient, settleLayerVaultAbi, vaultAddress } from "@/components/WalletProvider";
import {
  CHAIN_ID, FIXED_RESERVATION_ATOMIC, FIXED_SPENDING_BUDGET_ATOMIC,
  ChallengeResponseSchema, CreateJobResponseSchema, GetJobResponseSchema,
  JobSchema, ListJobsResponseSchema, PublicConfigSchema, VerifyResponseSchema,
  ApiErrorSchema, type Job, type PublicConfig,
} from "@/lib/orchestration-contract";
import styles from "./ManagedRunWorkspace.module.css";

const terminal = new Set(["settled", "failed", "released", "needs_attention"]);
const CSRF_TOKEN = "settlelayer-v1";
const REQUIRED_COLLATERAL = BigInt(FIXED_RESERVATION_ATOMIC);
const REQUIRED_MANDATE_ATOMIC = BigInt(FIXED_RESERVATION_ATOMIC);
type OnchainMandate = { id: Hex; owner: Address; agent: Address; merchant: Address; limit: bigint; perSessionCap: bigint; used: bigint; expiresAt: bigint; revoked: boolean };

async function api(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(`/api/orchestration/${path}`, {
    ...init, credentials: "same-origin", cache: "no-store",
    headers: { ...(init?.body ? { "Content-Type": "application/json" } : {}), ...init?.headers },
  });
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const parsed = ApiErrorSchema.safeParse(data);
    if (parsed.success) throw new Error(`${parsed.data.error.message}${parsed.data.error.requestId ? ` (request ${parsed.data.error.requestId})` : ""}`);
    throw new Error(`Managed service returned HTTP ${response.status}.`);
  }
  return data;
}

async function readMandates(owner: Address, managedAgent: Address, merchant: Address): Promise<OnchainMandate[]> {
  const latest = await publicClient.getBlockNumber();
  const from = latest > 9_999n ? latest - 9_999n : 0n;
  const ownerTopic = `0x${owner.slice(2).toLowerCase().padStart(64, "0")}` as Hex;
  const event = toEventSelector("MandateCreated(bytes32,address,address,address,uint128,uint128,uint64)");
  const logs: { data: Hex; topics: Hex[] }[] = [];
  for (let start = from; start <= latest; start += 1000n) {
    const end = start + 999n > latest ? latest : start + 999n;
    const batch = await publicClient.request({ method: "eth_getLogs", params: [{ address: vaultAddress, fromBlock: toHex(start), toBlock: toHex(end), topics: [event, null, ownerTopic] }] }) as { data: Hex; topics: Hex[] }[];
    logs.push(...batch);
  }
  const ids = [...new Set(logs.flatMap((log) => {
    try { return [decodeEventLog({ abi: settleLayerVaultAbi, eventName: "MandateCreated", data: log.data, topics: log.topics as [Hex, ...Hex[]] }).args.mandateId]; }
    catch { return []; }
  }))];
  const mandates = await Promise.all(ids.map(async (id) => {
    try {
      const item = await publicClient.readContract({ address: vaultAddress, abi: settleLayerVaultAbi, functionName: "getMandate", args: [id] });
      if (item.owner.toLowerCase() !== owner.toLowerCase() || item.agent.toLowerCase() !== managedAgent.toLowerCase() || item.merchant.toLowerCase() !== merchant.toLowerCase()) return undefined;
      return { id, ...item } as OnchainMandate;
    } catch { return undefined; }
  }));
  return mandates.filter((item): item is OnchainMandate => !!item && !item.revoked && item.expiresAt > BigInt(Math.floor(Date.now() / 1000)) && item.limit - item.used >= REQUIRED_MANDATE_ATOMIC && item.perSessionCap >= REQUIRED_MANDATE_ATOMIC).reverse();
}

function token(atomic: string) { return `${formatUnits(BigInt(atomic), 6)} tUSD8`; }
function stateLabel(state: Job["state"]) {
  return ({ queued: "Queued", preflight: "Checking limits", opening: "Opening task session", running: "Task in progress", finalizing: "Reconciling payment", settled: "Settlement confirmed", failed: "Task failed", awaiting_release: "Waiting for reserved funds to release", released: "Unused funds released", needs_attention: "Needs attention" })[state];
}
function isComplete(job: Job) { return terminal.has(job.state); }

export function ManagedJobWorkspace() {
  const wallet = useWallet();
  const [config, setConfig] = useState<PublicConfig>();
  const [configError, setConfigError] = useState("");
  const [task, setTask] = useState("");
  const [targetAddress, setTargetAddress] = useState("");
  const [mandates, setMandates] = useState<OnchainMandate[]>([]);
  const [mandateId, setMandateId] = useState("");
  const [availableAtomic, setAvailableAtomic] = useState<bigint>();
  const [walletReadMessage, setWalletReadMessage] = useState("");
  const [job, setJob] = useState<Job>();
  const [recent, setRecent] = useState<Job[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const selectedMandate = mandates.find((item) => item.id === mandateId);

  useEffect(() => {
    let alive = true;
    void api("config").then((data) => {
      const parsed = PublicConfigSchema.safeParse(data);
      if (!parsed.success) throw new Error("The service configuration does not match the shared contract.");
      if (alive) { setConfig(parsed.data); setConfigError(""); }
    }).catch((error: unknown) => { if (alive) setConfigError(error instanceof Error ? error.message : "Managed service is unavailable."); });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    let alive = true;
    setMandates([]); setMandateId(""); setAvailableAtomic(undefined);
    if (!wallet.address || wallet.chainId !== CHAIN_ID || !config) return () => { alive = false; };
    setWalletReadMessage("Reading available collateral and matching onchain permissions…");
    void Promise.all([
      publicClient.readContract({ address: vaultAddress, abi: settleLayerVaultAbi, functionName: "free", args: [wallet.address] }),
      readMandates(wallet.address, getAddress(config.managedAgentAddress), getAddress(config.merchantAddress)),
    ]).then(([available, found]) => {
      if (!alive) return;
      setAvailableAtomic(available); setMandates(found); setMandateId(found[0]?.id ?? "");
      setWalletReadMessage("Available collateral and permission were read from Aevum Testnet.");
    }).catch((error: unknown) => {
      if (alive) setWalletReadMessage(error instanceof Error ? `Wallet reads unavailable: ${error.message}` : "Wallet reads unavailable.");
    });
    return () => { alive = false; };
  }, [wallet.address, wallet.chainId, wallet.refresh, config]);

  async function authenticate(): Promise<{ owner: string; csrf: string }> {
    if (!wallet.address || wallet.chainId !== CHAIN_ID) throw new Error("Connect a wallet on Aevum Testnet first.");
    const owner = wallet.address;
    const rawChallenge = await api("auth/challenge", { method: "POST", headers: { "X-CSRF-Token": CSRF_TOKEN }, body: JSON.stringify({ address: owner }) });
    const challengeParsed = ChallengeResponseSchema.safeParse(rawChallenge);
    if (!challengeParsed.success) throw new Error("The authentication challenge did not match the shared contract.");
    const challenge = challengeParsed.data;
    if (challenge.chainId !== CHAIN_ID || challenge.origin !== window.location.origin || Date.parse(challenge.expiresAt) <= Date.now()) throw new Error("The authentication challenge has the wrong network, origin, or expiry.");
    const signature = await wallet.signMessage(challenge.message);
    if (!signature) throw new Error("The selected wallet did not return a signature.");
    const account = await wallet.readConnectedAccount();
    if (!account || account.toLowerCase() !== owner.toLowerCase()) throw new Error("The selected wallet account changed during authentication.");
    const rawVerify = await api("auth/verify", { method: "POST", headers: { "X-CSRF-Token": CSRF_TOKEN }, body: JSON.stringify({ challengeId: challenge.challengeId, address: owner, signature }) });
    const verified = VerifyResponseSchema.safeParse(rawVerify);
    if (!verified.success || verified.data.address.toLowerCase() !== owner.toLowerCase()) throw new Error("The service did not verify the connected wallet.");
    return { owner, csrf: CSRF_TOKEN };
  }

  async function loadJobs() {
    setBusy(true); setMessage("Confirm your wallet to load recent tasks…");
    try {
      await authenticate();
      const data = await api("jobs?limit=20");
      const parsed = ListJobsResponseSchema.safeParse(data);
      if (!parsed.success) throw new Error("Recent tasks did not match the shared contract.");
      setRecent(parsed.data.jobs); setMessage(parsed.data.jobs.length ? "Recent tasks are current for this wallet." : "No tasks have been recorded for this wallet.");
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not load recent tasks."); }
    finally { setBusy(false); }
  }

  async function readJob(id: string) {
    const data = await api(`jobs/${encodeURIComponent(id)}`);
    const parsed = GetJobResponseSchema.safeParse(data);
    if (!parsed.success || parsed.data.job.id !== id) throw new Error("The service returned an invalid task record.");
    return parsed.data.job;
  }

  async function createTask(event: FormEvent) {
    event.preventDefault();
    if (!config?.readiness.ready || !config.serviceAvailable) { setMessage("Managed execution is not ready. No task was sent."); return; }
    if (!wallet.address || wallet.chainId !== CHAIN_ID) { setMessage("Connect a wallet on Aevum Testnet first."); return; }
    if (!task.trim()) { setMessage("Describe the task for your agent."); return; }
    if (!isAddress(targetAddress) || !selectedMandate) { setMessage("Enter a valid target address and choose an active permission for the configured agent and merchant."); return; }
    if (availableAtomic === undefined || availableAtomic < REQUIRED_COLLATERAL) { setMessage(`At least ${token(FIXED_RESERVATION_ATOMIC)} available collateral is required. Check Funds before running.`); return; }
    setBusy(true); setJob(undefined); setMessage("Authenticate this wallet and submit the task…");
    try {
      const { csrf } = await authenticate();
      const idempotencyKey = crypto.randomUUID();
      const body = { task: task.trim(), targetAddress, mandateId, idempotencyKey };
      const data = await api("jobs", { method: "POST", headers: { "Idempotency-Key": idempotencyKey, "X-CSRF-Token": csrf }, body: JSON.stringify(body) });
      const created = CreateJobResponseSchema.safeParse(data);
      if (!created.success || created.data.job.state !== "queued") throw new Error("The service returned an invalid task acceptance response.");
      setJob(created.data.job); setMessage(created.data.replayed ? "This exact request was already accepted; following its existing task." : "Task accepted. Following actual task and financial states…");
      let current = created.data.job;
      let delayMs = 2_000;
      for (let poll = 0; poll < 900 && !isComplete(current); poll += 1) {
        await new Promise((resolve) => window.setTimeout(resolve, delayMs));
        current = await readJob(created.data.job.id);
        setJob(current);
        delayMs = Math.min(10_000, Math.round(delayMs * 1.5));
      }
      if (!isComplete(current)) setMessage("This task is still running. Load recent tasks to check its status later.");
      else setMessage(current.state === "settled" ? "Task completed with reconciled financial results." : `Task ended: ${stateLabel(current.state)}.`);
      setRecent((items) => [current, ...items.filter((item) => item.id !== current.id)].slice(0, 20));
    } catch (error) { setMessage(error instanceof Error ? error.message : "The task could not be submitted."); }
    finally { setBusy(false); }
  }

  const liveReady = !!config?.serviceAvailable && config.readiness.ready;
  return <section className={`${styles.panel} panel managed-run`} aria-labelledby="managed-job-title">
    <div className={styles.heading}>
      <div><p className={styles.eyebrow}>{configError ? "Live execution unavailable" : liveReady ? "Managed execution ready" : "Live execution unavailable"}</p><h2 id="managed-job-title">What should your agent do?</h2></div>
      {wallet.address && <button type="button" disabled={busy} onClick={() => void loadJobs()}>{busy ? "Working…" : "Recent tasks"}</button>}
    </div>
    {configError ? <div className={styles.availability}><p>{configError}</p><a href="/execution">Explore recorded execution <span aria-hidden="true">→</span></a></div> : !liveReady ? <div className={styles.availability}><div><p>{config?.readiness.reasons.length ? config.readiness.reasons.join(" · ") : "The approved managed service is not ready."}</p><p>Fixed reservation {token(FIXED_RESERVATION_ATOMIC)} · maximum agent spending {token(FIXED_SPENDING_BUDGET_ATOMIC)}</p></div><a href="/execution">Explore recorded execution <span aria-hidden="true">→</span></a></div> : <>
      {config && <p className={styles.note}>Fixed reservation {token(config.reservationAtomic)} · maximum spending {token(config.spendingBudgetAtomic)}. Limits are set by the service, not this form.</p>}
      {wallet.address && wallet.chainId === CHAIN_ID && <p className={styles.note}>Available collateral {availableAtomic === undefined ? "Unavailable" : token(availableAtomic.toString())}. Reserved funds are excluded.</p>}
      {walletReadMessage && <p className={styles.note} role="status">{walletReadMessage}</p>}
      {wallet.address && availableAtomic !== undefined && availableAtomic < REQUIRED_COLLATERAL && <p className={styles.note}>Add funds in <a href="/app/vault">Funds</a> to meet the fixed reservation.</p>}
      {wallet.address && !mandates.length && <p className={styles.note}>Create a permission for the configured agent and merchant in <a href="/app/permissions">Permissions</a>.</p>}
      <form className={styles.form} onSubmit={(event) => void createTask(event)}>
        <label htmlFor="managed-target">Target address</label>
        <input id="managed-target" autoComplete="off" spellCheck={false} value={targetAddress} onChange={(event) => setTargetAddress(event.target.value)} placeholder="0x…" />
        <label htmlFor="managed-permission">Spending permission</label>
        <select id="managed-permission" value={mandateId} onChange={(event) => setMandateId(event.target.value)} disabled={!mandates.length}>
          {mandates.map((item) => <option key={item.id} value={item.id}>{formatUnits(item.limit - item.used, 6)} tUSD8 remaining · {item.id.slice(0, 10)}…</option>)}
          {!mandates.length && <option value="">No matching active permission found</option>}
        </select>
        <label htmlFor="managed-task">Task</label>
        <textarea id="managed-task" maxLength={4000} value={task} onChange={(event) => setTask(event.target.value)} placeholder="Analyze this wallet's transaction activity and identify relevant risks." />
        <button className="action" disabled={busy || !config?.readiness.ready || !wallet.address || wallet.chainId !== CHAIN_ID || !task.trim() || !isAddress(targetAddress) || !selectedMandate || availableAtomic === undefined || availableAtomic < REQUIRED_COLLATERAL}>{busy ? "Following task…" : "Run task"}</button>
      </form>
      {liveReady && config && <details className={styles.identity}><summary>Verified managed agent and merchant</summary><p>Agent {config.managedAgentAddress}</p><p>Merchant {config.merchantAddress}</p></details>}
    </>}
    {message && <p className={styles.note} role="status" aria-live="polite">{message}</p>}
    {recent.length > 0 && <details className={styles.progress}><summary>Recent tasks ({recent.length})</summary>{recent.map((item) => <button key={item.id} type="button" onClick={() => { setJob(item); setMessage(stateLabel(item.state)); }}>{stateLabel(item.state)} · {new Date(item.updatedAt).toLocaleString()}</button>)}</details>}
    {job && <JobOutcome job={job} />}
  </section>;
}

function JobOutcome({ job }: { job: Job }) {
  const financial = job.financial;
  const report = job.report;
  return <div className={styles.progress} aria-live="polite">
    <h3>{stateLabel(job.state)}</h3>
    <p>Report validation: {report ? report.valid ? "Validated" : "Not validated" : "Pending"} · Financial reconciliation: {financial.reconciled ? financial.status : "Pending"}</p>
    <div className={styles.financials}>
      <div><span>Reserved</span><strong>{token(financial.reservationAtomic)}</strong></div>
      <div><span>Accepted spend</span><strong>{token(financial.acceptedSpendAtomic)}</strong></div>
      <div><span>Paid</span><strong>{token(financial.confirmedPaymentAtomic)}</strong></div>
      <div><span>Returned</span><strong>{token(financial.releasedCollateralAtomic)}</strong></div>
    </div>
    <p>Currently reserved: {token(financial.reservedFundsAtomic)} · Spending limit {token(financial.spendingBudgetAtomic)}</p>
    {report && <section className={styles.report}>
      <h3>{report.valid ? "Validated report" : "Report needs review"}</h3><p>{report.summary}</p>
      {report.validationErrors.length > 0 && <ul>{report.validationErrors.map((item, index) => <li key={index}>{item}</li>)}</ul>}
      {report.findings.length > 0 && <><h4>Findings</h4><ul>{report.findings.map((finding) => <li key={finding.id}><strong>{finding.title} · {finding.status}</strong><p>{finding.summary}</p>{finding.evidenceRefs.length > 0 && <details><summary>Evidence references</summary><ul>{finding.evidenceRefs.map((ref) => <li key={ref}><code>{ref}</code></li>)}</ul></details>}</li>)}</ul></>}
      <details><summary>Task progress and settlement evidence</summary>
        <ul>{job.events.map((event, index) => <li key={`${event.at}-${index}`}>{event.state} · {new Date(event.at).toLocaleString()} · {event.message}</li>)}</ul>
        <p>Session ID: {financial.sessionId ?? "Not recorded"}</p>
        <p>Opening transaction: {financial.openTransactionHash ?? "Not recorded"}</p>
        <p>Settlement transaction: {financial.settlementTransactionHash ?? "Not recorded"}</p>
        {financial.receiptRefs.map((reference) => <p key={reference}>{reference}</p>)}
      </details>
    </section>}
    {!report && <p className={styles.note}>No validated report is available yet.</p>}
  </div>;
}
