import evidence from "@/generated/evidence.json";
import { HashDisplay } from "@/components/HashDisplay";

function formatAmount(value: string | bigint, decimals: number) {
  const amount = BigInt(value);
  const base = 10n ** BigInt(decimals);
  const whole = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(amount / base);
  const fraction = (amount % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

export function AuthorizationMeter({ showEvidenceDetails = false }: { showEvidenceDetails?: boolean }) {
  const { paidRequests, settlements, session } = evidence.merchantRun;
  const width = 480;
  const left = 60;
  const right = 472;
  const top = 36;
  const bottom = 200;
  const cap = BigInt(session.maxAmount);
  const max = cap === 0n ? 1n : cap;
  const xFor = (index: number) => left + (right - left) * (index / Math.max(1, paidRequests.length - 1));
  const yFor = (amount: string | bigint) => bottom - (Number(BigInt(amount) * 10000n / max) / 10000) * (bottom - top);
  const stepPath = paidRequests.map((call, index) => {
    const x = xFor(index);
    const y = yFor(call.cumulativeAmount);
    const previousY = index === 0 ? bottom : yFor(paidRequests[index - 1].cumulativeAmount);
    return index === 0 ? `M ${left} ${bottom} L ${x} ${bottom} L ${x} ${y}` : `L ${x} ${previousY} L ${x} ${y}`;
  }).join(" ");
  const lastX = xFor(Math.max(0, paidRequests.length - 1));
  const authorizedY = yFor(session.highestAccepted);
  const released = BigInt(session.unusedReservation);
  const checkpoint = settlements.find((receipt) => !receipt.close);
  const closing = settlements.find((receipt) => receipt.close);
  const settled = session.status === "closed" && closing !== undefined && BigInt(session.redeemed) === BigInt(session.highestAccepted);
  const decimals = evidence.deployment.constructor.tokenDecimals;
  const markerIndex = (amount: string) => Math.max(0, paidRequests.findIndex((call) => BigInt(call.cumulativeAmount) >= BigInt(amount)));
  return <div className="mark-story">
    <div className="layers" aria-label="Three settlement layers">
      <div className="layer"><strong>Collateral</strong><span>Owner reservation</span></div>
      <div className="layer"><strong>Session</strong><span>Service authorization</span></div>
      <div className="layer"><strong>Settlement</strong><span>Redemption and release</span></div>
    </div>
    <figure className="meter-wrap" aria-labelledby="meter-heading meter-caption">
      <div className="meter-title"><h2 id="meter-heading">{paidRequests.length} paid service requests</h2><span>Recorded Task 3</span></div>
      {settled && <p className="outcome-summary">Payment completed in {settlements.length} settlement transactions. Unused collateral of {formatAmount(session.unusedReservation, decimals)} tUSD8 was released.</p>}
      <p className="meter-axis-label">Amount paid for services, tUSD8</p>
      <svg className="meter-svg" viewBox={`0 0 ${width} 260`} role="img" aria-labelledby="meter-svg-title meter-svg-desc">
        <title id="meter-svg-title">Cumulative service authorization</title>
        <desc id="meter-svg-desc">The horizontal axis shows {paidRequests.length} paid calls. The vertical axis shows cumulative authorization from zero to a reservation cap of {formatAmount(session.maxAmount, decimals)} tUSD8. The line ends at {formatAmount(session.highestAccepted, decimals)} tUSD8. Checkpoint and closing redemptions are marked. The shaded band represents {formatAmount(released, decimals)} tUSD8 returned to the vault.</desc>
        <rect className="release" x={left} y={top} width={right - left} height={Math.max(0, authorizedY - top)} />
        <line className="axis" x1={left} y1={top} x2={left} y2={bottom} />
        <line className="axis" x1={left} y1={bottom} x2={right} y2={bottom} />
        <line className="cap" x1={left} y1={top} x2={right} y2={top} />
        <text x={left - 8} y={top + 4} textAnchor="end">{formatAmount(session.maxAmount, decimals)}</text>
        <text x={left - 8} y={authorizedY + 5} textAnchor="end">{formatAmount(session.highestAccepted, decimals)}</text>
        <text x={left - 8} y={bottom + 4} textAnchor="end">0</text>
        <text x={right} y={top - 8} textAnchor="end">Reservation cap</text>
        <path className="step" d={stepPath} />
        {paidRequests.map((call, index) => <g key={call.requestId}>
          <circle cx={xFor(index)} cy={yFor(call.cumulativeAmount)} r="3.5" fill="var(--electric-indigo)" />
          <text x={xFor(index)} y={bottom + 18} textAnchor="middle">{index + 1}</text>
        </g>)}
        {checkpoint && <g><circle className="checkpoint" cx={xFor(markerIndex(checkpoint.cumulativeAmount))} cy={yFor(checkpoint.cumulativeAmount)} r="5.5" /><text x={xFor(markerIndex(checkpoint.cumulativeAmount))} y={yFor(checkpoint.cumulativeAmount) - 10} textAnchor="middle">Checkpoint</text></g>}
        {closing && <g><rect className="closing" x={xFor(markerIndex(closing.cumulativeAmount)) - 5} y={yFor(closing.cumulativeAmount) - 5} width="10" height="10" /><text x={right} y={yFor(closing.cumulativeAmount) - 10} textAnchor="end">Closing</text></g>}
        <text x={(left + right) / 2} y="244" textAnchor="middle">Paid calls</text>
      </svg>
      <figcaption id="meter-caption" className="meter-caption">Each step is one paid request. The markers show {settlements.length} settlement transactions. The shaded area is the unused amount returned when the session closed.</figcaption>
      <p className="meter-totals"><span>Authorized {formatAmount(session.highestAccepted, decimals)} tUSD8</span><span>Released {formatAmount(released, decimals)} tUSD8</span></p>
      <div className="source"><span>Recorded</span><span>Block {evidence.provenance.blockRange}</span><span>Artifact</span><HashDisplay value={evidence.provenance.merchantRunHash} label="Task 3 artifact hash" /></div>
      {showEvidenceDetails && <details className="disclosure">
        <summary>Inspect calls, cumulative vouchers and receipts</summary>
        <div className="disclosure-body"><div className="data-table-wrap"><table><thead><tr><th>Call</th><th>Service</th><th>Price, atomic units</th><th>Cumulative, atomic units</th><th>Voucher digest</th></tr></thead>
          <tbody>{paidRequests.map((call, index) => <tr key={call.requestId}><td>{index + 1}</td><td>{call.endpoint}</td><td>{call.price}</td><td>{call.cumulativeAmount}</td><td><HashDisplay value={call.digest} label="voucher digest" /></td></tr>)}</tbody></table></div>
          <ul className="receipt-list">{settlements.map((receipt) => <li key={receipt.transactionHash}><span>{receipt.close ? "Closing redemption" : "Checkpoint redemption"}</span><HashDisplay value={receipt.transactionHash} label="transaction hash" /></li>)}</ul>
        </div>
      </details>}
    </figure>
  </div>;
}
