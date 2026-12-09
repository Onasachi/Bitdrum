/**
 * Swaps on Solana through Jupiter, held to CoinGecko's market price.
 *
 * Quote: the best Jupiter route, refused when it pays more than 2% under what
 * CoinGecko's prices say the same amount is worth; for a token being bought,
 * the token check (check.ts) too. The human approves the amount sold, the
 * least they get (the quote less 1%) and the most the network fee costs.
 *
 * Run: a fresh route, held to that minimum; the transaction Jupiter builds is
 * checked instruction by instruction (verify.ts), then simulated on-chain so
 * its effect on this wallet's balances is seen before anything is signed.
 * Only then is it signed, sent and followed until it lands or expires.
 */
import { UserError } from "../errors.js";
import { fmtToken } from "../units.js";
import { SolanaTokens, type SolanaToken, type TokenCheck } from "./check.js";
import type { SolanaTokenData } from "./coingecko.js";
import type { Jupiter, JupiterQuote } from "./jupiter.js";
import { tokenAccountAmount, type SolanaChain } from "./rpc.js";
import { WSOL_MINT, associatedTokenAddress, lookupTableAddresses, parseTransaction, transactionId, writableAccounts } from "./tx.js";
import { checkSwapTransaction, UnsafeSolanaTransaction, type SwapSide } from "./verify.js";
import { SolanaSends } from "./send.js";

/** Jupiter's price may be at most this far under CoinGecko's. */
export const MARKET_GAP_BPS = 200n;
/** The approved minimum sits this far under the quote, for the price to move while the human approves. */
export const FLOOR_BPS = 100n;
/** The slippage Jupiter's own route allows, under its fresh quote at run time. */
const ROUTE_SLIPPAGE_BPS = 50;
/** The priority fee cap: 0.0001 SOL. */
export const MAX_PRIORITY_LAMPORTS = 100_000n;
/** Solana's fee per signature. */
export const BASE_FEE_LAMPORTS = 5_000n;
/** A token account's size, which sets the rent to open one. */
const TOKEN_ACCOUNT_BYTES = 165;
/** Blocks a transaction stays valid after its blockhash, with margin: Solana allows 150. */
const MAX_BLOCKHASH_AGE = 300;
/** Token accounts watched while simulating: every other one must come out unchanged. */
const MAX_WATCHED = 40;
/** How long a sent swap is followed before its blockhash is checked for expiry. */
const POLL_MS = 2_000;
const FOLLOW_FOR_MS = 120_000;

export interface SolanaSigner {
  readonly address: string;
  sign(tx: Uint8Array): Promise<Uint8Array>;
}

export interface SolanaSwapInput {
  sell: string;
  buy: string;
  /** In whole units of the sold token. */
  amount: number;
}

export interface SolanaSwapQuote {
  sell: SolanaToken;
  buy: SolanaToken;
  sellUnits: bigint;
  buyUnits: bigint;
  minBuyUnits: bigint;
  /** What CoinGecko's prices say the same amount is worth, in the bought token's units. */
  marketBuyUnits: bigint;
  /** How far Jupiter's price is under the market's, in basis points (negative: above it). */
  gapBps: number;
  venues: string[];
  /** The most the network fee may cost: the signature fee plus the priority fee cap, in lamports. */
  maxFeeLamports: bigint;
  /** Rent to open this wallet's account for the bought token, when it has none yet, in lamports. */
  rentLamports: bigint;
  /** The bought token's check. Absent when buying SOL. */
  check?: TokenCheck;
  /** Prices CoinGecko gave, in USD. */
  prices: { sell: number; buy: number };
  source: string;
}

/** A quote the wallet can't run yet: the price now, and what's missing. */
export class SolanaSwapNotReady extends Error {
  constructor(
    readonly quote: SolanaSwapQuote,
    readonly missing: { token?: bigint; sol?: bigint },
    readonly address: string,
  ) {
    super("This wallet doesn't hold enough for this swap yet.");
    this.name = "SolanaSwapNotReady";
  }
}

/** What the human approved, as stored. */
export interface SolanaSwapPlan {
  sellMint: string;
  buyMint: string;
  sellUnits: bigint;
  minBuyUnits: bigint;
  maxFeeLamports: bigint;
  rentLamports: bigint;
}

