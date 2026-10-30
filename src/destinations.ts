import { UserError } from "./errors.js";
import type { ChainFamily, DestinationType } from "./wallet/types.js";

const BECH32 = "[02-9ac-hj-np-z]";
const LIGHTNING_ADDRESS = /^[a-z0-9._+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i;
const LNURL = new RegExp(`^lnurl1${BECH32}+$`, "i");
const BOLT11 = new RegExp(`^ln(bc|tb|bcrt|tbs)(\\d+[munp]?)?1${BECH32}+$`, "i");
const SPARK = new RegExp(`^spark[a-z]*1${BECH32}+$`, "i");
const BITCOIN_BECH32 = new RegExp(`^(bc1|tb1|bcrt1)${BECH32}+$`, "i");
const BITCOIN_LEGACY = /^[13mn2][a-km-zA-HJ-NP-Z1-9]{25,34}$/;
const EVM = /^0x[0-9a-fA-F]{40}$/;
const TRON = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
const SOLANA = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function normalizeDestination(input: string): string {
  const trimmed = input.trim();
  return trimmed.toLowerCase().startsWith("lightning:") ? trimmed.slice("lightning:".length) : trimmed;
}

/**
 * Cheap syntactic check before asking the wallet to resolve a destination.
 * Lets us reject typos and unsupported formats with a precise message.
 */
export function classifyDestination(input: string): { type: DestinationType; value: string; family?: ChainFamily } {
  const value = normalizeDestination(input);
  if (LIGHTNING_ADDRESS.test(value)) return { type: "lightning_address", value: value.toLowerCase() };
  if (LNURL.test(value)) return { type: "lnurl", value };
  if (BOLT11.test(value)) return { type: "bolt11", value };
  if (SPARK.test(value)) return { type: "spark_address", value };
  if (EVM.test(value)) return { type: "crosschain_address", value, family: "evm" };
  if (TRON.test(value)) return { type: "crosschain_address", value, family: "tron" };
  if (BITCOIN_BECH32.test(value) || BITCOIN_LEGACY.test(value)) {
    throw new UserError(
      "On-chain Bitcoin addresses aren't supported as payment destinations in v1. " +
        "Ask the recipient for a Lightning address (name@domain), a BOLT11 invoice, an LNURL or a Spark address.",
    );
  }
  if (SOLANA.test(value)) return { type: "crosschain_address", value, family: "solana" };
  throw new UserError(
    `Unrecognized destination "${value}". Expected a Lightning address (name@domain), a BOLT11 invoice (lnbc...), ` +
      "an LNURL (lnurl1...), a Spark address (spark1...), or a USDC/USDT address on an EVM chain, Solana or Tron.",
  );
}

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function bech32Polymod(values: number[]): number {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i]!;
  }
  return chk >>> 0;
}

/** The URL an LNURL (LUD-01: bech32, any length) encodes. Throws a UserError if it isn't a valid LNURL. */
export function lnurlToUrl(lnurl: string): URL {
  const s = lnurl.toLowerCase();
  const sep = s.lastIndexOf("1");
  const hrp = s.slice(0, sep);
  const values = [...s.slice(sep + 1)].map((c) => BECH32_CHARSET.indexOf(c));
  const expanded = [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31), ...values];
  if (hrp !== "lnurl" || values.length < 6 || values.includes(-1) || bech32Polymod(expanded) !== 1) {
    throw new UserError("That LNURL isn't valid (bad characters or checksum).");
  }
  let acc = 0;
  let bits = 0;
  const bytes: number[] = [];
  for (const v of values.slice(0, -6)) {
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  try {
    return new URL(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new UserError("That LNURL doesn't contain a valid URL.");
  }
}

const BOLT11_MULTIPLIER_BTC: Record<string, number> = { m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12 };

/** Amount encoded in a BOLT11 invoice's human-readable part, if any. */
export function bolt11AmountSats(invoice: string): number | undefined {
  const match = /^ln(?:bcrt|bc|tbs|tb)(\d+)([munp]?)1/i.exec(invoice);
  if (!match) return undefined;
  const [, digits, unit] = match;
  const btc = Number(digits) * (unit ? BOLT11_MULTIPLIER_BTC[unit.toLowerCase()]! : 1);
  return Math.round(btc * 1e8);
}
