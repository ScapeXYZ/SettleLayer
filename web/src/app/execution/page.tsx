import evidence from "@/generated/evidence.json";
import { SiteShell } from "@/components/SiteShell";
import { FinancialSummary } from "@/components/FinancialSummary";
import { AuthorizationMeter } from "@/components/AuthorizationMeter";
import { HashDisplay } from "@/components/HashDisplay";
import { formatTokenAmount } from "@/lib/amount";

export default function ExecutionPage() {
  const attempts = evidence.attemptsIndex as { attempts: { id: string; outcome: string; modelId: string; budget: string; spent: string; calls: { service: string; price: string; cumulativeVoucher: string; voucherDigest?: string }[]; receipts: { kind: string; transactionHash: string }[]; rootCause?: string | null; reconciliation?: { closeRequest: unknown; authenticatedCloseStatus: string; summary: string } | null }[] } | null;
  const session = evidence.merchantRun.session;
  const decimals = evidence.deployment.constructor.tokenDecimals;
  return <SiteShell active="execution"><main id="main" className="container">
    <header className="screen-head"><h1>Execution</h1><p>See what was reserved, paid and returned.</p></header>
    <div className="screen-body">
      <FinancialSummary />
      <section className="panel lifecycle-panel"><h2>Service requests and settlement</h2><AuthorizationMeter showEvidenceDetails /></section>
      <section className="panel"><h2>Agent attempts</h2>
        <p className="callout">Recorded payment settlement is available. No successful live AI report is recorded.</p>
        {attempts ? attempts.attempts.map((attempt) => <article className="attempt" key={attempt.id}>
          <div className="attempt-heading"><h3>Recorded agent attempt</h3><strong className={attempt.outcome === "failed" ? "status-failed" : ""}>{attempt.outcome === "failed" ? "Failed" : attempt.outcome}</strong><span>Reserved {formatTokenAmount(attempt.budget, decimals)} tUSD8 · accepted spend {formatTokenAmount(attempt.spent, decimals)} tUSD8</span></div>
          {attempt.outcome === "failed" && attempt.rootCause && <p className="status-failed">Failed. {attempt.rootCause}</p>}
          <details className="technical-details"><summary>Execution details and reconciliation</summary>
            <p>Recorded attempt ID: <code>{attempt.id}</code>. Model: {attempt.modelId}.</p>
            <p>Attempt artifact hash</p><HashDisplay value={evidence.provenance.attemptArtifactHash ?? evidence.provenance.merchantRunHash} label="attempt artifact hash" />
            <p className="atomic-detail">Budget: {attempt.budget} atomic units; spent: {attempt.spent} atomic units.</p>
            <div className="data-table-wrap"><table><thead><tr><th>Service chosen</th><th>Price</th><th>Cumulative voucher</th><th>Voucher digest</th></tr></thead><tbody>
              {attempt.calls.map((call, index) => <tr key={`${call.service}-${index}`}><td>{call.service}</td><td>{formatTokenAmount(call.price, decimals)} tUSD8 <span className="atomic-detail">({call.price} atomic units)</span></td><td>{formatTokenAmount(call.cumulativeVoucher, decimals)} tUSD8 <span className="atomic-detail">({call.cumulativeVoucher} atomic units)</span></td><td>{call.voucherDigest ? <HashDisplay value={call.voucherDigest} label="voucher digest" /> : "Digest not recorded"}</td></tr>)}
            </tbody></table></div>
            <ul className="receipt-list">{attempt.receipts.map((receipt, index) => <li key={`${receipt.kind}-${index}`}><span>{receipt.kind}</span><HashDisplay value={receipt.transactionHash} label={`${receipt.kind} transaction hash`} /></li>)}</ul>
            {attempt.reconciliation && <div className="callout"><p>Close request: {attempt.reconciliation.closeRequest === null ? "Not recorded" : "Recorded"}</p><p>Authenticated close status: {attempt.reconciliation.authenticatedCloseStatus}</p><p>{attempt.reconciliation.summary}</p><div className="source"><span>Reconciliation artifact</span><HashDisplay value={evidence.provenance.attemptReconciliationHash} label="Attempt 1 reconciliation artifact hash" /></div></div>}
          </details>
        </article>) : <div className="empty-state"><p>No attempts index recorded yet.</p><p>The frontend evidence directory has no Attempt 1 index or reconciliation addendum. The recorded merchant execution remains separate from any AI attempt outcome.</p></div>}
      </section>
      <section className="panel"><h2>Validated findings</h2><p className="empty-state">No validated report recorded</p></section>
      <details className="panel technical-details"><summary>Recorded Task 3 session identifiers</summary>
        <div className="hash-row"><span>Session ID</span><HashDisplay value={session.sessionId} label="session ID" /></div>
        <div className="source"><span>Recorded</span><span>Commit</span><HashDisplay value={evidence.provenance.commit} label="commit hash" /><span>Artifact</span><HashDisplay value={evidence.provenance.merchantRunHash} label="artifact hash" /><span>Block {evidence.provenance.blockRange}</span></div>
      </details>
    </div>
  </main></SiteShell>;
}
