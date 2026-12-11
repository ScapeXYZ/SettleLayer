import evidence from "@/generated/evidence.json";
import { connection } from "next/server";
import { CopyButton } from "@/components/CopyButton";
import { HashDisplay } from "@/components/HashDisplay";
import { SiteShell } from "@/components/SiteShell";
import { readLive } from "@/lib/live";
import { formatTokenAmount } from "@/lib/amount";
import { TransactionLookup } from "@/components/TransactionLookup";
import { RetryLiveRead } from "@/components/RetryLiveRead";

export const revalidate = 60;

function RecordedSource({ commit, hash, block }: { commit: string; hash: string; block: string }) {
  return <div className="source"><span>Recorded</span><span>Commit</span><HashDisplay value={commit} label="commit hash" /><span>Artifact</span><HashDisplay value={hash} label="artifact hash" /><span>Block {block}</span></div>;
}

export default async function VerificationPage() {
  await connection();
  const live = await readLive();
  const deployment = evidence.deployment;
  const directTransferBaseline = evidence.directTransferBaseline as { gasUsed: string; receiptHash: string }[];
  const run = evidence.merchantRun;
  const decimals = evidence.deployment.constructor.tokenDecimals;
  let previousCumulative = 0n;
  const settlementRows = run.settlements.map((receipt) => {
    const cumulative = BigInt(receipt.cumulativeAmount);
    const increment = cumulative - previousCumulative;
    previousCumulative = cumulative;
    return { receipt, cumulative, increment };
  });
  const settlementGas = run.settlements.reduce((sum, receipt) => sum + BigInt(receipt.gasUsed), 0n);
  const directGas = directTransferBaseline.reduce((sum, item) => sum + BigInt(item.gasUsed), 0n);
  const reductionHundredths = directGas > 0n ? (directGas - settlementGas) * 10000n / directGas : 0n;
  const reduction = `${reductionHundredths / 100n}.${(reductionHundredths % 100n).toString().padStart(2, "0")}`;
  return <SiteShell active="verification"><main id="main" className="container">
    <header className="screen-head"><h1>Verification</h1><p>Check recorded evidence or look up any Aevum transaction.</p></header>
    <div className="screen-body">
      <TransactionLookup sample={evidence.merchantRun.settlements[0]?.transactionHash ?? evidence.decodedEvents.transactions[0]?.transactionHash ?? ""} />
      <section className="panel recorded-context" aria-label="Recorded settlement context"><p><strong>Recorded Task 3 outcome</strong> — {run.paidRequests.length} paid requests; {run.settlements.length} settlement transactions; {formatTokenAmount(run.session.redeemed, decimals)} tUSD8 settled; {formatTokenAmount(run.session.unusedReservation, decimals)} tUSD8 released.</p></section>
      <section className="panel live-panel" data-live-read>
        <div className="section-heading"><h2>Live from Aevum</h2>
          {live.available ? <p className="source"><span>Current read</span><span>Block {live.block}</span><span>Read time {live.readAt}</span></p> : <span className="status-unverified">{live.configurationError ? "RPC configuration error" : "Live read unavailable"}</span>}
        </div>
        {live.available ? <>
          <ul className="fact-list">
            <li><span>Vault token balance</span><strong>{live.tokenBalance.status === "live" ? `${formatTokenAmount(String(live.tokenBalance.value), decimals)} tUSD8` : `Unavailable (${live.tokenBalance.status})`}</strong></li>
            <li><span>Current runtime code hash</span>{live.runtimeHash.status === "live" && live.runtimeHash.value ? <HashDisplay value={String(live.runtimeHash.value)} label="live runtime code hash" /> : <strong>{live.runtimeHash.status === "live" ? "No runtime code" : `Unavailable (${live.runtimeHash.status})`}</strong>}</li>
          </ul>
          {live.tokenBalance.status === "live" && <details className="technical-details"><summary>Vault balance in atomic units</summary><p className="atomic-detail">{String(live.tokenBalance.value)} atomic token units</p></details>}
          <div className="data-table-wrap"><table><thead><tr><th>Known session</th><th>Current on-chain status</th></tr></thead><tbody>
            {live.sessions.map((session) => <tr key={session.id}><td><HashDisplay value={session.id} label="session ID" /></td><td>{session.status === "live" ? `${String(session.value)} (live at block ${session.block})` : `Unavailable (${session.status})`}</td></tr>)}
          </tbody></table></div>
          <p className="atomic-detail">Each field is labeled with its own live status. Read time {live.readAt}.</p>
        </> : <p className="empty-state">{live.configurationError ? "The Aevum RPC URL is invalid. Correct the server configuration before retrying." : "The RPC did not return a current read. No cached value is labeled live."} <RetryLiveRead /></p>}
        {live.available && <div><RetryLiveRead /></div>}
      </section>

      <section className="panel recorded-panel"><h2>Recorded evidence</h2>
        <details className="technical-details"><summary>Settlement receipts and gas</summary>
          <RecordedSource commit={evidence.provenance.commit} hash={evidence.provenance.merchantRunHash} block={evidence.provenance.blockRange} />
          <p>Payment increments are calculated by subtracting the previous cumulative redemption from each recorded cumulative amount.</p>
          <div className="data-table-wrap receipt-table-wrap" tabIndex={0} aria-label="Settlement receipt table; scroll horizontally to see all columns"><table><caption>Recorded settlement receipts with calculated payment increments</caption><thead><tr><th>Receipt</th><th>Payment increment</th><th>Cumulative redeemed</th><th>Transaction</th><th>Block</th><th>Gas used</th><th>Explorer</th></tr></thead><tbody>
            {settlementRows.map(({ receipt, cumulative, increment }) => <tr key={receipt.transactionHash}><td>{receipt.close ? "Closing redemption" : "Checkpoint redemption"}</td><td>{formatTokenAmount(increment, decimals)} tUSD8 <span className="atomic-detail">({increment.toString()} atomic units)</span></td><td>{formatTokenAmount(cumulative, decimals)} tUSD8 <span className="atomic-detail">({cumulative.toString()} atomic units)</span></td><td><HashDisplay value={receipt.transactionHash} label="transaction hash" /></td><td>{receipt.blockNumber}</td><td>{receipt.gasUsed}</td><td><a href={`${deployment.explorer}/tx/${receipt.transactionHash}`} target="_blank" rel="noreferrer" aria-label={`Open receipt for ${receipt.close ? "closing" : "checkpoint"} redemption in Aevum explorer`}>Open receipt</a></td></tr>)}
          </tbody></table></div>
        </details>

        <details className="technical-details"><summary>Script-decoded events</summary>
          <RecordedSource commit={evidence.provenance.decodedEventsCommit} hash={evidence.provenance.decodedEventsHash} block="Recorded per receipt" />
          <div className="data-table-wrap"><table><thead><tr><th>Transaction</th><th>Block</th><th>Gas used</th><th>Decoded events</th></tr></thead><tbody>
            {evidence.decodedEvents.transactions.map((transaction) => <tr key={transaction.transactionHash}>
              <td><HashDisplay value={transaction.transactionHash} label="transaction hash" /></td><td>{transaction.blockNumber}</td><td>{transaction.gasUsed}</td>
              <td>{transaction.events.map((event, index) => <span key={`${event.event}-${index}`}>{event.event} {event.value ?? ("amount" in event ? event.amount : null) ?? ("cumulativeAmount" in event ? event.cumulativeAmount : null) ?? ""}{index < transaction.events.length - 1 ? ", " : ""}</span>)}</td>
            </tr>)}
          </tbody></table></div>
        </details>

        <details className="technical-details"><summary>Evidence verification report</summary>
          <RecordedSource commit={evidence.provenance.verificationCommit} hash={evidence.provenance.verificationHash} block={String(deployment.contract.deploymentBlock)} />
          <p>{evidence.verification.status}. {evidence.verification.runtimeVerificationWording}</p>
          <p>Verification report timestamp: {evidence.verificationTimestamp ?? "not recorded"}</p>
          <div className="callout"><p>Explorer source verification unavailable.</p><p>Bytecode reproduced and matched.</p></div>
        </details>

        <details className="technical-details"><summary>Test summary</summary>
          <RecordedSource commit={evidence.provenance.testsCommit} hash={evidence.provenance.testsHash} block="Not applicable" />
          <p>{evidence.testSummary}</p>
        </details>
      </section>

        <section className="panel performance-panel"><h2>Settlement-only performance</h2>
          <RecordedSource commit={evidence.provenance.commit} hash={evidence.provenance.merchantRunHash} block={evidence.provenance.blockRange} />
          {directTransferBaseline.length ? <>
            <p>Recorded settlement receipts: {settlementGas.toLocaleString("en-US")} gas. Recorded six-transfer baseline: {directGas.toLocaleString("en-US")} gas.</p>
            <p><strong>Settlement-only gas reduction: {reduction}%.</strong> This comparison excludes setup costs and does not represent full-lifecycle savings.</p>
            {evidence.reportedLifecycleGas ? <p>Setup costs are excluded from the settlement-only comparison. Previously reported full-lifecycle figure: {BigInt(evidence.reportedLifecycleGas).toLocaleString("en-US")} gas — unverified; setup receipt evidence is unavailable.</p> : <p>Setup costs are excluded. Full-lifecycle comparison: unverified.</p>}
            <details className="technical-details"><summary>Direct-transfer receipt provenance</summary>
              <p>Recorded benchmark summary</p><HashDisplay value={evidence.provenance.files["benchmark/direct-transfers-summary.json"]} label="direct-transfer benchmark summary hash" />
              <ul className="receipt-list">{directTransferBaseline.map((item) => <li key={item.receiptHash}><span>Direct-transfer receipt</span><HashDisplay value={item.receiptHash} label="direct-transfer receipt hash" /></li>)}</ul>
            </details>
          </> : <><p>Recorded settlement gas: {run.settlements.reduce((sum, receipt) => sum + BigInt(receipt.gasUsed), 0n).toString()} gas across {run.settlements.length} settlement transactions.</p><p>No directly comparable direct-transfer baseline is present in the frontend evidence.</p><p>Setup costs are excluded. Full-lifecycle comparison: unverified.</p></>}
        </section>

        <section className="panel security-panel"><h2>Security regression evidence</h2>
          <p className="security-evidence-note">Recorded regression rejections; these are not live onchain refusal receipts or an independent security audit.</p>
          <div className="security-evidence-list">
            <article className="security-evidence-row" aria-labelledby="vault-regression-title"><h3 id="vault-regression-title">Vault regression test log</h3><dl className="security-evidence-meta"><div><dt>Source commit</dt><dd><HashDisplay value={evidence.provenance.testsCommit} label="vault regression test source commit" /></dd></div><div><dt>Log SHA-256</dt><dd><HashDisplay value={evidence.provenance.testsHash} label="vault regression test log SHA-256" /></dd></div></dl></article>
            {evidence.provenance.files["security/agent-budget-regression.log"] && <article className="security-evidence-row" aria-labelledby="agent-budget-regression-title"><h3 id="agent-budget-regression-title">Agent budget regression log</h3><dl className="security-evidence-meta"><div><dt>Source commit</dt><dd><HashDisplay value={evidence.provenance.agentBudgetRegressionCommit} label="agent budget regression source commit" /></dd></div><div><dt>Log SHA-256</dt><dd><HashDisplay value={evidence.provenance.files["security/agent-budget-regression.log"]} label="agent budget regression log SHA-256" /></dd></div></dl></article>}
          </div>
          <ul className="fact-list">
            <li><span>Replay rejection</span><strong>{evidence.securityRegressionTests.includes("test_redeemIncrementalAndReplayOutOfOrderRejected") ? "PASS — replayed or out-of-order voucher rejected" : "Not recorded as passing"}</strong></li>
            <li><span>Over-cap rejection</span><strong>{evidence.securityRegressionTests.includes("test_openRulesAndMandateRevokedOrExpired") ? "PASS — session above its cap rejected" : "Not recorded as passing"}</strong></li>
            <li><span>Redemption after closure</span><strong>{evidence.securityRegressionTests.includes("test_merchantCloseForfeitsUnsubmittedHigherVoucherAndIsIrreversible") ? "PASS — later redemption rejected after closure" : "Not recorded as passing"}</strong></li>
            <li><span>Agent budget enforcement</span><strong>{evidence.agentBudgetRegressionPassed ? "PASS — over-budget spend and inconsistent accounting rejected" : "Not recorded as passing"}</strong></li>
          </ul>
        </section>

      <section className="panel recorded-panel"><h2>Deployment evidence</h2>
        <details className="technical-details"><summary>Deployment receipt</summary>
          <RecordedSource commit={evidence.provenance.verificationCommit} hash={evidence.provenance.files["deployment.json"]} block={String(deployment.contract.deploymentBlock)} />
          <p><a href={`${deployment.explorer}/tx/${deployment.contract.deploymentTransaction}`} target="_blank" rel="noreferrer">Open deployment receipt</a></p>
          <HashDisplay value={deployment.contract.deploymentTransaction} label="deployment transaction hash" /><CopyButton value={deployment.contract.deploymentTransaction} label="Copy full deployment transaction hash" />
        </details>

        <details className="technical-details"><summary>Recorded runtime code hash</summary>
          <RecordedSource commit={evidence.provenance.verificationCommit} hash={evidence.provenance.verificationHash} block={String(deployment.contract.deploymentBlock)} />
          <HashDisplay value={deployment.runtimeVerification.liveRuntimeHash} label="recorded runtime code hash" />
        </details>
      </section>
    </div>
  </main></SiteShell>;
}
