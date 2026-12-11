export function formatTokenAmount(value: string | bigint, decimals: number) {
  const amount = BigInt(value);
  const base = 10n ** BigInt(decimals);
  const whole = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(amount / base);
  const fraction = (amount % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}
