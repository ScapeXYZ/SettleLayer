import { formatUnits, parseUnits } from "viem";
import { TUSD8_DECIMAL_PLACES } from "./config/aevum.js";

/** Parse a human-readable tUSD8 amount into exact six-decimal base units. */
export function parseTusd8Amount(value: string): bigint {
  if (!/^\d+(?:\.\d{1,6})?$/.test(value)) {
    throw new RangeError("tUSD8 amount must be a non-negative decimal with at most six fractional digits");
  }
  return parseUnits(value, TUSD8_DECIMAL_PLACES);
}

/** Format exact tUSD8 base units. Token amounts stay bigint until a display/API boundary. */
export function formatTusd8Amount(value: bigint): string {
  return formatUnits(value, TUSD8_DECIMAL_PLACES);
}

export function serializeTokenAmount(value: bigint): string {
  return value.toString(10);
}
