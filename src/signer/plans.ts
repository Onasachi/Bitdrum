/**
 * Turns what a human approves into what their page may sign (plan.ts). Each
 * builder takes the same approved copy the payment then runs from (audit H6),
 * so the page's caps are the terms the human saw. Server side only.
 */
import { gasToWei, usdtUnits } from "../wallet/evm.js";
import { usdtToUnits } from "../wallet/tron.js";
import { EVM_CHAINS } from "../wallet/evm-chains.js";
import { SWAP_VENUES, swapToken } from "../wallet/swap-pairs.js";
import type { BridgePlan, FeeChoice, NairaPayoutPlan, SwapPlan } from "../wallet/types.js";
import type { GasBudget, SignPlan, Spend } from "./plan.js";

const MINUTE = 60_000;
/** What a route's swap may buy above its quote, for the payout's cap: what a move delivers isn't known in advance. */
const ROUTE_PAYOUT_HEADROOM_BPS = 1_000n;

function chainOf(name: string) {
  const c = EVM_CHAINS[name];
  if (!c) throw new Error(`Bitdrum doesn't know the chain ${name}.`);
  return c;
}

/** A token's address on a chain: its USDT, or one of the chain's swap tokens. */
export function tokenOn(chain: string, symbol: string): string {
  if (symbol.trim().toUpperCase() === "USDT") return chainOf(chain).usdt;
  const venue = SWAP_VENUES[chain];
  const t = venue ? swapToken(venue, symbol) : undefined;
  if (!t) throw new Error(`Bitdrum doesn't know ${symbol} on ${chain}.`);
  return t.address;
}

const gas = (chain: string, feeIn: FeeChoice | undefined, maxUnits: bigint): GasBudget => ({ chainId: chainOf(chain).chainId, asset: feeIn === "usdt" ? "usdt" : "native", maxUnits: maxUnits.toString() });

/** Budgets on the same chain and fee asset add up into one. */
function mergeGas(list: GasBudget[]): GasBudget[] {
  const out = new Map<string, GasBudget>();
  for (const g of list) {
    const key = `${g.chainId}:${g.asset}`;
    const prev = out.get(key);
    out.set(key, prev ? { ...g, maxUnits: (BigInt(prev.maxUnits) + BigInt(g.maxUnits)).toString() } : g);
  }
  return [...out.values()];
}

const plan = (id: string, ttlMs: number, now: number, p: Partial<Omit<SignPlan, "id" | "expiresAt">>): SignPlan => ({
  id,
  expiresAt: now + ttlMs,
  spends: p.spends ?? [],
  swaps: p.swaps ?? [],
  gas: mergeGas(p.gas ?? []),
  tron: p.tron ?? [],
  proofs: p.proofs ?? false,
});

/**
 * A USDT payment from the wallet's EVM balance to an address the human saw.
 * The caps are exactly what the payment is rebuilt to at send time: the
 * amount in USDT units (`usdtUnits`), and the approved fee as `gasToWei`.
 */
export function evmPayoutSignPlan(id: string, q: { chain: string; recipient: string; amount: number; maxFee: number; feeAsset: string }, now = Date.now()): SignPlan {
  const c = chainOf(q.chain);
  return plan(id, 15 * MINUTE, now, {
    spends: [{ chainId: c.chainId, token: c.usdt, to: { address: q.recipient }, maxUnits: usdtUnits(q.amount, c.decimals).toString() }],
    gas: [gas(q.chain, q.feeAsset.trim().toUpperCase() === "USDT" ? "usdt" : "native", gasToWei(q.maxFee))],
  });
}

/**
 * A Tron USDT payment through GasFree to an address the human saw. The caps
 * are what the send uses: the amount in 6-decimal units and the approved fee
 * (a re-quote that rose above it is refused before anything is signed).
 */
export function tronPayoutSignPlan(id: string, q: { recipient: string; amount: number; maxFee: number }, now = Date.now()): SignPlan {
  return plan(id, 15 * MINUTE, now, { tron: [{ to: q.recipient, maxUnits: usdtToUnits(q.amount).toString(), maxFeeUnits: BigInt(Math.round(q.maxFee * 1e6)).toString() }] });
}

/** A swap inside the wallet: the approval to the venue, then the swap itself. */
export function swapSignPlan(id: string, p: SwapPlan, now = Date.now()): SignPlan {
  return plan(id, 15 * MINUTE, now, {
    swaps: [{ chainId: chainOf(p.chain).chainId, venue: p.venue ?? "textile", sell: tokenOn(p.chain, p.sell), buy: tokenOn(p.chain, p.buy), maxSell: p.sellUnits.toString(), minBuy: p.minBuyUnits.toString() }],
    gas: [gas(p.chain, p.feeIn, p.maxFee)],
  });
}

/** A move of the wallet's own USDT through Layerswap: one tagged deposit to its pinned address. */
export function bridgeSignPlan(id: string, p: BridgePlan, now = Date.now()): SignPlan {
  const from = chainOf(p.from);
  return plan(id, 30 * MINUTE, now, {
    spends: [{ chainId: from.chainId, token: from.usdt, to: { partner: "layerswap" }, maxUnits: p.sendUnits.toString() }],
    gas: [gas(p.from, p.feeIn, p.maxFee)],
  });
}

