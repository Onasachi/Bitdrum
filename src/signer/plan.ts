/**
 * What one passkey approval lets the page sign. The server builds a plan from
 * the terms the human approves; the page shows it, keeps it in memory, and
 * checks every later signing request against it (verify.ts), refusing
 * anything outside it. Amounts are decimal strings so a plan crosses JSON
 * unchanged.
 *
 * A plan caps what can leave the wallet, per chain, token and recipient, plus
 * the network fees. Where a partner's API names the deposit address (Busha,
 * Paycrest, Bitdrum's fee address), the page can't know it in advance, so it
 * takes the address from the server and still holds the amount to the cap.
 * Layerswap's address is pinned, so the page checks it.
 */

/** A partner whose deposit address the page takes from the server. */
export type PartnerRole = "layerswap" | "busha" | "paycrest" | "bitdrum-fee";

export interface Spend {
  /** EVM chain id. */
  chainId: number;
  /** A token the page pins for that chain: anything else is refused. */
  token: string;
  /** An exact address the human saw, or a partner's deposit address. */
  to: { address: string } | { partner: PartnerRole };
  /** The most this plan pays this recipient in this token, in base units. */
  maxUnits: string;
}

export interface SwapAllowance {
  chainId: number;
  venue: "textile" | "uniswap";
  /** Token addresses, both pinned for the chain. */
  sell: string;
  buy: string;
  /** The most that may leave the wallet, the venue's fee included. */
  maxSell: string;
  /** The least the wallet must receive. */
  minBuy: string;
}

/** The most this plan may pay in network fees on one chain, in 18-decimal units of what pays them. */
export interface GasBudget {
  chainId: number;
  asset: "native" | "usdt";
  maxUnits: string;
}

/** A Tron USDT payment through GasFree, in 6-decimal units. */
export interface TronSpend {
  to: string;
  maxUnits: string;
  maxFeeUnits: string;
}

export interface SignPlan {
  /** The payment, swap, move or payout this approval is for. */
  id: string;
  /** Unix ms. After this the page signs nothing more for the plan. */
  expiresAt: number;
  spends: Spend[];
  swaps: SwapAllowance[];
  gas: GasBudget[];
  tron: TronSpend[];
  /** Textile's control proofs move nothing; true lets the page sign them while this plan is open. */
  proofs: boolean;
}
