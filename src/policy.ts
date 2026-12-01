import { LIMIT_CAPS, type LimitsRow } from "./db/index.js";
import { fmtSats } from "./units.js";

/**
 * What one wallet can send through Paycrest in any 24 hours, fees included, in
 * millionths of a USDT. No approval can raise it. The route also needs Self's
 * ID check (`ServiceDeps.paycrestIdentity`).
 */
export const PAYCREST_DAILY_CAP = 1_000_000_000n;

/**
 * Bills (airtime, data, TV and electricity): the least and most one purchase
 * costs, in whole Naira, and the most one wallet spends on them in any 24
 * hours, in kobo. ₦50,000 is the largest single purchase Cracked Studios told
 * FalconPay to expect (its KYB, 2026-11-28). A provider's own limits apply
 * within these. No approval can raise them.
 */
export const BILL_MIN_NAIRA = 50;
export const BILL_MAX_NAIRA = 50_000;
export const BILLS_DAILY_KOBO = 10_000_000n;

export interface PolicyInput {
  amountSats: number;
  feeSats: number;
  /** Sats already spent in the rolling 24h window. */
  spentLast24h: number;
  /** Destination is a saved payee the human approved to be paid without asking. */
  isApprovedPayee: boolean;
  limits: LimitsRow;
  /** How a reason writes amounts. Sats by default; a payment from a USDT balance reads its limits in dollars. */
  fmt?: (sats: number) => string;
}

export type PolicyDecision =
  | { allowed: false; reason: string }
  | { allowed: true; needsConfirmation: boolean; reason: string };

/**
 * Hard limits always apply. Human confirmation can only be skipped for
 * small payments (<= require_confirm_above) to payees the human approved:
 * the agent can save payees, so being saved alone earns no trust.
 */
export function evaluatePayment(input: PolicyInput): PolicyDecision {
  const { amountSats, feeSats, spentLast24h, isApprovedPayee, limits, fmt = fmtSats } = input;
  const total = amountSats + feeSats;
  // Comparisons with NaN, or a negative fee from a malformed provider
  // response, must never turn a hard spending limit into an allowance.
  if (!Number.isSafeInteger(amountSats) || amountSats <= 0 ||
      !Number.isSafeInteger(feeSats) || feeSats < 0 ||
      !Number.isSafeInteger(spentLast24h) || spentLast24h < 0 ||
      !Number.isSafeInteger(total) || !Number.isSafeInteger(spentLast24h + total) ||
      (Object.keys(LIMIT_CAPS) as Array<keyof LimitsRow>).some((key) =>
        !Number.isSafeInteger(limits[key]) || limits[key] < 0 || limits[key] > LIMIT_CAPS[key])) {
    return { allowed: false, reason: "blocked by policy: invalid payment amount, fee, or spending limits" };
  }
  if (amountSats > limits.per_tx_sats) {
    return {
      allowed: false,
      reason: `blocked by policy: ${fmt(amountSats)} is over the per-payment limit of ${fmt(limits.per_tx_sats)}`,
    };
  }
  if (spentLast24h + total > limits.daily_sats) {
    const left = Math.max(0, limits.daily_sats - spentLast24h);
    return {
      allowed: false,
      reason: `blocked by policy: daily limit is ${fmt(limits.daily_sats)}, ${fmt(left)} left today, this payment needs ${fmt(total)} including fees`,
    };
  }
  if (isApprovedPayee && amountSats <= limits.require_confirm_above_sats) {
    return { allowed: true, needsConfirmation: false, reason: "approved payee under the confirmation threshold" };
  }
  return {
    allowed: true,
    needsConfirmation: true,
    reason: isApprovedPayee
      ? `amount is above the auto-approve threshold of ${fmt(limits.require_confirm_above_sats)}`
      : "destination is not a payee the human approved for payments without asking",
  };
}

/** True if `next` allows anything that `current` doesn't. Loosening needs human approval. */
export function loosensLimits(current: LimitsRow, next: LimitsRow): boolean {
  return (
    next.per_tx_sats > current.per_tx_sats ||
    next.daily_sats > current.daily_sats ||
    next.require_confirm_above_sats > current.require_confirm_above_sats
  );
}