/**
 * A Naira payout. Busha: cNGN on `chain` to Busha's deposit address, then
 * Bitdrum's fee; Textile's control proofs are part of booking and status.
 * Paycrest: one USDT deposit to the order's address, its fees included.
 */
export function nairaSignPlan(id: string, p: NairaPayoutPlan, provider: "busha" | "paycrest", chain: string, now = Date.now()): SignPlan {
  if (provider === "paycrest") {
    const name = p.chain ?? chain;
    const c = chainOf(name);
    return plan(id, 30 * MINUTE, now, {
      spends: [{ chainId: c.chainId, token: c.usdt, to: { partner: "paycrest" }, maxUnits: (p.totalUnits ?? p.sendUnits).toString() }],
      gas: [gas(name, p.feeIn, p.maxFee)],
    });
  }
  const chainId = chainOf(chain).chainId;
  const cngn = tokenOn(chain, "cNGN");
  const spends: Spend[] = [{ chainId, token: cngn, to: { partner: "busha" }, maxUnits: p.sendUnits.toString() }];
  if (p.feeUnits > 0n) spends.push({ chainId, token: cngn, to: { partner: "bitdrum-fee" }, maxUnits: p.feeUnits.toString() });
  // `maxFee` is per transaction: the payout and the fee are one each.
  return plan(id, 60 * MINUTE, now, { spends, gas: [gas(chain, "native", p.maxFee * BigInt(spends.length))], proofs: true });
}

/** The one-approval route's terms, as the payout row carries them. */
export interface RouteSignTerms {
  /** From Celo: the deposit to Layerswap. */
  move?: { sendUnits: bigint; maxFee: bigint; feeIn: FeeChoice };
  /** On BNB Smart Chain: BSC USDT for cNGN through Textile. */
  swap: { sellUnits: bigint; buyUnits: bigint; minBuyUnits: bigint; maxFee: bigint };
  /** The most one cNGN transfer may cost in BNB (the payout, then the fee). */
  payoutMaxFee: bigint;
  /** The most Bitdrum's fee can be, in cNGN units: its ceiling. */
  feeMaxUnits: bigint;
}

/**
 * The one-approval route: the move (from Celo), the swap of what arrives, the
 * payout of what it buys, and Bitdrum's fee. What a move delivers and a swap
 * buys aren't known in advance, so the swap's floor scales with what is sold
 * (verify.ts) and the payout is capped a tenth above the quoted cNGN.
 */
export function routeSignPlan(id: string, t: RouteSignTerms, now = Date.now()): SignPlan {
  const bsc = chainOf("bsc");
  const cngn = tokenOn("bsc", "cNGN");
  const spends: Spend[] = [];
  const budgets: GasBudget[] = [];
  if (t.move) {
    const celo = chainOf("celo");
    spends.push({ chainId: celo.chainId, token: celo.usdt, to: { partner: "layerswap" }, maxUnits: t.move.sendUnits.toString() });
    budgets.push(gas("celo", t.move.feeIn, t.move.maxFee));
  }
  const payoutCap = t.swap.buyUnits + (t.swap.buyUnits * ROUTE_PAYOUT_HEADROOM_BPS) / 10_000n;
  spends.push({ chainId: bsc.chainId, token: cngn, to: { partner: "busha" }, maxUnits: payoutCap.toString() });
  if (t.feeMaxUnits > 0n) spends.push({ chainId: bsc.chainId, token: cngn, to: { partner: "bitdrum-fee" }, maxUnits: t.feeMaxUnits.toString() });
  budgets.push(gas("bsc", "native", t.swap.maxFee + t.payoutMaxFee * 2n));
  return plan(id, 60 * MINUTE, now, {
    spends,
    swaps: [{ chainId: bsc.chainId, venue: "textile", sell: bsc.usdt, buy: cngn, maxSell: t.swap.sellUnits.toString(), minBuy: t.swap.minBuyUnits.toString() }],
    gas: budgets,
    proofs: true,
  });
}

/** BNB Bitdrum sends a wallet on BNB Smart Chain before the rest, and the USDT it's paid back with. */
export interface BnbPayback {
  /** Bitdrum's BNB account, which the pay-back goes to. */
  to: string;
  /** The USDT pay-back, in BNB Smart Chain's 18-decimal units. */
  units: bigint;
  /** The BNB sent, in wei: the pay-back's own fee comes out of it. */
  wei: bigint;
}

/**
 * The same plan, also letting the page sign the one USDT pay-back for
 * Bitdrum's BNB: exactly to Bitdrum's BNB account, at most the quoted USDT,
 * its fee within the BNB that arrived for it.
 */
export function withBnbPayback(p: SignPlan | undefined, g: BnbPayback | undefined): SignPlan | undefined {
  if (!p || !g) return p;
  const bsc = chainOf("bsc");
  return {
    ...p,
    spends: [...p.spends, { chainId: bsc.chainId, token: bsc.usdt, to: { address: g.to }, maxUnits: g.units.toString() }],
    gas: mergeGas([...p.gas, gas("bsc", "native", g.wei)]),
  };
}
