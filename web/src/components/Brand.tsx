import Link from "next/link";

export function Brand({ monochrome = false }: { monochrome?: boolean }) {
  return <Link className="brand" href="/" aria-label="SettleLayer overview">
    <svg className={monochrome ? "brand-mono" : ""} viewBox="0 0 32 32" role="img" aria-label="SettleLayer mark">
      <path className="mark-collateral" d="M3 7.5 16 2l13 5.5-13 5.5L3 7.5Z" />
      <path className="mark-session" d="M3 13.5 16 19l13-5.5" strokeWidth="2" />
      <path className="mark-settlement" d="M3 19.5 16 25l13-5.5M16 13v17" strokeWidth="2" />
    </svg>
    <span>SettleLayer</span>
  </Link>;
}
