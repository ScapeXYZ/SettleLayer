"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { formatUnits, isAddress, keccak256, parseUnits, stringToHex, type Hex } from "viem";
import { useWallet } from "@/components/WalletProvider";
import styles from "./ManagedRunWorkspace.module.css";

type Mandate = { mandateId: Hex; agent: string; merchant: string; limitAtomic: string; usedAtomic: string; perTaskCapAtomic: string; expiresAt: string; revoked: boolean };
type Run = { runId: string; status: "queued" | "running" | "reconciling" | "pending_settlement" | "settled" | "failed" | "cancelled"; statusMessage?: string; reportAvailable?: boolean };
type Report = {
  schemaVersion: string;
  validated: boolean;
  summary: string;
  financials: { reservedAtomic: string; acceptedSpendAtomic: string; paidAtomic: string; returnedAtomic: string; decimals: number; symbol: string };
  settlementStatus: "pending" | "confirmed" | "failed" | "not_started";
  serviceResults: { name: string; status: string; summary: string }[];
  findings: { title: string; severity: string; summary: string; evidence: string[] }[];
  technical?: { sessionId?: string; transactionHashes?: string[]; artifactHash?: string };
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/orchestration/${path}`, { ...init, credentials: "same-origin", cache: "no-store", headers: { ...(init?.body ? { "Content-Type": "application/json" } : {}), ...init?.headers } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data.message === "string" ? data.message : `Managed service returned HTTP ${response.status}.`);
  return data as T;
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null; }
function isAtomic(value: unknown): value is string { return typeof value === "string" && /^\d+$/.test(value); }
function parseRun(value: unknown): Run {
  if (!isRecord(value) || typeof value.runId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(value.runId) || !["queued", "running", "reconciling", "pending_settlement", "settled", "failed", "cancelled"].includes(String(value.status))) throw new Error("The managed service returned an invalid task status.");
  return { runId: value.runId, status: value.status as Run["status"], statusMessage: typeof value.statusMessage === "string" ? value.statusMessage : undefined, reportAvailable: value.reportAvailable === true };
}
function parseReport(value: unknown): Report {
  if (!isRecord(value) || typeof value.schemaVersion !== "string" || typeof value.validated !== "boolean" || typeof value.summary !== "string" || !isRecord(value.financials) || !Array.isArray(value.serviceResults) || !Array.isArray(value.findings)) throw new Error("The run report does not match the supported report schema.");
  const f = value.financials;
  if (![f.reservedAtomic, f.acceptedSpendAtomic, f.paidAtomic, f.returnedAtomic].every(isAtomic) || f.decimals !== 6 || f.symbol !== "tUSD8") throw new Error("The report financial values are missing or use an unsupported token unit.");
  if (!["pending", "confirmed", "failed", "not_started"].includes(String(value.settlementStatus))) throw new Error("The report settlement state is invalid.");
  const services = value.serviceResults.map((row) => {
    if (!isRecord(row) || typeof row.name !== "string" || typeof row.status !== "string" || typeof row.summary !== "string") throw new Error("A service result is malformed.");
    return { name: row.name, status: row.status, summary: row.summary };
  });
  const findings = value.findings.map((row) => {
    if (!isRecord(row) || typeof row.title !== "string" || typeof row.severity !== "string" || typeof row.summary !== "string" || !Array.isArray(row.evidence) || !row.evidence.every((item) => typeof item === "string")) throw new Error("A validated finding is malformed.");
    return { title: row.title, severity: row.severity, summary: row.summary, evidence: row.evidence as string[] };
  });
  return { schemaVersion: value.schemaVersion, validated: value.validated, summary: value.summary, financials: f as Report["financials"], settlementStatus: value.settlementStatus as Report["settlementStatus"], serviceResults: services, findings, technical: isRecord(value.technical) ? value.technical as Report["technical"] : undefined };
}

export function ManagedRunWorkspace({ availableAtomic }: { availableAtomic?: bigint }) {
  const wallet = useWallet();
  const [serviceState, setServiceState] = useState<"checking" | "unconfigured" | "not-ready" | "ready">("checking");
  const configured = serviceState === "ready";
  const [mandates, setMandates] = useState<Mandate[]>([]);
  const [mandateId, setMandateId] = useState("");
  const [budget, setBudget] = useState("");
  const [task, setTask] = useState("");
  const [targetAddress, setTargetAddress] = useState("");
  const [run, setRun] = useState<Run>();
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const polling = useRef(false);
  const selected = mandates.find((item) => item.mandateId === mandateId);

  useEffect(() => { void api<{ configured: boolean; ready: boolean }>("status").then((result) => setServiceState(!result.configured ? "unconfigured" : result.ready ? "ready" : "not-ready")).catch(() => setServiceState("not-ready")); }, []);

  async function authenticate(purpose: "view_permissions" | "run_task", action: { mandateId?: string; budgetAtomic?: string; taskDigest?: Hex }) {
    if (!wallet.address || wallet.chainId !== 44005 || !window.ethereum) throw new Error("Connect a wallet on Aevum Testnet first.");
    const owner = wallet.address;
    const challenge = await api<{ challengeId: string; message: string; expiresAt: string }>("v1/auth/challenges", { method: "POST", body: JSON.stringify({ address: owner, chainId: 44005, action: purpose, ...action }) });
    if (typeof challenge.challengeId !== "string" || typeof challenge.message !== "string") throw new Error("The managed service returned an invalid wallet-signing challenge.");
    const expiry = Date.parse(challenge.expiresAt);
    if (!Number.isFinite(expiry) || expiry <= Date.now()) throw new Error("The wallet-signing challenge has expired. Try again.");
    const signature = await window.ethereum.request({ method: "personal_sign", params: [challenge.message, owner] });
    if (typeof signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(signature)) throw new Error("The wallet did not return a valid signature.");
    const accounts = await window.ethereum.request({ method: "eth_accounts" });
    if (!Array.isArray(accounts) || typeof accounts[0] !== "string" || accounts[0].toLowerCase() !== owner.toLowerCase()) throw new Error("Wallet account changed during authentication. Try again.");
    await api("v1/auth/sessions", { method: "POST", body: JSON.stringify({ challengeId: challenge.challengeId, address: owner, signature }) });
  }

  async function loadMandates() {
    setBusy(true); setMessage("Confirm the wallet signature to securely load your permissions…");
    try {
      await authenticate("view_permissions", {});
      const result = await api<{ mandates: Mandate[] }>("v1/mandates");
      if (!Array.isArray(result.mandates)) throw new Error("The managed service returned an invalid permissions list.");
      const valid = result.mandates.filter((item) => item && typeof item.mandateId === "string" && /^0x[0-9a-fA-F]{64}$/.test(item.mandateId) && typeof item.agent === "string" && typeof item.merchant === "string" && isAtomic(item.limitAtomic) && isAtomic(item.usedAtomic) && isAtomic(item.perTaskCapAtomic) && /^\d+$/.test(item.expiresAt) && !item.revoked && BigInt(item.usedAtomic) < BigInt(item.limitAtomic) && BigInt(item.expiresAt) * 1000n > BigInt(Date.now()));
      setMandates(valid); setMandateId(valid[0]?.mandateId ?? "");
      setMessage(valid.length ? "Choose an active permission for this task." : "No active spending permission is available for this wallet.");
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not load spending permissions."); }
    finally { setBusy(false); }
  }

  async function runTask(event: FormEvent) {
    event.preventDefault();
    if (!wallet.address || wallet.chainId !== 44005) { setMessage("Connect a wallet on Aevum Testnet first."); return; }
    if (!selected || !availableAtomic || !task.trim() || !isAddress(targetAddress)) { setMessage("Choose an active permission, enter a task, provide a supported target address, and make sure available funds are loaded."); return; }
    let amount: bigint;
    try { amount = parseUnits(budget, 6); } catch { setMessage("Enter a valid budget with up to six decimal places."); return; }
    const max = [BigInt(selected.perTaskCapAtomic), BigInt(selected.limitAtomic) - BigInt(selected.usedAtomic), availableAtomic].reduce((a, b) => a < b ? a : b);
    if (amount <= 0n || amount > max) { setMessage(`Budget must be above zero and no greater than ${formatUnits(max, 6)} tUSD8, based on this permission and available funds.`); return; }
    setBusy(true); setReport(undefined); setRun(undefined); setMessage("Review the wallet prompt. It authorizes this task request; the mandate remains the onchain spending limit.");
    try {
      const taskDigest = keccak256(stringToHex(JSON.stringify({ task: task.trim(), targetAddress: targetAddress.toLowerCase(), mandateId, budgetAtomic: amount.toString() })));
      await authenticate("run_task", { mandateId, budgetAtomic: amount.toString(), taskDigest });
      const idempotencyKey = crypto.randomUUID();
      const created = parseRun(await api<unknown>("v1/runs", { method: "POST", headers: { "Idempotency-Key": idempotencyKey }, body: JSON.stringify({ task: task.trim(), targetAddress, mandateId, budgetAtomic: amount.toString(), idempotencyKey }) }));
      setRun(created); setMessage("Task accepted. Following its actual service and settlement progress…");
      polling.current = true;
      let current = created;
      for (let index = 0; index < 600 && polling.current; index++) {
        if (["settled", "failed", "cancelled"].includes(current.status)) break;
        await new Promise((resolve) => setTimeout(resolve, 3000));
        current = parseRun(await api<unknown>(`v1/runs/${encodeURIComponent(created.runId)}`));
        setRun(current);
      }
      polling.current = false;
      if (current.reportAvailable || ["settled", "failed"].includes(current.status)) {
        const raw = await api<unknown>(`v1/runs/${encodeURIComponent(created.runId)}/report`);
        setReport(parseReport(raw));
      }
      setMessage(current.status === "settled" ? "Task finished. Review its validated report and settlement below." : current.status === "failed" ? "Task failed. Review any available report and settlement state below." : current.status === "cancelled" ? "Task cancelled. Any accepted payment obligations remain subject to settlement." : "The task is still in progress. Refresh this page later to check its run ID.");
    } catch (error) { polling.current = false; setMessage(error instanceof Error ? error.message : "The task could not be started."); }
    finally { setBusy(false); }
  }

  async function cancel() {
    if (!run) return;
    setBusy(true);
    try { await api(`v1/runs/${encodeURIComponent(run.runId)}/cancel`, { method: "POST", body: JSON.stringify({}) }); setMessage("Cancellation requested. Accepted merchant payment obligations still require reconciliation."); }
    catch (error) { setMessage(error instanceof Error ? error.message : "Cancellation request failed."); }
    finally { setBusy(false); }
  }

  return <section className={`${styles.panel} panel managed-run`} aria-labelledby="managed-run-title">
    <div className={styles.heading}><div><p className={styles.eyebrow}>{configured ? "Live execution" : serviceState === "checking" ? "Checking live execution" : "Live execution unavailable"}</p><h2 id="managed-run-title">Task</h2></div>{configured && wallet.address && wallet.chainId === 44005 && <button type="button" disabled={busy} onClick={() => void loadMandates()}>{mandates.length ? "Refresh permissions" : "Load permissions"}</button>}</div>
    {!configured ? <div className={styles.availability}><p>{serviceState === "checking" ? "Checking managed service availability." : serviceState === "not-ready" ? "The managed service is not ready to accept tasks." : "Managed task execution has not been approved and configured."}</p><a href="/execution">Explore the recorded execution <span aria-hidden="true">→</span></a></div> : <>
      {wallet.address && wallet.chainId !== 44005 && <p className={styles.note}>Switch to Aevum Testnet in the wallet header to continue.</p>}
      {mandates.length > 0 && <form className={styles.form} onSubmit={runTask}>
        <label>Spending permission<select value={mandateId} onChange={(event) => setMandateId(event.target.value)}>{mandates.map((item) => <option key={item.mandateId} value={item.mandateId}>{item.agent.slice(0, 8)}…{item.agent.slice(-6)} · max {formatUnits(BigInt(item.perTaskCapAtomic), 6)} tUSD8 per task</option>)}</select></label>
        <label>Task description<textarea rows={4} maxLength={4000} value={task} onChange={(event) => setTask(event.target.value)} placeholder="Analyze this wallet's transaction activity and identify relevant risks." /></label>
        <label>Supported target address<input autoComplete="off" spellCheck={false} value={targetAddress} onChange={(event) => setTargetAddress(event.target.value)} placeholder="0x…" /></label>
        <label>Maximum task spending (tUSD8)<input inputMode="decimal" value={budget} onChange={(event) => setBudget(event.target.value)} /></label>
        {selected && <details className={styles.identity}><summary>Authorized agent and merchant</summary><p>Agent <code>{selected.agent}</code></p><p>Merchant <code>{selected.merchant}</code></p></details>}
        <p className={styles.note}>{availableAtomic === undefined ? "Available funds could not be read. Refresh wallet balances before running." : `Available funds ${formatUnits(availableAtomic, 6)} tUSD8`}</p>
        <button className="action" disabled={busy || !selected || !availableAtomic || !task.trim() || !isAddress(targetAddress) || wallet.chainId !== 44005}>{busy ? "Working…" : "Run task"}</button>
      </form>}
      {!mandates.length && wallet.address && <p className={styles.note}>Load an active permission to prepare a task. A wallet signature authenticates you; the vault permission sets the spending limit.</p>}
    </>}
    {message && <p role="status" aria-live="polite">{message}</p>}
    {run && <section className={styles.progress} aria-label="Current task status"><h3>Task {run.status.replaceAll("_", " ")}</h3>{run.statusMessage && <p>{run.statusMessage}</p>}<details><summary>Task details</summary><p>Task ID: <code>{run.runId}</code></p></details>{["queued", "running", "reconciling", "pending_settlement"].includes(run.status) && <button disabled={busy} onClick={() => void cancel()}>Request cancellation</button>}</section>}
    {report && <section className={styles.report} aria-labelledby="run-report-title"><h3 id="run-report-title">{report.validated ? "Validated task report" : "Unvalidated task report"}</h3><p>{report.summary}</p><div className={styles.financials}><div><span>Reserved</span><strong>{formatUnits(BigInt(report.financials.reservedAtomic), report.financials.decimals)} {report.financials.symbol}</strong></div><div><span>Agent spend accepted</span><strong>{formatUnits(BigInt(report.financials.acceptedSpendAtomic), report.financials.decimals)} {report.financials.symbol}</strong></div><div><span>Amount paid</span><strong>{formatUnits(BigInt(report.financials.paidAtomic), report.financials.decimals)} {report.financials.symbol}</strong></div><div><span>Returned</span><strong>{formatUnits(BigInt(report.financials.returnedAtomic), report.financials.decimals)} {report.financials.symbol}</strong></div></div><p>Settlement: <strong>{report.settlementStatus}</strong></p><h4>Service results</h4>{report.serviceResults.length ? <ul>{report.serviceResults.map((item, index) => <li key={`${item.name}-${index}`}><strong>{item.name} · {item.status}</strong><br />{item.summary}</li>)}</ul> : <p>No service results were returned.</p>}<h4>Findings</h4>{report.findings.length ? <ul>{report.findings.map((item, index) => <li key={`${item.title}-${index}`}><strong>{item.title} · {item.severity}</strong><br />{item.summary}{item.evidence.length > 0 && <details><summary>Evidence references</summary><ul>{item.evidence.map((reference) => <li key={reference}><code>{reference}</code></li>)}</ul></details>}</li>)}</ul> : <p>No findings were returned.</p>}<details><summary>Session and receipt details</summary><p>Report schema: {report.schemaVersion}</p>{report.technical?.sessionId && <p>Session ID: <code>{report.technical.sessionId}</code></p>}{report.technical?.artifactHash && <p>Artifact hash: <code>{report.technical.artifactHash}</code></p>}{report.technical?.transactionHashes?.map((hash) => <p key={hash}>Transaction: <code>{hash}</code></p>)}</details></section>}
  </section>;
}
