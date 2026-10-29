import type { LimitsRow } from "./db/index.js";
import { fmtSats } from "./units.js";

export interface PolicyInput {
  amountSats: number;
  feeSats: number;
  /** Sats already spent in the rolling 24h window. */
  spentLast24h: number;
  /** Destination is in the user's saved payee book. */
  isSavedPayee: boolean;
  limits: LimitsRow;
}

export type PolicyDecision =
  | { allowed: false; reason: string }
  | { allowed: true; needsConfirmation: boolean; reason: string };

/**
 * Hard limits always apply. Human confirmation can only be skipped for
 * small payments (<= require_confirm_above) to saved payees.
 */
export function evaluatePayment(input: PolicyInput): PolicyDecision {
  const { amountSats, feeSats, spentLast24h, isSavedPayee, limits } = input;
  const total = amountSats + feeSats;
  if (amountSats > limits.per_tx_sats) {
    return {
      allowed: false,
      reason: `blocked by policy: ${fmtSats(amountSats)} is over the per-payment limit of ${fmtSats(limits.per_tx_sats)}`,
    };
  }
  if (spentLast24h + total > limits.daily_sats) {
    const left = Math.max(0, limits.daily_sats - spentLast24h);
    return {
      allowed: false,
      reason: `blocked by policy: daily limit is ${fmtSats(limits.daily_sats)}, ${fmtSats(left)} left today, this payment needs ${fmtSats(total)} including fees`,
    };
  }
  if (isSavedPayee && amountSats <= limits.require_confirm_above_sats) {
    return { allowed: true, needsConfirmation: false, reason: "saved payee under the confirmation threshold" };
  }
  return {
    allowed: true,
    needsConfirmation: true,
    reason: isSavedPayee
      ? `amount is above the auto-approve threshold of ${fmtSats(limits.require_confirm_above_sats)}`
      : "destination is not a saved payee",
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
