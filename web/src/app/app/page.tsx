"use client";

import { useEffect, useState, type FormEvent } from "react";
import { usePathname } from "next/navigation";
import { createWalletClient, custom, decodeEventLog, formatUnits, isAddress, parseUnits, toEventSelector, toHex, type Address, type Hex } from "viem";
import { SiteShell } from "@/components/SiteShell";
import { ManagedRunWorkspace } from "@/components/ManagedRunWorkspace";
import { WorkspaceSettlement } from "@/components/WorkspaceSettlement";
import { useWallet, chain, publicClient, erc20Abi, tokenAddress, vaultAddress, settleLayerVaultAbi } from "@/components/WalletProvider";
import evidence from "@/generated/evidence.json";
import styles from "./AppExperience.module.css";

type Balances = { native: bigint; token: bigint; allowance: bigint; free: bigint };
type Mandate = { owner: Address; agent: Address; merchant: Address; limit: bigint; perSessionCap: bigint; used: bigint; expiresAt: bigint; revoked: boolean };
type MandateRow = { id: Hex; mandate: Mandate };
const zeroAddress = `0x${"0".repeat(40)}`;
function amountOrZero(value: string) { try { return parseUnits(value || "0", 6); } catch { return 0n; } }

export default function AppPage() {
  const pathname = usePathname();
  const view = pathname.endsWith("/vault") ? "funds" : pathname.endsWith("/permissions") ? "permissions" : "home";
  const wallet = useWallet();
  const [balances, setBalances] = useState<Balances>();
  const [readError, setReadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState("");
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [agent, setAgent] = useState("");
  const [merchant, setMerchant] = useState("");
  const [limit, setLimit] = useState("");
  const [cap, setCap] = useState("");
  const [expiry, setExpiry] = useState("");
  const [mandateId, setMandateId] = useState("");
  const [mandate, setMandate] = useState<Mandate>();
  const [mandates, setMandates] = useState<MandateRow[]>([]);
  const [mandateMessage, setMandateMessage] = useState("");
  const [mandatesBusy, setMandatesBusy] = useState(false);
  const [result, setResult] = useState("");
  const wrongNetwork = wallet.chainId !== undefined && wallet.chainId !== 44005;
  const requestedAmount = amountOrZero(amount);
  const needsApproval = !!balances && requestedAmount > balances.allowance;

  async function refreshBalances() {
    if (!wallet.address || wallet.chainId !== 44005) { setBalances(undefined); return; }
    try {
      setReadError("");
      const [native, token, allowance, free] = await Promise.all([
        publicClient.getBalance({ address: wallet.address }),
        publicClient.readContract({ address: tokenAddress, abi: erc20Abi, functionName: "balanceOf", args: [wallet.address] }),
        publicClient.readContract({ address: tokenAddress, abi: erc20Abi, functionName: "allowance", args: [wallet.address, vaultAddress] }),
        publicClient.readContract({ address: vaultAddress, abi: settleLayerVaultAbi, functionName: "free", args: [wallet.address] }),
      ]);
      setBalances({ native, token, allowance, free });
    } catch (error) { setBalances(undefined); setReadError(error instanceof Error ? error.message : "Aevum balance read failed."); }
  }

  useEffect(() => { void refreshBalances(); }, [wallet.address, wallet.chainId, wallet.refresh]);

  async function refreshMandates() {
    if (!wallet.address || wallet.chainId !== 44005) { setMandates([]); return; }
    setMandatesBusy(true); setMandateMessage("Loading recent permissions…");
    try {
      const latest = await publicClient.getBlockNumber();
      const deployed = BigInt(evidence.deployment.contract.deploymentBlock);
      const from = latest - deployed > 10_000n ? latest - 9_999n : deployed;
      const ownerTopic = `0x${wallet.address.slice(2).toLowerCase().padStart(64, "0")}` as Hex;
      const logs: { data: Hex; topics: Hex[] }[] = [];
      const signature = toEventSelector("MandateCreated(bytes32,address,address,address,uint128,uint128,uint64)");
      for (let start = from; start <= latest; start += 1000n) {
        const end = start + 999n > latest ? latest : start + 999n;
        const batch = await publicClient.request({ method: "eth_getLogs", params: [{ address: vaultAddress, fromBlock: toHex(start), toBlock: toHex(end), topics: [signature, null, ownerTopic] }] }) as { data: Hex; topics: Hex[] }[];
        logs.push(...batch);
      }
      const ids = [...new Set(logs.flatMap((log) => {
        try { return [decodeEventLog({ abi: settleLayerVaultAbi, eventName: "MandateCreated", data: log.data, topics: log.topics as [Hex, ...Hex[]] }).args.mandateId]; } catch { return []; }
      }))];
      const rows = await Promise.all(ids.map(async (id) => {
        try {
          const item = await publicClient.readContract({ address: vaultAddress, abi: settleLayerVaultAbi, functionName: "getMandate", args: [id] });
          return item.owner.toLowerCase() === wallet.address?.toLowerCase() ? { id, mandate: item } : null;
        } catch { return null; }
      }));
      const valid = rows.filter((row): row is MandateRow => row !== null).reverse();
      setMandates(valid);
      setMandateMessage(`Recent onchain permissions · last ${Number(latest - from + 1n).toLocaleString()} blocks.`);
    } catch (error) { setMandateMessage(`Permissions could not be loaded: ${error instanceof Error ? error.message : "Aevum RPC error"}.`); }
    finally { setMandatesBusy(false); }
  }

  useEffect(() => { if (view === "permissions" && wallet.address && wallet.chainId === 44005) void refreshMandates(); }, [view, wallet.address, wallet.chainId]);

  async function sendTransaction(write: () => Promise<Hex>, expected: "approval" | "deposit" | "withdraw" | "MandateCreated" | "MandateRevoked", expectedAmount?: bigint) {
    if (!wallet.address) throw new Error("Connect a wallet first.");
    if (wallet.chainId !== 44005) throw new Error("Switch to Aevum Testnet first.");
    if (busy) throw new Error("A transaction is already pending.");
    setBusy(true); setResult("Waiting for wallet confirmation…");
    try {
      const hash = await write();
      setResult("Transaction submitted. Waiting for its confirmed receipt…");
      const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (receipt.status !== "success") throw new Error("Transaction reverted. No success recorded.");
      const matching = receipt.logs.some((log) => {
        if (expected === "approval") {
          if (log.address.toLowerCase() !== tokenAddress.toLowerCase()) return false;
          try { const event = decodeEventLog({ abi: erc20Abi, eventName: "Approval", data: log.data, topics: log.topics }); return event.args.owner.toLowerCase() === wallet.address?.toLowerCase() && event.args.spender.toLowerCase() === vaultAddress.toLowerCase() && event.args.value === expectedAmount; } catch { return false; }
        }
        if (log.address.toLowerCase() !== vaultAddress.toLowerCase()) return false;
        try {
          if (expected === "deposit") { const event = decodeEventLog({ abi: settleLayerVaultAbi, eventName: "Deposited", data: log.data, topics: log.topics }); return event.args.owner.toLowerCase() === wallet.address?.toLowerCase() && event.args.amount === expectedAmount; }
          if (expected === "withdraw") { const event = decodeEventLog({ abi: settleLayerVaultAbi, eventName: "Withdrawn", data: log.data, topics: log.topics }); return event.args.owner.toLowerCase() === wallet.address?.toLowerCase() && event.args.amount === expectedAmount; }
          if (expected === "MandateCreated") { const event = decodeEventLog({ abi: settleLayerVaultAbi, eventName: "MandateCreated", data: log.data, topics: log.topics }); return event.args.owner.toLowerCase() === wallet.address?.toLowerCase(); }
          const event = decodeEventLog({ abi: settleLayerVaultAbi, eventName: "MandateRevoked", data: log.data, topics: log.topics }); return event.args.owner.toLowerCase() === wallet.address?.toLowerCase();
        } catch { return false; }
      });
      if (!matching) throw new Error("Receipt confirmed but the expected contract event was not found; outcome is ambiguous.");
      setResult(`${expected === "approval" ? "Token approval" : expected === "deposit" ? "Funds added" : expected === "withdraw" ? "Withdrawal" : expected === "MandateCreated" ? "Spending permission" : "Permission removal"} confirmed · block ${receipt.blockNumber} · ${hash}`);
      wallet.refreshBalances(); await refreshBalances();
      return receipt;
    } catch (error) { setResult(error instanceof Error ? error.message : "Transaction failed."); throw error; }
    finally { setBusy(false); }
  }

  async function amountAction(kind: "approve" | "deposit" | "withdraw") {
    try {
      const entered = kind === "withdraw" ? withdrawAmount : amount;
      const value = parseUnits(entered, 6);
      if (value <= 0n) throw new Error("Enter an amount greater than zero, with up to six decimal places.");
      if ((kind === "deposit" || kind === "approve") && balances && value > balances.token) throw new Error("Your wallet does not have enough tUSD8 for this amount.");
      if (kind === "withdraw" && balances && value > balances.free) throw new Error("That is more than the available vault balance.");
      await sendTransaction(async () => {
        const client = createWalletClient({ account: wallet.address!, chain, transport: custom(window.ethereum!) });
        if (kind === "approve") return client.writeContract({ account: wallet.address!, chain, address: tokenAddress, abi: erc20Abi, functionName: "approve", args: [vaultAddress, value] });
        if (kind === "deposit") return client.writeContract({ account: wallet.address!, chain, address: vaultAddress, abi: settleLayerVaultAbi, functionName: "deposit", args: [value] });
        return client.writeContract({ account: wallet.address!, chain, address: vaultAddress, abi: settleLayerVaultAbi, functionName: "withdraw", args: [value] });
      }, kind === "approve" ? "approval" : kind, value);
    } catch (error) { setResult(error instanceof Error ? error.message : "Invalid amount."); }
  }

  async function createPermission(event: FormEvent) {
    event.preventDefault();
    try {
      if (!isAddress(agent) || !isAddress(merchant)) throw new Error("Enter the approved agent and merchant addresses in advanced settings.");
      const total = parseUnits(limit, 6), perTask = parseUnits(cap, 6), expiresAt = BigInt(Math.floor(new Date(expiry).getTime() / 1000));
      if (total <= 0n || perTask <= 0n || perTask > total || expiresAt <= BigInt(Math.floor(Date.now() / 1000))) throw new Error("Check the limits and choose a future expiry.");
      const receipt = await sendTransaction(async () => {
        const client = createWalletClient({ account: wallet.address!, chain, transport: custom(window.ethereum!) });
        return client.writeContract({ account: wallet.address!, chain, address: vaultAddress, abi: settleLayerVaultAbi, functionName: "createMandate", args: [agent as Address, merchant as Address, total, perTask, expiresAt] });
      }, "MandateCreated");
      const created = receipt.logs.flatMap((log) => { try { return [decodeEventLog({ abi: settleLayerVaultAbi, eventName: "MandateCreated", data: log.data, topics: log.topics })]; } catch { return []; } }).find((event) => event.eventName === "MandateCreated" && event.args.owner.toLowerCase() === wallet.address?.toLowerCase());
      if (!created || created.eventName !== "MandateCreated") throw new Error("Confirmed transaction did not contain your permission record.");
      setMandateId(created.args.mandateId); await inspect(created.args.mandateId); await refreshMandates();
    } catch (error) { setResult(error instanceof Error ? error.message : "Could not create the permission."); }
  }

  async function inspect(id = mandateId) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(id)) { setMandateMessage("Enter a valid permission ID."); return; }
    try {
      const value = await publicClient.readContract({ address: vaultAddress, abi: settleLayerVaultAbi, functionName: "getMandate", args: [id as Hex] });
      if (value.owner === zeroAddress) throw new Error("No permission was found for that ID.");
      setMandate(value); setMandateId(id); setMandateMessage("Permission read from the Aevum vault.");
    } catch (error) { setMandate(undefined); setMandateMessage(error instanceof Error ? error.message : "Permission lookup failed."); }
  }

  async function removePermission(id: Hex) {
    setMandateId(id);
    try {
      await sendTransaction(async () => {
        const client = createWalletClient({ account: wallet.address!, chain, transport: custom(window.ethereum!) });
        return client.writeContract({ account: wallet.address!, chain, address: vaultAddress, abi: settleLayerVaultAbi, functionName: "revokeMandate", args: [id] });
      }, "MandateRevoked");
      await refreshMandates();
    } catch { /* sendTransaction exposes the confirmed error in the status region. */ }
  }

  const titles = { home: "Delegate with confidence.", funds: "Your funds, in one place.", permissions: "Spending permissions." };
  const descriptions = { home: "Give your agent a task. Stay in control of what it spends.", funds: "Add funds to your vault or withdraw what's available.", permissions: "Set the amount an agent can use and when that permission ends." };
  const addLabel = needsApproval ? "Approve in wallet" : "Add funds";

  return <SiteShell active="app"><main id="main" className={`container ${styles.main}`}><div className={styles.content}>
    <header className={styles.pageHeading}><h1>{titles[view]}</h1><p>{descriptions[view]}</p></header>

    {view === "home" && <>
      <div className={styles.taskArea}><ManagedRunWorkspace availableAtomic={balances?.free} /></div>
      <WorkspaceSettlement />
      <details className={styles.advanced}><summary>More from your account</summary><div className={styles.context}><a href="/sessions">Task sessions</a><a href="/activity">Wallet activity</a><a href="/verification">Verify a transaction</a></div></details>
    </>}

    {view === "funds" && <div className={styles.funds}>
      <section className={styles.balance} aria-live="polite"><div><p className={styles.balanceLabel}>Available funds</p>{!wallet.address ? <strong className={styles.balanceValue}>—</strong> : readError ? <strong className={styles.balanceValue}>Unavailable</strong> : balances ? <strong className={styles.balanceValue}>{formatUnits(balances.free, 6)} <small>tUSD8</small></strong> : <strong className={styles.balanceValue}>Loading…</strong>}<div className={styles.secondaryBalance}>{balances && <><span>Wallet balance {formatUnits(balances.token, 6)} tUSD8</span><span>Reserved funds are excluded</span></>}{readError && <span role="alert">{readError}</span>}</div></div><button type="button" disabled={!wallet.address || wrongNetwork} onClick={() => void refreshBalances()}>Refresh</button></section>
      <div className={styles.fundingControls}>
        <section><h2>Add funds</h2><form onSubmit={(event) => { event.preventDefault(); void amountAction(needsApproval ? "approve" : "deposit"); }}><label>Amount <input aria-label="Amount to add in tUSD8" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} /></label><div className="form-actions"><button className="action" disabled={busy || !wallet.address || wrongNetwork || !balances || requestedAmount <= 0n}>{busy ? "Waiting for wallet…" : addLabel}</button></div></form><p className={styles.controlNote}>{needsApproval ? "Approve this amount first. Confirm each wallet request." : "Funds move only after you confirm the wallet request."}</p><details className={styles.permissionDetails}><summary>Token approval details</summary><p>Allowance to vault: {balances ? `${formatUnits(balances.allowance, 6)} tUSD8` : "Unavailable"}. Approval and deposit are separate wallet-confirmed transactions.</p></details></section>
        <section><h2>Withdraw</h2><form onSubmit={(event) => { event.preventDefault(); void amountAction("withdraw"); }}><label>Amount <input aria-label="Amount to withdraw in tUSD8" inputMode="decimal" value={withdrawAmount} onChange={(event) => setWithdrawAmount(event.target.value)} /></label><div className="form-actions"><button disabled={busy || !wallet.address || wrongNetwork || !balances || amountOrZero(withdrawAmount) <= 0n}>Withdraw available funds</button></div></form><p className={styles.controlNote}>Maximum {balances ? `${formatUnits(balances.free, 6)} tUSD8` : "Unavailable"}</p></section>
      </div>
      <details className={styles.advanced}><summary>Wallet and vault details</summary><p>Network: {wallet.chainId ?? "Unavailable"} · tQDAY for gas: {balances ? formatUnits(balances.native, 18) : "Unavailable"}</p><p>tUSD8: {tokenAddress} · Vault: {vaultAddress}</p>{result && <p role="status">{result}</p>}</details>
    </div>}

    {view === "permissions" && <>
      <form onSubmit={createPermission} className={styles.permissionForm}>
        <label>Total spending limit <span><input inputMode="decimal" value={limit} onChange={(event) => setLimit(event.target.value)} /> <small>tUSD8</small></span></label>
        <label>Maximum per task <span><input inputMode="decimal" value={cap} onChange={(event) => setCap(event.target.value)} /> <small>tUSD8</small></span></label>
        <label>Permission duration <input type="datetime-local" value={expiry} onChange={(event) => setExpiry(event.target.value)} /></label>
        <button className={`action ${styles.primary}`} disabled={busy || !wallet.address || wrongNetwork}>Set spending permission</button>
      </form>
      <details className={styles.advanced}><summary>Advanced · agent and merchant</summary><p>These addresses are the identities authorized by the vault. Verify them before signing.</p><label>Agent address<input autoComplete="off" spellCheck={false} value={agent} onChange={(event) => setAgent(event.target.value)} /></label><label>Merchant address<input autoComplete="off" spellCheck={false} value={merchant} onChange={(event) => setMerchant(event.target.value)} /></label></details>
      <section className={styles.permissionsList}><div className="summary-heading"><h2>Your permissions</h2><button type="button" disabled={!wallet.address || wrongNetwork || mandatesBusy} onClick={() => void refreshMandates()}>{mandatesBusy ? "Loading…" : "Refresh"}</button></div><p className={styles.controlNote}>{mandateMessage || "Recent owner-created permissions from Aevum Testnet."}</p>{mandates.length ? mandates.map(({ id, mandate: item }) => { const remaining = item.limit - item.used; const state = item.revoked ? "Removed" : item.expiresAt <= BigInt(Math.floor(Date.now() / 1000)) ? "Expired" : "Active"; return <article className={styles.permissionRow} key={id}><div><h3>{formatUnits(remaining, 6)} tUSD8 remaining</h3><p className={styles.permissionMeta}><span>{state}</span><span>Per task {formatUnits(item.perSessionCap, 6)} tUSD8</span><span>Expires {new Date(Number(item.expiresAt) * 1000).toLocaleDateString()}</span></p><details className={styles.permissionDetails}><summary>Permission details</summary><div className={styles.identity}><span>Agent {item.agent}</span><span>Merchant {item.merchant}</span><span>Permission ID {id}</span></div><p>Total {formatUnits(item.limit, 6)} tUSD8 · Used {formatUnits(item.used, 6)} tUSD8 · Owner {item.owner}</p><p>Removing permission blocks new tasks. It does not cancel legitimate payments already owed for open tasks.</p></details></div><div>{state === "Active" && <button type="button" disabled={busy || !wallet.address || wrongNetwork || item.owner.toLowerCase() !== wallet.address.toLowerCase()} onClick={() => void removePermission(id)}>Remove</button>}</div></article>; }) : <p className="empty-state">{wallet.address ? "No recent permissions found in the scanned range." : "Connect a wallet to view permissions."}</p>}</section>
      <details className={styles.advanced}><summary>Scan coverage</summary><p>The frozen vault does not expose a complete owner-wide permission list. This view scans recent onchain creation events; older permissions may not appear. Enter a permission ID below to read its current contract state.</p><label>Permission ID<input value={mandateId} onChange={(event) => setMandateId(event.target.value)} /></label><button type="button" onClick={() => void inspect()}>Read permission ID</button>{mandate && <p>{mandate.revoked ? "Removed" : "Current"} · {formatUnits(mandate.limit - mandate.used, 6)} tUSD8 remaining</p>}</details>
      {result && <p className={styles.update} role="status" aria-live="polite">{result}</p>}
    </>}
  </div></main></SiteShell>;
}
