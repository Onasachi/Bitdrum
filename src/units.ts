export const SATS_PER_BTC = 100_000_000;

export function usdToSats(usd: number, btcUsdRate: number): number {
  return Math.round((usd / btcUsdRate) * SATS_PER_BTC);
}

export function satsToUsd(sats: number, btcUsdRate: number): number {
  return Math.round((sats / SATS_PER_BTC) * btcUsdRate * 100) / 100;
}

export function fmtSats(sats: number): string {
  return `${sats.toLocaleString("en-US")} sats`;
}

export function fmtUsd(usd: number): string {
  return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Token base units in plain decimals with thousands separators, cut (never rounded up) to `places`. */
export function fmtToken(units: bigint, decimals: number, places = 6): string {
  const base = 10n ** BigInt(decimals);
  const fraction = (units % base).toString().padStart(decimals, "0").slice(0, places).replace(/0+$/, "");
  return `${(units / base).toLocaleString("en-US")}${fraction ? `.${fraction}` : ""}`;
}
