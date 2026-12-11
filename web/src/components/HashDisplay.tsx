import { CopyButton } from "@/components/CopyButton";

export function abbreviateHash(value: string) {
  return value.length > 10 ? `${value.slice(0, 6)}…${value.slice(-4)}` : value;
}

export function HashDisplay({ value, label = "hash" }: { value: string; label?: string }) {
  return <div className="hash">
    <details>
      <summary className="mono" aria-label={`${abbreviateHash(value)}; reveal full ${label}`}>{abbreviateHash(value)}</summary>
      <code className="hash-full mono">{value}</code>
    </details>
    <CopyButton value={value} label={`Copy full ${label}`} />
  </div>;
}