export interface SolanaSwapProgress {
  status?: "swapping" | "completed" | "failed";
  signature?: string;
  last_valid_block_height?: number;
  sold_units?: string;
  bought_units?: string;
  /** Lamports: the transaction's fee. */
  fee_paid?: string;
  /** Lamports: rent for accounts it opened. */
  rent_paid?: string;
  error?: string;
}

export interface SolanaHolding {
  mint: string;
  symbol: string;
  amount: bigint;
  decimals: number;
  usd?: number;
}

export interface SolanaBalance {
  address: string;
  lamports: bigint;
  solUsd?: number;
  tokens: SolanaHolding[];
}

const toUnits = (amount: number, decimals: number): bigint => {
  if (!Number.isFinite(amount) || amount <= 0) throw new UserError("The amount must be more than zero.");
  if (amount >= 1e15) throw new UserError("That amount is too large to swap.");
  const [whole, frac = ""] = amount.toFixed(Math.min(decimals, 20)).split(".");
  const units = BigInt(whole! + frac.padEnd(decimals, "0").slice(0, decimals));
  if (units === 0n) throw new UserError(`That's less than the smallest amount of this token (${decimals} decimals).`);
  return units;
};

const sideOfToken = (t: SolanaToken): SwapSide => ({ mint: t.native ? WSOL_MINT : t.mint, native: t.native, program: t.program });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const gapBpsOf = (got: bigint, market: bigint) => (market === 0n ? 0 : Number(((market - got) * 10_000n) / market));

export class SolanaSwaps {
  readonly tokens: SolanaTokens;
  /** Sends SOL or tokens from this same address to someone else's. */
  readonly sends: SolanaSends;
  private rent?: { account: bigint; wallet: bigint };

