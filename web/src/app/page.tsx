import Link from "next/link";
import evidence from "@/generated/evidence.json";
import { SiteShell } from "@/components/SiteShell";
import { AuthorizationMeter } from "@/components/AuthorizationMeter";
import { HashDisplay } from "@/components/HashDisplay";
import { formatTokenAmount } from "@/lib/amount";

export default function OverviewPage() {
  const run = evidence.merchantRun;
  const lifecycle = [
    ["Deposit", "The owner adds stablecoins to the vault."],
    ["Mandate", "The owner sets a bounded amount the agent can use."],
    ["Session opened", `The session reserves ${formatTokenAmount(run.session.maxAmount, evidence.deployment.constructor.tokenDecimals)} tUSD8 from that mandate.`],
    [`${run.paidRequests.length} paid calls`, "The merchant returns services as the agent authorizes cumulative payment."],
    ["Checkpoint redemption", "The merchant settles the accepted amount at a checkpoint."],
    ["Closing redemption", "The merchant settles the final accepted amount."],
    ["Remainder released", `${formatTokenAmount(run.session.unusedReservation, evidence.deployment.constructor.tokenDecimals)} tUSD8 returns to the available vault balance.`],
  ];
  return <SiteShell active="overview" theme="dark"><main id="main">
    <section className="hero"><div className="container hero-grid">
      <div className="hero-copy-block"><h1>Consume now. Settle securely.</h1>
        <p className="hero-pitch">Paying onchain for every agent request adds friction; unrestricted wallets put owner funds at risk. SettleLayer reserves a capped budget and settles accepted services later.</p>
        <p className="hero-copy">{run.paidRequests.length} paid service requests were settled in {run.settlements.length} transactions. Payment is complete, and unused collateral was released.</p>
        <Link className="action" href="/execution">Continue to Execution <span aria-hidden="true">→</span></Link>
        <p className="hero-meta"><span>Testnet, project-operated accounts</span></p>
      </div>
      <AuthorizationMeter />
    </div></section>
    <section className="overview-section"><div className="container">
      <div className="section-heading"><h2>From owner funds to settled services</h2><p className="section-intro">A session puts a ceiling on what services can cost. The merchant redeems accepted vouchers, then unused reserved funds return to the vault.</p></div>
      <div className="lifecycle">{lifecycle.map(([label, text]) => <article className="event" key={label}><h3>{label}</h3><p>{text}</p></article>)}</div>
      <p className="source" style={{ marginTop: 18 }}><span>Recorded</span><span>Block {evidence.provenance.blockRange}</span></p>
    </div></section>
    <section className="overview-section"><div className="container section-heading">
      <div><h2>Continue the evidence review</h2><p className="section-intro" style={{ marginTop: 12 }}>Follow the recorded service execution, then check its receipts and the current vault state.</p></div>
      <Link className="action" href="/execution">Next: Execution <span aria-hidden="true">→</span></Link>
    </div></section>
    <details className="container disclosure overview-provenance"><summary>Recorded evidence provenance</summary><div className="disclosure-body">
      <div className="hash-row"><span>Commit</span><HashDisplay value={evidence.provenance.commit} label="commit hash" /></div>
      <div className="hash-row"><span>Task 3 artifact</span><HashDisplay value={evidence.provenance.merchantRunHash} label="artifact hash" /></div>
      <div className="hash-row"><span>Session ID</span><HashDisplay value={run.session.sessionId} label="session ID" /></div>
    </div></details>
  </main></SiteShell>;
}
