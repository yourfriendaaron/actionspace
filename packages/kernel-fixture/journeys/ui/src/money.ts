/**
 * An amount between the form a person reads, 12.34, and the whole minor units
 * the API carries, 1234: how many decimals a currency has is the currency's
 * own (USD two, JPY none, KWD three).
 */

/** The decimals `currency` is written with; two for a code no currency list holds, which the API then refuses. */
export function decimalsOf(currency: string): number {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch (error) {
    // The sentinel is a code Intl cannot read at all, such as "US".
    if (error instanceof RangeError) return 2;
    throw error;
  }
}

export function printedAmount(minor: number, currency: string): string {
  const decimals = decimalsOf(currency);
  return `${currency} ${(minor / 10 ** decimals).toFixed(decimals)}`;
}

/** The minor units in the amount typed, or `undefined` when it has more decimals than the currency. */
export function minorUnits(typed: string, currency: string): number | undefined {
  const scale = 10 ** decimalsOf(currency);
  const minor = Math.round(Number(typed) * scale);
  return minor / scale === Number(typed) ? minor : undefined;
}
