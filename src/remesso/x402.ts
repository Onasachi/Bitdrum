/**
 * Paying an x402 price on Celo from this wallet's USDT: a service answers
 * 402 with what it wants, the human approves that exact price, the wallet
 * signs an EIP-3009 transfer authorization for it, and the request is sent
 * again carrying it. The service's facilitator submits the transfer and pays
 * its gas. Speaks x402 v2 (PAYMENT-REQUIRED / PAYMENT-SIGNATURE) and v1
 * (body / X-PAYMENT), as Remesso's own services do.
 *
 * Everything in a 402 comes from the service, so only what Bitdrum can hold
 * it to is used: Celo, Tether's USDT at its own address, the "exact" scheme,
 * an amount within the human's maximum. The EIP-712 domain is Bitdrum's own,
 * never the one a 402 suggests.
 */
import { getAddress } from "ethers";
import { UserError } from "../errors.js";

export const CELO_CHAIN_ID = 42220;
const V2_NETWORK = `eip155:${CELO_CHAIN_ID}`;
/** Tether's USDT on Celo signs EIP-3009 under this domain (from Celo's facilitator's asset table, checked by Remesso on-chain). */
export const USDT_AUTH_DOMAIN = { name: "Tether USD", version: "1", chainId: CELO_CHAIN_ID } as const;
export const TRANSFER_WITH_AUTHORIZATION = [
  { name: "from", type: "address" },
  { name: "to", type: "address" },
  { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" },
  { name: "validBefore", type: "uint256" },
  { name: "nonce", type: "bytes32" },
];
/** Longest an authorization may stay usable, whatever the service asks. */
const MAX_TIMEOUT_SECS = 600;
export const X402_MAX_UNITS = 100_000_000n;

export interface X402Requirement {
  version: 1 | 2;
  /** As the service sent it: v2 echoes it back in the payment as `accepted`. */
  raw: Record<string, unknown>;
  payTo: string;
  units: bigint;
  timeoutSecs: number;
  /** v2's resource object, echoed back. */
  resource?: Record<string, unknown>;
  description?: string;
}

const b64decode = (s: string) => Buffer.from(s, "base64").toString("utf8");
export const b64encode = (s: string) => Buffer.from(s, "utf8").toString("base64");
const clean = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : undefined);

/** The Celo USDT entry of a 402, or why there isn't one Bitdrum can pay. */
export function pickRequirement(headers: { get(name: string): string | null }, body: string, usdt: string): X402Requirement {
  let envelope: Record<string, any> | undefined;
  let version: 1 | 2 = 1;
  const header = headers.get("payment-required");
  try {
    if (header) {
      envelope = JSON.parse(b64decode(header));
      version = 2;
    } else envelope = JSON.parse(body);
  } catch {
    throw new UserError("The service asked for payment, but its 402 couldn't be read.");
  }
  const accepts = Array.isArray(envelope?.accepts) ? (envelope!.accepts as Array<Record<string, any>>) : [];
  if (accepts.length === 0) throw new UserError("The service asked for payment without saying how.");
  const network = version === 2 ? V2_NETWORK : "celo";
  for (const a of accepts) {
    if (a?.scheme !== "exact" || a?.network !== network) continue;
    if (typeof a.asset !== "string" || getAddress(a.asset) !== getAddress(usdt)) continue;
    if (a.extra?.assetTransferMethod && a.extra.assetTransferMethod !== "eip3009") continue;
    const amount = version === 2 ? a.amount : a.maxAmountRequired;
    if (typeof amount !== "string" || !/^[1-9]\d{0,20}$/.test(amount)) continue;
    let payTo: string;
    try {
      payTo = getAddress(String(a.payTo));
    } catch {
      continue;
    }
    const timeout = Number.isSafeInteger(a.maxTimeoutSeconds) && a.maxTimeoutSeconds > 0 ? Math.min(a.maxTimeoutSeconds, MAX_TIMEOUT_SECS) : 60;
    const resource = version === 2 && envelope!.resource && typeof envelope!.resource === "object" ? (envelope!.resource as Record<string, unknown>) : undefined;
    const description = clean(version === 2 ? resource?.description : a.description, 200);
    return { version, raw: a, payTo, units: BigInt(amount), timeoutSecs: timeout, ...(resource ? { resource } : {}), ...(description ? { description } : {}) };
  }
  const offered = [...new Set(accepts.map((a) => `${clean(a?.network, 30) ?? "?"}`))].join(", ");
  throw new UserError(`The service doesn't take USDT on Celo for this (it offers: ${offered}). Bitdrum pays x402 prices in USDT on Celo only.`);
}

export interface Authorization {
  from: string;
  to: string;
  value: bigint;
  validAfter: number;
  validBefore: number;
  nonce: string;
}

/** The payment header for a signed authorization, in the version the service spoke. */
export function paymentHeader(req: X402Requirement, auth: Authorization, signature: string): { name: string; value: string } {
  const authorization = { from: auth.from, to: auth.to, value: auth.value.toString(), validAfter: auth.validAfter.toString(), validBefore: auth.validBefore.toString(), nonce: auth.nonce };
  if (req.version === 2) {
    const payload = { x402Version: 2, ...(req.resource ? { resource: req.resource } : {}), accepted: req.raw, payload: { signature, authorization } };
    return { name: "PAYMENT-SIGNATURE", value: b64encode(JSON.stringify(payload)) };
  }
  const payload = { x402Version: 1, scheme: "exact", network: "celo", payload: { signature, authorization } };
  return { name: "X-PAYMENT", value: b64encode(JSON.stringify(payload)) };
}

/** The settlement the service reports, if any: its transaction hash, still to be checked on-chain. */
export function settlementTx(headers: { get(name: string): string | null }): string | undefined {
  const raw = headers.get("payment-response") ?? headers.get("x-payment-response");
  if (!raw) return undefined;
  try {
    const tx = (JSON.parse(b64decode(raw)) as { transaction?: unknown }).transaction;
    return typeof tx === "string" && /^0x[0-9a-fA-F]{64}$/.test(tx) ? tx : undefined;
  } catch {
    return undefined;
  }
}

/** A service's answer, cut down to what an agent can safely read. */
export function responseText(body: string, contentType: string | null): string {
  const text = body.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  const cut = text.length > 8_000 ? `${text.slice(0, 8_000)}… (${text.length - 8_000} more characters)` : text;
  return /json|text|xml/.test(contentType ?? "text") ? cut : `(${contentType}, ${body.length} bytes)`;
}
