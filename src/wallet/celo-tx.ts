import { signAsync } from "@noble/secp256k1";
import { concat, decodeRlp, encodeRlp, getAddress, getBytes, hexlify, keccak256, recoverAddress, toBeArray, toBeHex } from "ethers";

/**
 * Celo's fee-currency transaction (CIP-64, type 0x7b), which pays gas in a
 * token through that token's adapter. ethers refuses this type, and WDK signs
 * through ethers, so it is encoded here and signed with the WDK account's key.
 *
 *   0x7b || rlp([chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit,
 *                to, value, data, accessList, feeCurrency, yParity, r, s])
 *
 * Fee fields are in the adapter's 18-decimal units.
 */
export const CIP64_TYPE = 0x7b;
const PREFIX = "0x7b";

export interface Cip64Tx {
  chainId: number;
  nonce: number;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  to: string;
  value: bigint;
  data: string;
  feeCurrency: string;
}

export interface Cip64Signature {
  yParity: number;
  r: bigint;
  s: bigint;
}

/** A signed CIP-64 transaction, read back. Field names and types match ethers' `Transaction`. */
export interface SignedCip64 extends Omit<Cip64Tx, "chainId"> {
  type: typeof CIP64_TYPE;
  chainId: bigint;
  gasPrice: null;
  from: string;
  hash: string;
}

/** RLP integers are minimal big-endian: zero is empty, with no leading zeros. */
const qty = (n: bigint | number) => hexlify(toBeArray(n));

const body = (t: Cip64Tx) => [qty(t.chainId), qty(t.nonce), qty(t.maxPriorityFeePerGas), qty(t.maxFeePerGas), qty(t.gasLimit), t.to, qty(t.value), t.data, [], t.feeCurrency];

/** The bytes the signature covers. */
export const cip64Unsigned = (t: Cip64Tx): string => concat([PREFIX, encodeRlp(body(t))]);

export const cip64Serialized = (t: Cip64Tx, sig: Cip64Signature): string => concat([PREFIX, encodeRlp([...body(t), qty(sig.yParity), qty(sig.r), qty(sig.s)])]);

/** Signs with the raw key bytes, which never become a string, the way WDK's own signer does. */
export async function signCip64(t: Cip64Tx, privateKey: Uint8Array): Promise<string> {
  const sig = await signAsync(getBytes(keccak256(cip64Unsigned(t))), privateKey, { lowS: true });
  return cip64Serialized(t, { yParity: sig.recovery!, r: sig.r, s: sig.s });
}

/** Decodes a signed transaction and recovers its sender from the signature. */
export function parseCip64(raw: string): SignedCip64 {
  if (!raw.startsWith(PREFIX)) throw new Error("Not a CIP-64 transaction.");
  const f = decodeRlp(`0x${raw.slice(PREFIX.length)}`);
  if (!Array.isArray(f) || f.length !== 13 || !Array.isArray(f[8]) || f[8].length !== 0 || f.some((x, i) => i !== 8 && typeof x !== "string")) {
    throw new Error("Malformed CIP-64 transaction.");
  }
  const [chainId, nonce, tip, maxFee, gasLimit, to, value, data, , feeCurrency, yParity, r, s] = f as string[];
  const num = (h: string) => (h === "0x" ? 0n : BigInt(h));
  const tx: Cip64Tx = {
    chainId: Number(num(chainId!)),
    nonce: Number(num(nonce!)),
    maxPriorityFeePerGas: num(tip!),
    maxFeePerGas: num(maxFee!),
    gasLimit: num(gasLimit!),
    to: getAddress(to!),
    value: num(value!),
    data: data!,
    feeCurrency: getAddress(feeCurrency!),
  };
  const from = recoverAddress(keccak256(cip64Unsigned(tx)), { r: toBeHex(num(r!), 32), s: toBeHex(num(s!), 32), yParity: Number(num(yParity!)) as 0 | 1 });
  return { ...tx, type: CIP64_TYPE, chainId: BigInt(tx.chainId), gasPrice: null, from, hash: keccak256(raw) };
}