  constructor(
    private readonly deps: {
      signer: SolanaSigner;
      rpc: SolanaChain;
      jupiter: Pick<Jupiter, "quote" | "swapTransaction">;
      gecko: SolanaTokenData;
      log?: (msg: string) => void;
      /** Tests: how long to wait between status checks. */
      pollMs?: number;
    },
  ) {
    this.tokens = new SolanaTokens(deps.rpc, deps.gecko);
    this.sends = new SolanaSends({ signer: deps.signer, rpc: deps.rpc, tokens: this.tokens, ...(deps.log ? { log: deps.log } : {}), ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}) });
  }

  get address(): string {
    return this.deps.signer.address;
  }

  /** This wallet's account for a token: its associated token account, or for SOL its wrapped-SOL one. */
  accountFor(t: SolanaToken): string {
    return associatedTokenAddress(this.address, t.native ? WSOL_MINT : t.mint, t.program);
  }

  async quote(input: SolanaSwapInput): Promise<SolanaSwapQuote> {
    const [sell, buy] = await Promise.all([this.tokens.resolve(input.sell), this.tokens.resolve(input.buy)]);
    if (sell.mint === buy.mint) throw new UserError("That sells and buys the same token.");
    const sellUnits = toUnits(input.amount, sell.decimals);
    const [check, sellCheck, route, prices, rent, [buyAccountExists, wsolExists], lamports, held] = await Promise.all([
      buy.native ? Promise.resolve(undefined) : this.tokens.check(buy),
      sell.known ? Promise.resolve(undefined) : this.tokens.check(sell),
      this.route(sell, buy, sellUnits),
      this.deps.gecko.prices([sell.mint, buy.mint]),
      this.rents(),
      this.deps.rpc.exist([this.accountFor(buy), associatedTokenAddress(this.address, WSOL_MINT)]),
      this.deps.rpc.balance(this.address),
      sell.native ? Promise.resolve(0n) : this.held(sell),
    ]);
    // Named by the check where the token has no known symbol.
    const buyNamed = check ? check.token : buy;
    if (check?.verdict === "refused") throw new UserError(`Bitdrum won't buy ${buyNamed.symbol} (${buy.mint}): ${check.refusals.join(" ")} Nothing was swapped.`);
    const sellNamed = sellCheck ? sellCheck.token : sell;
    const priceSell = prices[sell.mint];
    const priceBuy = prices[buy.mint];
    if (priceSell === undefined || priceBuy === undefined) {
      throw new UserError(`CoinGecko has no price for ${priceSell === undefined ? sellNamed.symbol : buyNamed.symbol} right now, so Bitdrum can't check this swap's price. Nothing was swapped.`);
    }
    const marketBuyUnits = marketUnits(sellUnits, sell.decimals, priceSell, buy.decimals, priceBuy);
    const gap = gapBpsOf(route.outAmount, marketBuyUnits);
    if (route.outAmount * 10_000n < marketBuyUnits * (10_000n - MARKET_GAP_BPS)) {
      throw new UserError(
        `Jupiter's best price pays ${(gap / 100).toFixed(1)}% less than CoinGecko's market price for ${buyNamed.symbol} (about ${fmtToken(marketBuyUnits, buy.decimals)} for this amount). ` +
          `Bitdrum allows at most ${Number(MARKET_GAP_BPS) / 100}%, so it won't swap at this price. Nothing was swapped.`,
      );
    }
    const quote: SolanaSwapQuote = {
      sell: sellNamed,
      buy: buyNamed,
      sellUnits,
      buyUnits: route.outAmount,
      minBuyUnits: (route.outAmount * (10_000n - FLOOR_BPS)) / 10_000n,
      marketBuyUnits,
      gapBps: gap,
      venues: route.venues,
      maxFeeLamports: BASE_FEE_LAMPORTS + MAX_PRIORITY_LAMPORTS,
      rentLamports: !buy.native && !buyAccountExists ? rent.account : 0n,
      ...(check ? { check } : {}),
      prices: { sell: priceSell, buy: priceBuy },
      source: this.deps.gecko.source,
    };
    // SOL this needs: what's sold, the fees, rent for a new account, rent for the wrapped-SOL account
    // while the swap runs (refunded inside it), and what keeps this wallet open afterwards.
    const wrapRent = (sell.native || buy.native) && !wsolExists ? rent.account : 0n;
    const needSol = (sell.native ? sellUnits : 0n) + quote.maxFeeLamports + quote.rentLamports + wrapRent + rent.wallet;
    const missingSol = needSol > lamports ? needSol - lamports : 0n;
    const missingToken = !sell.native && held < sellUnits ? sellUnits - held : 0n;
    if (missingSol > 0n || missingToken > 0n) {
      throw new SolanaSwapNotReady(quote, { ...(missingToken > 0n ? { token: missingToken } : {}), ...(missingSol > 0n ? { sol: missingSol } : {}) }, this.address);
    }
    return quote;
  }

  /** Runs an approved swap. Notes the signature before it's sent, so an interrupted run can still be settled. */
  async execute(plan: SolanaSwapPlan, note: (p: SolanaSwapProgress) => void): Promise<SolanaSwapProgress> {
    const [sell, buy] = await Promise.all([this.tokens.resolve(plan.sellMint), this.tokens.resolve(plan.buyMint)]);
    if (!buy.native) {
      const check = await this.tokens.check(buy);
      if (check.verdict === "refused") throw new UserError(`Since the quote, ${check.token.symbol} no longer passes Bitdrum's check: ${check.refusals.join(" ")} Nothing was swapped.`);
    }
    // Held to the approved minimum, and to the market now.
    const prices = await this.deps.gecko.prices([sell.mint, buy.mint]);
    const route = await this.routeAtLeast(sell, buy, plan);
    if (prices[sell.mint] !== undefined && prices[buy.mint] !== undefined) {
      const market = marketUnits(plan.sellUnits, sell.decimals, prices[sell.mint]!, buy.decimals, prices[buy.mint]!);
      if (route.outAmount * 10_000n < market * (10_000n - MARKET_GAP_BPS)) {
        throw new UserError(`Jupiter's price now pays ${(gapBpsOf(route.outAmount, market) / 100).toFixed(1)}% under CoinGecko's market price, more than the ${Number(MARKET_GAP_BPS) / 100}% Bitdrum allows. Nothing was swapped. Quote again.`);
      }
    } else throw new UserError("CoinGecko has no price for one of these tokens right now, so Bitdrum can't check this swap. Nothing was swapped. Try again in a minute.");

    const built = await this.deps.jupiter.swapTransaction(route, this.address, Number(MAX_PRIORITY_LAMPORTS));
    const terms = { owner: this.address, sell: sideOfToken(sell), buy: sideOfToken(buy), sellUnits: plan.sellUnits, minBuyUnits: plan.minBuyUnits, maxPriorityLamports: MAX_PRIORITY_LAMPORTS };
    let checked;
    try {
      checked = checkSwapTransaction(built.transaction, terms);
    } catch (err) {
      if (err instanceof UnsafeSolanaTransaction) throw new UserError(err.message);
      throw err;
    }
    await this.simulate(built.transaction, sell, buy, plan, checked.priorityLamports);

    // A blockhash lasts about 150 blocks: Jupiter's word on its expiry is held to that, so a swap can't stay open for ever.
    const lastValid = Math.min(built.lastValidBlockHeight, (await this.deps.rpc.blockHeight()) + MAX_BLOCKHASH_AGE);
    const signed = await this.deps.signer.sign(built.transaction);
    const signature = transactionId(signed);
    note({ status: "swapping", signature, last_valid_block_height: lastValid });
    return this.follow(signed, signature, lastValid, sell, buy, plan);
  }

  /** Where a swap stands from its signature. Undefined: it may still land, or was never sent. */
  async settle(plan: SolanaSwapPlan, signature: string | null, lastValidBlockHeight: number | null): Promise<SolanaSwapProgress | undefined> {
    if (!signature) return undefined;
    const [status] = await this.deps.rpc.statuses([signature]);
    if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) {
      const [sell, buy] = await Promise.all([this.tokens.resolve(plan.sellMint), this.tokens.resolve(plan.buyMint)]);
      return this.outcome(signature, sell, buy, plan);
    }
    if (status) return undefined;
    if (lastValidBlockHeight !== null && (await this.deps.rpc.blockHeight()) > lastValidBlockHeight) {
      return { status: "failed", error: "It expired before it landed on Solana, so your tokens didn't move." };
    }
    return undefined;
  }

  async balance(): Promise<SolanaBalance> {
    const [lamports, accounts] = await Promise.all([this.deps.rpc.balance(this.address), this.deps.rpc.tokenBalances(this.address)]);
    const held = new Map<string, { amount: bigint; decimals: number }>();
    for (const a of accounts) {
      if (a.amount === 0n || a.mint === WSOL_MINT) continue;
      const seen = held.get(a.mint);
      held.set(a.mint, { amount: (seen?.amount ?? 0n) + a.amount, decimals: a.decimals });
    }
    const prices = await this.deps.gecko.prices([WSOL_MINT, ...held.keys()]).catch(() => ({}) as Record<string, number>);
    const tokens: SolanaHolding[] = [];
    for (const [mint, h] of held) {
      const symbol = (await this.tokens.resolve(mint).then((t) => t.symbol).catch(() => "")) || (await this.symbolOf(mint));
      const price = prices[mint];
      tokens.push({ mint, symbol, amount: h.amount, decimals: h.decimals, ...(price !== undefined ? { usd: (Number(h.amount) / 10 ** h.decimals) * price } : {}) });
    }
    tokens.sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));
    const solPrice = prices[WSOL_MINT];
    return { address: this.address, lamports, ...(solPrice !== undefined ? { solUsd: (Number(lamports) / 1e9) * solPrice } : {}), tokens };
  }

  private readonly symbols = new Map<string, string>();
  private async symbolOf(mint: string): Promise<string> {
    const cached = this.symbols.get(mint);
    if (cached !== undefined) return cached;
    const symbol = (await this.deps.gecko.token(mint).catch(() => undefined))?.symbol || `${mint.slice(0, 4)}…${mint.slice(-4)}`;
    this.symbols.set(mint, symbol);
    return symbol;
  }

  private async held(t: SolanaToken): Promise<bigint> {
    const a = await this.deps.rpc.account(this.accountFor(t));
    return a ? tokenAccountAmount(a.data) : 0n;
  }

  private async rents(): Promise<{ account: bigint; wallet: bigint }> {
    if (!this.rent) {
      const [account, wallet] = await Promise.all([this.deps.rpc.rentExempt(TOKEN_ACCOUNT_BYTES), this.deps.rpc.rentExempt(0)]);
      this.rent = { account, wallet };
    }
    return this.rent;
  }

  private async route(sell: SolanaToken, buy: SolanaToken, sellUnits: bigint, slippageBps = ROUTE_SLIPPAGE_BPS): Promise<JupiterQuote> {
    try {
      return await this.deps.jupiter.quote({ inputMint: sell.native ? WSOL_MINT : sell.mint, outputMint: buy.native ? WSOL_MINT : buy.mint, amount: sellUnits, slippageBps });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "NO_ROUTES_FOUND" || code === "COULD_NOT_FIND_ANY_ROUTE" || code === "TOKEN_NOT_TRADABLE") {
        throw new UserError(`Jupiter has no route from ${sell.symbol || sell.mint} to ${buy.symbol || buy.mint} right now. Nothing was swapped.`);
      }
      throw new UserError(`Jupiter couldn't price this swap right now (${err instanceof Error ? err.message : String(err)}). Nothing was swapped. Try again in a minute.`);
    }
  }

  /** A fresh route whose own on-chain minimum is at least the approved one. */
  private async routeAtLeast(sell: SolanaToken, buy: SolanaToken, plan: SolanaSwapPlan): Promise<JupiterQuote> {
    const first = await this.route(sell, buy, plan.sellUnits);
    const floorOf = (q: JupiterQuote) => (q.outAmount * BigInt(10_000 - q.slippageBps)) / 10_000n;
    if (floorOf(first) >= plan.minBuyUnits) return first;
    if (first.outAmount <= plan.minBuyUnits) {
      throw new UserError(`The price moved since the quote: Jupiter now pays about ${fmtToken(first.outAmount, buy.decimals)}, under the minimum of ${fmtToken(plan.minBuyUnits, buy.decimals)} you approved. Nothing was swapped. Quote again.`);
    }
    // Close to the minimum: ask for a route whose slippage stops exactly at it.
    const bps = Number(((first.outAmount - plan.minBuyUnits) * 10_000n) / first.outAmount);
    const tight = await this.route(sell, buy, plan.sellUnits, Math.max(1, bps));
    if (floorOf(tight) < plan.minBuyUnits) throw new UserError("The price is moving too fast to hold the minimum you approved. Nothing was swapped. Quote again.");
    return tight;
  }

  /** Runs the transaction against the chain as it is now and checks what it would do to this wallet. */
  private async simulate(tx: Uint8Array, sell: SolanaToken, buy: SolanaToken, plan: SolanaSwapPlan, priority: bigint): Promise<void> {
    const swapped = [...(sell.native ? [] : [this.accountFor(sell)]), ...(buy.native ? [] : [this.accountFor(buy)])];
    const watch = [this.address, ...swapped];
    const before = await Promise.all(watch.map((a, i) => (i === 0 ? this.deps.rpc.balance(a) : this.deps.rpc.account(a).then((x) => (x ? tokenAccountAmount(x.data) : 0n)))));
    // Any other token account of this wallet that the transaction may write to must come out of it exactly as it went in.
    // (Simulation reports only accounts the transaction lists, and it can't change any other.)
    const writable = new Set(await this.writable(tx));
    const others = (await this.deps.rpc.tokenBalances(this.address)).filter((t) => !swapped.includes(t.account) && writable.has(t.account)).slice(0, MAX_WATCHED);
    const sim = await this.deps.rpc.simulate(tx, [...watch, ...others.map((t) => t.account)]);
    if (sim.err) {
      const slipped = sim.logs.some((l) => /SlippageToleranceExceeded|0x1771/.test(l));
      throw new UserError(slipped ? "The price moved below your minimum just now. Nothing was swapped. Quote again." : `Solana says this swap would fail right now (${JSON.stringify(sim.err)}). Nothing was swapped.`);
    }
    const after = sim.accounts.slice(0, watch.length).map((a, i) => (i === 0 ? (a?.lamports ?? 0n) : a ? tokenAccountAmount(a.data) : 0n));
    others.forEach((t, k) => {
      const a = sim.accounts[watch.length + k];
      if (!a || tokenAccountAmount(a.data) !== t.amount) throw new UserError("Simulating the swap showed it touching another token in your wallet. Nothing was signed or swapped.");
    });
    const fees = BASE_FEE_LAMPORTS + priority + plan.rentLamports;
    const solBefore = before[0] as bigint;
    const solAfter = after[0]!;
    let i = 1;
    if (!sell.native) {
      if ((before[i] as bigint) - after[i]! !== plan.sellUnits) throw new UserError("Simulating the swap showed a different amount leaving your wallet than you approved. Nothing was signed or swapped.");
      i++;
    } else if (solBefore - solAfter > plan.sellUnits + fees) throw new UserError("Simulating the swap showed more SOL leaving your wallet than you approved. Nothing was signed or swapped.");
    if (!sell.native && !buy.native && solBefore - solAfter > fees) throw new UserError("Simulating the swap showed more SOL leaving your wallet than its fees. Nothing was signed or swapped.");
    if (!buy.native) {
      if (after[i]! - (before[i] as bigint) < plan.minBuyUnits) throw new UserError("Simulating the swap showed less arriving than the minimum you approved. Nothing was signed or swapped.");
    } else if (solAfter + fees < solBefore + plan.minBuyUnits) throw new UserError("Simulating the swap showed less SOL arriving than the minimum you approved. Nothing was signed or swapped.");
  }

  /** Every account the transaction may change, with its lookup tables read from the chain. */
  private async writable(tx: Uint8Array): Promise<string[]> {
    const m = parseTransaction(tx).message;
    const tables = new Map<string, string[]>();
    await Promise.all(
      m.lookups.map(async (l) => {
        const a = await this.deps.rpc.account(l.table);
        if (!a) throw new UserError("A lookup table Jupiter's transaction uses doesn't exist. Nothing was signed or swapped.");
        tables.set(l.table, lookupTableAddresses(a.data));
      }),
    );
    return writableAccounts(m, tables);
  }

  /** Sends until the transaction lands or its blockhash expires, re-sending every few seconds as Solana expects. */
  private async follow(signed: Uint8Array, signature: string, lastValidBlockHeight: number, sell: SolanaToken, buy: SolanaToken, plan: SolanaSwapPlan): Promise<SolanaSwapProgress> {
    const pollMs = this.deps.pollMs ?? POLL_MS;
    const started = Date.now();
    for (let round = 0; Date.now() - started < FOLLOW_FOR_MS; round++) {
      if (round % 2 === 0) await this.deps.rpc.send(signed).catch((err) => this.deps.log?.(`solana swap ${signature}: re-send failed: ${err instanceof Error ? err.message : String(err)}`));
      await sleep(pollMs);
      const [status] = await this.deps.rpc.statuses([signature]).catch(() => [null]);
      if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) return this.outcome(signature, sell, buy, plan);
      if (!status && round % 5 === 4 && (await this.deps.rpc.blockHeight().catch(() => 0)) > lastValidBlockHeight) {
        // One last look, then it can no longer land.
        const [late] = await this.deps.rpc.statuses([signature]).catch(() => [null]);
        if (late) continue;
        return { status: "failed", error: "It expired before it landed on Solana, so your tokens didn't move." };
      }
    }
    // Still unknown: swap_status settles it from the signature.
    return { status: "swapping" };
  }

  /** What a landed swap did, from the chain's record of it. */
  private async outcome(signature: string, sell: SolanaToken, buy: SolanaToken, plan: SolanaSwapPlan): Promise<SolanaSwapProgress> {
    let landed;
    for (let attempt = 0; attempt < 5 && !landed; attempt++) {
      landed = await this.deps.rpc.landed(signature, this.address).catch(() => undefined);
      if (!landed) await sleep(this.deps.pollMs ?? POLL_MS);
    }
    if (!landed) return { status: "swapping" };
    if (landed.err) {
      return { status: "failed", fee_paid: landed.fee.toString(), error: `The swap failed on Solana (${JSON.stringify(landed.err)}), so your tokens didn't move. Its network fee was still paid.` };
    }
    const delta = (mint: string) => (landed.tokensAfter.get(mint) ?? 0n) - (landed.tokensBefore.get(mint) ?? 0n);
    const solDelta = landed.solAfter - landed.solBefore;
    const rent = plan.rentLamports > 0n && (landed.tokensBefore.get(buy.mint) === undefined) && landed.tokensAfter.has(buy.mint) ? plan.rentLamports : 0n;
    const sold = sell.native ? plan.sellUnits : -delta(sell.mint);
    // A wrapped-SOL account this wallet already had: closing it also returns its balance and rent, which weren't bought.
    const wsolBefore = landed.tokensBefore.get(WSOL_MINT);
    const unwrapped = buy.native && wsolBefore !== undefined && !landed.tokensAfter.has(WSOL_MINT) ? wsolBefore + (this.rent?.account ?? 0n) : 0n;
    const bought = buy.native ? solDelta + landed.fee - unwrapped : delta(buy.mint);
    return { status: "completed", sold_units: sold.toString(), bought_units: bought.toString(), fee_paid: landed.fee.toString(), rent_paid: rent.toString() };
  }
}

/** What `sellUnits` is worth in the bought token at these USD prices, in its base units. Floating point: it only has to be as exact as the prices. */
export function marketUnits(sellUnits: bigint, sellDecimals: number, sellUsd: number, buyDecimals: number, buyUsd: number): bigint {
  const units = ((Number(sellUnits) / 10 ** sellDecimals) * sellUsd * 10 ** buyDecimals) / buyUsd;
  return Number.isFinite(units) && units > 0 ? BigInt(Math.floor(units)) : 0n;
}
