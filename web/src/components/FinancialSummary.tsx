import evidence from "@/generated/evidence.json";
import { HashDisplay } from "@/components/HashDisplay";
import { formatTokenAmount } from "@/lib/amount";

export function FinancialSummary() {
  const session = evidence.merchantRun.session;
  const decimals = evidence.deployment.constructor.tokenDecimals;
  const items = [
    { label: "Reserved", value: session.maxAmount, explanation: "Set aside for this session" },
    { label: "Authorized", value: session.highestAccepted, explanation: "Approved service spend" },
    { label: "Settled", value: session.redeemed, explanation: "Paid to the merchant" },
    { label: "Released", value: session.unusedReservation, explanation: "Returned to the owner" },
  ];
  return <section className="panel financial-summary" aria-labelledby="financial-summary-title">
    <div className="summary-heading"><h2 id="financial-summary-title">What happened</h2><span className="recorded-label">Recorded</span></div>
    <div className="summary">{items.map(({ label, value, explanation }) => <div className="summary-item" key={label}>
      <span className="summary-label">{label}</span>
      <strong className="summary-value">{formatTokenAmount(value, decimals)}</strong>
      <span className="summary-unit">tUSD8</span>
      <span className="summary-note">{explanation}</span>
    </div>)}</div>
    <details className="financial-details"><summary>View atomic units</summary>
      {items.map(({ label, value }) => <p key={label}>{label}: <span className="atomic-value">{value}</span> atomic units</p>)}
      <p>Token decimals: {decimals}, from the deployment artifact.</p>
    </details>
    <div className="source"><span>Recorded</span><span>Commit</span><HashDisplay value={evidence.provenance.commit} label="commit hash" /><span>Artifact</span><HashDisplay value={evidence.provenance.merchantRunHash} label="artifact hash" /></div>
  </section>;
}
