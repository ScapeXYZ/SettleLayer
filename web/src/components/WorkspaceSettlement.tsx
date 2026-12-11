import evidence from "@/generated/evidence.json";
import { formatTokenAmount } from "@/lib/amount";
import styles from "./WorkspaceSettlement.module.css";

export function WorkspaceSettlement() {
  const run = evidence.merchantRun;
  const session = run.session;
  const decimals = evidence.deployment.constructor.tokenDecimals;
  const reserved = BigInt(session.maxAmount);
  const paid = BigInt(session.redeemed);
  const returned = BigInt(session.unusedReservation);
  const paidPercent = reserved > 0n ? Number(paid * 10_000n / reserved) / 100 : 0;
  const returnedPercent = reserved > 0n ? Number(returned * 10_000n / reserved) / 100 : 0;

  return <section className={styles.settlement} aria-labelledby="recorded-settlement-title">
    <div className={styles.heading}>
      <div><p className={styles.eyebrow}>Recorded project execution</p><h2 id="recorded-settlement-title">Settlement complete</h2></div>
      <span className={styles.status}><span aria-hidden="true" />Confirmed</span>
    </div>
    <div className={styles.figures}>
      <div><span>Reserved</span><strong>{formatTokenAmount(session.maxAmount, decimals)} <small>tUSD8</small></strong></div>
      <div><span>Paid</span><strong>{formatTokenAmount(session.redeemed, decimals)} <small>tUSD8</small></strong></div>
      <div><span>Returned</span><strong>{formatTokenAmount(session.unusedReservation, decimals)} <small>tUSD8</small></strong></div>
    </div>
    <div className={styles.allocation} role="img" aria-label={`${paidPercent}% of the recorded reservation was paid and ${returnedPercent}% was returned`}>
      <span style={{ width: `${paidPercent}%` }} />
      <span style={{ width: `${returnedPercent}%` }} />
    </div>
    <div className={styles.allocationKey}><span><i className={styles.paidKey} />Paid</span><span><i className={styles.returnedKey} />Returned</span><span>Of the recorded reservation</span></div>
    <div className={styles.actions}><a href="/execution">View execution details <span aria-hidden="true">→</span></a><details><summary>About this record</summary><p>This saved run used project-operated accounts. It is separate from any connected wallet or new live task.</p><p>{run.paidRequests.length} paid service requests · {run.settlements.length} settlement transactions.</p></details></div>
  </section>;
}
