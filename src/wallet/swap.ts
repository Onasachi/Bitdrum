import { AbiCoder, Interface, formatUnits, getAddress, parseUnits, zeroPadValue } from "ethers";
import { UserError, errorMessage } from "../errors.js";
import { EVM_CHAINS, type EvmChain } from "./evm-chains.js";
import { type EvmSendStatus, type EvmUsdt, gasText } from "./evm.js";
import type { MarketPrices } from "./market.js";
import { SWAP_VENUES, swapOffer, swapPair, swapToken, type SwapToken, type SwapVenue } from "./swap-pairs.js";
import { NoQuote, type RfqBody, type RfqFirm, type RfqPreview, type TextileClient } from "./textile.js";
import type { FeeChoice, SwapApi, SwapMarket, SwapPlan, SwapProgress, SwapQuoteInput, SwapQuoteResult, SwapShortfall, SwapVenueName } from "./types.js";
import { UNISWAP, UniswapV3, checkRoute, checkSwapCall, swapCall, type UniswapPricer, type UniswapRoute } from "./uniswap.js";

/**
 * Swaps through Textile's RFQ venue, from this wallet's own EVM key, and
 * through Uniswap on Celo when Textile has no usable price.
 *
 * Textile sets the price and returns the transaction to sign, and neither is
 * taken on trust. The price must be close to an independent market rate. The
 * wallet approves its pinned reactor for exactly what the human approved,
 * then decodes the swap and checks every order against that approval before
 * signing. Each on-chain step goes through the send journal, so it runs at
 * most once. A swap settles atomically in one transaction.
 *
 * Uniswap's price passes the same market check. Bitdrum writes that swap's
 * transaction itself, to the pinned router only, along a route through pinned
 * tokens only, and the router refuses on-chain to pay less than the approved
 * minimum.
 */

/** The price may move this much between the quote and the firm price, and the human approves that floor. */
const SLIPPAGE_BPS = 100n;
/** How far below the independent market rate Textile's price may be. */
const MAX_QUOTE_GAP_BPS = 200n;
/** How far below it the approved floor may be: the price gap plus the slippage above. */
const MAX_FLOOR_GAP_BPS = 300n;
/** The most Textile's fee contract can charge, by its own `MAX_FEE_BPS`. */
const MAX_PROTOCOL_FEE_BPS = 5n;
const MAX_ORDERS = 8;
/** Gas the fee cap is sized for. Real swaps used 173k to 348k on these chains in November 2026. */
const APPROVE_GAS = 120_000n;
const SWAP_GAS = 600_000n;
/** What Celo's USDT fee adapter adds per transaction. */
const FEE_CURRENCY_GAS = 85_000n;
const APPROVE_WAIT_MS = 45_000;
/** Public RPCs sit behind load balancers: the next read can come from a node a block behind the receipt. */
const ALLOWANCE_VISIBLE_MS = 12_000;
const SWAP_WAIT_MS = 90_000;
/** Don't start a transaction this close to the end of the quote. */
const EXPIRY_MARGIN_MS = 3_000;
/** A firm price with less time left than this isn't worth paying an approval for: the swap couldn't follow it in time. */
const APPROVAL_HEADROOM_MS = 15_000;
/** Asks for a firm price this many times when makers were asked and none answered in time. */
const FIRM_ATTEMPTS = 2;
const PERMIT2_ADDRESS = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
/** How far past an order's deadline a block must be before it counts as proof, so a reorg can't undo it. */
const DEADLINE_MARGIN_SECS = 300n;
/** A Uniswap swap that hasn't been included by then can never run. */
const UNISWAP_DEADLINE_SECS = 600;
/** Gas a Uniswap swap's fee cap is sized for. 25,000 G$ through three pools used 684k on a Celo fork on 2026-11-24 (G$ is a Superfluid token, with costly transfers); a fourth pool adds more. */
const UNISWAP_SWAP_GAS = 1_000_000n;

const ERC20 = new Interface(["function approve(address spender, uint256 amount) returns (bool)"]);
const REACTOR = new Interface(["function executeBatch((bytes order, bytes sig)[] orders)", "function feeController() view returns (address)"]);
const FEE_CONTROLLER = new Interface(["function FEE_BPS() view returns (uint256)"]);
const PERMIT2 = new Interface(["function nonceBitmap(address owner, uint256 word) view returns (uint256)"]);
const ORDER =
  "tuple(tuple(address reactor,address swapper,uint256 nonce,uint256 deadline,address additionalValidationContract,bytes additionalValidationData) info," +
  "tuple(address token,uint256 amount,uint256 maxAmount) input,tuple(address token,uint256 amount,address recipient)[] outputs)";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

interface DecodedOrder {
  info: { reactor: string; swapper: string; nonce: bigint; deadline: bigint; additionalValidationContract: string; additionalValidationData: string };
  input: { token: string; amount: bigint; maxAmount: bigint };
  outputs: Array<{ token: string; amount: bigint; recipient: string }>;
}

/** An amount of `token` in its base units, to six decimals or the token's own, whichever is fewer. */
function swapUnits(amount: number, token: SwapToken): bigint {
  if (!Number.isFinite(amount) || amount <= 0) throw new UserError("A swap amount must be positive.");
  const places = Math.min(token.decimals, 6);
  const units = parseUnits(amount.toFixed(places), token.decimals);
  if (units <= 0n) throw new UserError(`That's less than the smallest amount of ${token.symbol}, ${(1 / 10 ** places).toFixed(places)}.`);
  return units;
}

const same = (a: string, b: string): boolean => {
  try {
    return getAddress(a) === getAddress(b);
  } catch {
    return false;
  }
};

/** A token amount for people: grouped, at most six decimals. */
const shown = (units: bigint, decimals: number): string => Number(formatUnits(units, decimals)).toLocaleString("en-US", { maximumFractionDigits: 6 });

/**
 * The price is there but the wallet isn't ready: it doesn't hold the token
 * yet, or can't pay the network fee. Nothing is quoted for approval, and the
 * human learns what to send before sending anything.
 */
export class SwapNotReady extends UserError {
  constructor(readonly shortfall: SwapShortfall) {
    const s = shortfall;
    const short = s.heldUnits < s.sellUnits;
    const needs = [
      ...(short ? [`${shown(s.sellUnits, s.sellDecimals)} ${s.sell} (it holds ${shown(s.heldUnits, s.sellDecimals)})`] : []),
      ...(s.fee ? [`the network fee, up to ${gasText(s.fee.inGasCoin)} ${s.fee.gasCoin}${s.fee.inUsdt !== undefined ? ` or ${gasText(s.fee.inUsdt)} USDT` : ""} (it holds too little of ${s.fee.inUsdt !== undefined ? "either" : "it"})`] : []),
    ];
    const what = short ? `Not enough ${s.sell} on ${s.chainName}` : `Not enough ${s.fee?.gasCoin ?? "gas"}${s.fee?.inUsdt !== undefined ? " or USDT" : ""} for the ${s.chainName} network fee`;
    super(
      `${what} to swap yet. Nothing was swapped. Right now ${shown(s.sellUnits, s.sellDecimals)} ${s.sell} would get about ${shown(s.buyUnits, s.buyDecimals)} ${s.buy}${s.venue === "uniswap" ? " through Uniswap" : ""}. ` +
        `This wallet needs ${needs.join(" and ")}. Send what's missing to ${s.address} on ${s.chainName}, then quote again.`,
    );
  }
}

/** Neither venue prices the swap right now. */
class NoPrice extends UserError {}

interface Priced {
  venue: SwapVenueName;
  buyUnits: bigint;
  /** Textile's fee in the sold token. Uniswap's pool fees are inside the route's price. */
  feeUnits: bigint;
  route?: UniswapRoute;
}

export interface SwapCheck {
  chainId: number;
  reactor: string;
  /** The validation contract Textile's orders must name. */
  validator: string;
  sell: string;
  buy: string;
  taker: string;
  /** The most the human approved leaving the wallet, fee included. */
  maxSell: bigint;
  /** The least the human approved receiving. */
  minBuy: bigint;
  /** The protocol fee, read from the pinned fee controller. */
  feeBps: bigint;
  /** Unix seconds. */
  now: number;
}

/**
 * Refuses a Textile quote unless its transaction does what the human
 * approved: it calls the pinned reactor, every order is reserved for this
 * wallet and pays it the bought token, and everything this wallet pays is the
 * sold token, within the approved amount with the on-chain fee counted.
 * Vault-routed quotes call another contract, so they're refused too.
 * Returns the makers, which the caller checks are plain wallets.
 */
export function checkSwapTx(c: SwapCheck, firm: Pick<RfqFirm, "reactor" | "buyAmount" | "takerPays" | "swap">): { makers: string[] } {
  const refuse = (why: string) => new UserError(`Textile's quote failed Bitdrum's check (${why}). Nothing was swapped.`);
  if (!same(firm.reactor, c.reactor) || !same(firm.swap.to, c.reactor)) throw refuse("it doesn't use the expected contract");
  if (firm.swap.chainId !== c.chainId) throw refuse("wrong chain");
  if (!/^(0|0x0*)$/.test(firm.swap.value)) throw refuse("it would send coins with the call");
  if (firm.takerPays > c.maxSell) throw refuse("it would spend more than you approved");
  if (firm.buyAmount < c.minBuy) throw refuse("it pays less than the minimum you approved");
  if (c.feeBps > MAX_PROTOCOL_FEE_BPS) throw refuse("its fee is higher than expected");

  let orders: Array<{ order: string; sig: string }>;
  try {
    const call = REACTOR.parseTransaction({ data: firm.swap.data });
    if (!call || call.name !== "executeBatch") throw new Error("not executeBatch");
    orders = (call.args[0] as Array<{ order: string; sig: string }>).map((o) => ({ order: o.order, sig: o.sig }));
    // Canonical encoding only, so no bytes hide after what was decoded.
    if (REACTOR.encodeFunctionData("executeBatch", [orders.map((o) => [o.order, o.sig])]).toLowerCase() !== firm.swap.data.toLowerCase()) throw new Error("not canonical");
  } catch {
    throw refuse("its transaction isn't a plain swap");
  }
  if (orders.length === 0 || orders.length > MAX_ORDERS) throw refuse("unexpected number of orders");

  const coder = AbiCoder.defaultAbiCoder();
  const seen = new Set<string>();
  const makers = new Set<string>();
  let received = 0n;
  let paid = 0n;
  let fee = 0n;
  for (const { order } of orders) {
    let o: DecodedOrder;
    try {
      [o] = coder.decode([ORDER], order) as unknown as [DecodedOrder];
      if (coder.encode([ORDER], [o]).toLowerCase() !== order.toLowerCase()) throw new Error("not canonical");
    } catch {
      throw refuse("an order can't be read");
    }
    if (!same(o.info.reactor, c.reactor)) throw refuse("an order is for another contract");
    if (same(o.info.swapper, c.taker)) throw refuse("an order would spend from this wallet");
    if (o.info.deadline <= BigInt(c.now)) throw refuse("an order has expired");
    const once = `${getAddress(o.info.swapper)}:${o.info.nonce}`;
    if (seen.has(once)) throw refuse("an order appears twice");
    seen.add(once);
    makers.add(getAddress(o.info.swapper));

    if (!same(o.info.additionalValidationContract, c.validator)) throw refuse("an order uses an unknown validator");
    let fillers: string[];
    try {
      const [list] = coder.decode(["address[]", "uint256"], o.info.additionalValidationData) as unknown as [string[]];
      fillers = [...list];
    } catch {
      throw refuse("an order's reservation can't be read");
    }
    if (!fillers.some((f) => same(f, c.taker))) throw refuse("an order isn't reserved for this wallet");

    // The maker's input is what this wallet receives.
    if (!same(o.input.token, c.buy)) throw refuse("it pays the wrong token");
    if (o.input.amount !== o.input.maxAmount) throw refuse("an order's amount can change");
    received += o.input.amount;
    // The maker's output is what this wallet pays, and the reactor charges its fee on top of it.
    if (o.outputs.length !== 1) throw refuse("an order has unexpected payments");
    const out = o.outputs[0]!;
    if (!same(out.token, c.sell)) throw refuse("it would spend the wrong token");
    paid += out.amount;
    fee += (out.amount * c.feeBps) / 10_000n;
  }
  if (received !== firm.buyAmount) throw refuse("its orders don't add up to the quote");
  if (received < c.minBuy) throw refuse("it pays less than the minimum you approved");
  if (paid + fee > c.maxSell || paid + fee > firm.takerPays) throw refuse("it would spend more than you approved");
  return { makers: [...makers] };
}

export class SwapEngine implements SwapApi {
  private readonly pollMs: number;
  private readonly swapWaitMs: number;
  private readonly log?: (msg: string) => void;
  /** Prices routes on Uniswap, where a chain has a pinned deployment. Null: no fallback. */
  private readonly uniswap: UniswapPricer | null;

  constructor(
    private readonly evm: EvmUsdt,
    private readonly textile: TextileClient,
    private readonly market: Pick<MarketPrices, "rate">,
    opts: { pollMs?: number; swapWaitMs?: number; log?: (msg: string) => void; uniswap?: UniswapPricer | null } = {},
  ) {
    this.pollMs = opts.pollMs ?? 1_500;
    this.swapWaitMs = opts.swapWaitMs ?? SWAP_WAIT_MS;
    this.log = opts.log;
    this.uniswap = opts.uniswap === undefined ? new UniswapV3((id) => this.evm.rpcFor(this.evm.chain(id))) : opts.uniswap;
  }

  private place(chainName: string): { venue: SwapVenue; chain: EvmChain } {
    const id = chainName.trim().toLowerCase();
    const venue = SWAP_VENUES[id];
    const chain = venue && this.evm.chains.find((c) => c.id === id);
    if (!venue || !chain) {
      const on = Object.keys(SWAP_VENUES).filter((v) => this.evm.chains.some((c) => c.id === v));
      throw new UserError(`Swaps run on ${on.join(" and ") || "no enabled chain"}.`);
    }
    return { venue, chain };
  }

  private tokens(venue: SwapVenue, chain: EvmChain, sellSymbol: string, buySymbol: string): { sell: SwapToken; buy: SwapToken } {
    const sell = swapToken(venue, sellSymbol);
    const buy = swapToken(venue, buySymbol);
    if (!sell || !buy || sell === buy) throw new UserError(`On ${chain.name} you can swap ${swapOffer(venue)}.`);
    if (!swapPair(venue, sell, buy)) {
      const usdt = swapToken(venue, "USDT");
      const viaUsdt = usdt && swapPair(venue, sell, usdt) && swapPair(venue, usdt, buy);
      throw new UserError(`Textile doesn't trade ${sell.symbol} for ${buy.symbol} on ${chain.name}.${viaUsdt ? ` Swap ${sell.symbol} to USDT first, then USDT to ${buy.symbol}.` : ` You can swap ${swapOffer(venue)}.`}`);
    }
    return { sell, buy };
  }

  /** What `sellUnits` buys at the independent market rate, in base units of `buy`. */
  private async marketBuy(venue: SwapVenue, sell: SwapToken, buy: SwapToken, sellUnits: bigint): Promise<SwapMarket> {
    const m = await this.market.rate(venue, sell, buy);
    const fixed = BigInt(Math.round(m.rate * 1e12));
    return { marketBuyUnits: (sellUnits * fixed * 10n ** BigInt(buy.decimals)) / (10n ** 12n * 10n ** BigInt(sell.decimals)), sources: m.sources };
  }

  /**
   * Prices the swap first, so it answers before the wallet holds anything:
   * the human can check a price before sending a token to swap. Then it
   * checks the wallet holds the token and can pay the network fee, and says
   * what's missing if not.
   */
  async quote(input: SwapQuoteInput): Promise<SwapQuoteResult> {
    const { venue, chain } = this.place(input.chain);
    const { sell, buy } = this.tokens(venue, chain, input.sell, input.buy);
    if (!Number.isFinite(input.amount) || input.amount <= 0) throw new UserError("A swap amount must be positive.");
    const sellUnits = swapUnits(input.amount, sell);
    const rpc = this.evm.rpcFor(chain);
    const me = this.evm.address;
    // Read alongside the price, and only needed once there is one.
    const reads = Promise.all([rpc.tokenBalance(sell.address, me), rpc.balance(me)]);
    reads.catch(() => {});
    let priced: Priced;
    try {
      priced = await this.price(venue, chain, sell, buy, sellUnits);
    } catch (err) {
      if (!(err instanceof NoPrice)) throw err;
      const held = await reads.then(([h]) => h, () => undefined);
      throw new UserError(`${err.message} ${held !== undefined && held >= sellUnits ? `The ${sell.symbol} stays in this wallet: ask for a quote again later.` : `Don't send ${sell.symbol} to swap until quote_swap shows a price.`}`);
    }
    const [held, native] = await reads;
    const spender = priced.venue === "uniswap" ? UNISWAP[chain.id]!.router : venue.reactor;
    const allowance = await rpc.allowance(sell.address, me, spender);
    const steps = allowance === sellUnits ? 1n : 2n;
    const gas = (steps === 2n ? APPROVE_GAS : 0n) + (priced.venue === "uniswap" ? UNISWAP_SWAP_GAS : SWAP_GAS);
    const fee = await this.feePlan(chain, gas, steps, native, held, sell, sellUnits);
    if (held < sellUnits || "short" in fee) {
      throw new SwapNotReady({
        chain: chain.id,
        chainName: chain.name,
        sell: sell.symbol,
        buy: buy.symbol,
        sellUnits,
        sellDecimals: sell.decimals,
        buyUnits: priced.buyUnits,
        buyDecimals: buy.decimals,
        venue: priced.venue,
        heldUnits: held,
        ...("short" in fee ? { fee: fee.short } : {}),
        address: me,
      });
    }
    return {
      chain: chain.id,
      chainName: chain.name,
      sell: sell.symbol,
      buy: buy.symbol,
      sellUnits,
      buyUnits: priced.buyUnits,
      minBuyUnits: (priced.buyUnits * (10_000n - SLIPPAGE_BPS)) / 10_000n,
      textileFeeUnits: priced.feeUnits,
      ...fee.ok,
      venue: priced.venue,
      ...(priced.route ? { route: priced.route.path } : {}),
    };
  }

  /**
   * Textile's price when it has one within 2% of the independent market rate;
   * else, where Uniswap is pinned, Uniswap's best route, held to the same 2%.
   */
  private async price(venue: SwapVenue, chain: EvmChain, sell: SwapToken, buy: SwapToken, sellUnits: bigint): Promise<Priced> {
    // Asked alongside Textile: whichever venue prices the swap is held to it.
    const marketRead = this.marketBuy(venue, sell, buy, sellUnits);
    marketRead.catch(() => {});
    const fair = async (units: bigint) => units * 10_000n >= (await marketRead).marketBuyUnits * (10_000n - MAX_QUOTE_GAP_BPS);

    let preview: RfqPreview | undefined;
    let textileMiss: UserError | undefined;
    try {
      preview = await this.textile.preview({ chainId: chain.chainId, sellToken: sell.address, buyToken: buy.address, sellAmount: sellUnits.toString() });
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      textileMiss = err;
    }
    let textileWorse = false;
    if (preview) {
      if (preview.takerPays > sellUnits || preview.buyAmount === 0n) textileMiss = new UserError("Textile's price didn't match that amount. Nothing was swapped.");
      else if (await fair(preview.buyAmount)) return { venue: "textile", buyUnits: preview.buyAmount, feeUnits: preview.feeAmount };
      else textileWorse = true;
    }

    let route: UniswapRoute | undefined;
    let unreadable = false;
    const tried = this.uniswap !== null && UNISWAP[chain.id] !== undefined;
    if (tried) {
      route = await this.uniswap!.bestRoute(chain.id, sell.address, buy.address, sellUnits).catch((err) => {
        this.log?.(`Uniswap couldn't price ${sell.symbol} to ${buy.symbol}: ${errorMessage(err)}`);
        unreadable = true;
        return undefined;
      });
      if (route) {
        try {
          checkRoute(UNISWAP[chain.id]!, route.path, sell.address, buy.address);
        } catch {
          route = undefined;
        }
      }
      if (route && (await fair(route.amountOut))) return { venue: "uniswap", buyUnits: route.amountOut, feeUnits: 0n, route };
    }

    const worse = " more than 2% worse than the independent market rate, so Bitdrum won't use";
    if (textileWorse && route) throw new UserError(`Textile's and Uniswap's prices are both${worse} them. Nothing was swapped.`);
    if (textileWorse) throw new UserError(`Textile's price is${worse} it. Nothing was swapped.`);
    if (route) throw new UserError(`Textile has no price for this right now, and Uniswap's is${worse} it. Nothing was swapped.`);
    if (textileMiss && !(textileMiss instanceof NoQuote)) throw textileMiss;
    if (unreadable) throw new UserError(`Textile's market makers aren't quoting ${sell.symbol} to ${buy.symbol} right now, and ${chain.name} didn't answer for Uniswap's prices. Nothing was swapped. Try again in a minute.`);
    throw new NoPrice(`No one is pricing ${sell.symbol} to ${buy.symbol} on ${chain.name} right now: Textile's market makers aren't quoting it${tried ? ", and no Uniswap pool route prices it" : ""}. Nothing was swapped.`);
  }

  /**
   * A swap whose tokens are still on their way, as a Naira payout from Celo
   * moves them first: the same price and market check as a quote, with the
   * network fee sized for an approval and the swap, payable in the gas coin.
   */
  async plan(input: SwapQuoteInput): Promise<SwapQuoteResult> {
    const { venue, chain } = this.place(input.chain);
    const { sell, buy } = this.tokens(venue, chain, input.sell, input.buy);
    const sellUnits = swapUnits(input.amount, sell);
    const priced = await this.price(venue, chain, sell, buy, sellUnits);
    const fee = await this.evm.gasBudget(chain.id, APPROVE_GAS + (priced.venue === "uniswap" ? UNISWAP_SWAP_GAS : SWAP_GAS), "native");
    return {
      chain: chain.id,
      chainName: chain.name,
      sell: sell.symbol,
      buy: buy.symbol,
      sellUnits,
      buyUnits: priced.buyUnits,
      minBuyUnits: (priced.buyUnits * (10_000n - SLIPPAGE_BPS)) / 10_000n,
      textileFeeUnits: priced.feeUnits,
      feeIn: "native",
      ...fee,
      venue: priced.venue,
      ...(priced.route ? { route: priced.route.path } : {}),
    };
  }

  async previewBuy(input: SwapQuoteInput): Promise<bigint> {
    const { venue, chain } = this.place(input.chain);
    const { sell, buy } = this.tokens(venue, chain, input.sell, input.buy);
    const sellUnits = swapUnits(input.amount, sell);
    const preview = await this.textile.preview({ chainId: chain.chainId, sellToken: sell.address, buyToken: buy.address, sellAmount: sellUnits.toString() });
    if (preview.takerPays > sellUnits || preview.buyAmount === 0n) throw new UserError("Textile's price didn't match that amount.");
    return preview.buyAmount;
  }

  async marketCheck(plan: SwapPlan): Promise<SwapMarket> {
    const { venue, chain } = this.place(plan.chain);
    const { sell, buy } = this.tokens(venue, chain, plan.sell, plan.buy);
    const market = await this.marketBuy(venue, sell, buy, plan.sellUnits);
    if (plan.minBuyUnits * 10_000n < market.marketBuyUnits * (10_000n - MAX_FLOOR_GAP_BPS)) {
      throw new UserError("This swap's minimum is too far below the independent market rate, so Bitdrum won't run it. Nothing was swapped. Quote again.");
    }
    return market;
  }

  /**
   * The chain's gas coin when the wallet holds enough, else USDT where the chain
   * takes it (Celo). Selling the gas coin itself leaves only what isn't sold for
   * gas. When neither covers it, what the fee could cost in each.
   */
  private async feePlan(
    c: EvmChain,
    gas: bigint,
    steps: bigint,
    native: bigint,
    held: bigint,
    sell: SwapToken,
    sellUnits: bigint,
  ): Promise<{ ok: { feeIn: FeeChoice; maxFee: bigint; feeAsset: string } } | { short: NonNullable<SwapShortfall["fee"]> }> {
    const spareGas = sell.gasCoin ? native - sellUnits : native;
    const inGasCoin = await this.evm.gasBudget(c.id, gas, "native");
    if (spareGas >= inGasCoin.maxFee) return { ok: { feeIn: "native", ...inGasCoin } };
    const inUsdt = c.feeCurrency ? await this.evm.gasBudget(c.id, gas + steps * FEE_CURRENCY_GAS, "usdt") : undefined;
    if (inUsdt) {
      const usdt = await this.evm.rpcFor(c).tokenBalance(c.usdt, this.evm.address);
      const spare = usdt - (same(sell.address, c.usdt) ? sellUnits : 0n);
      if (spare * 10n ** BigInt(18 - c.decimals) >= inUsdt.maxFee) return { ok: { feeIn: "usdt", ...inUsdt } };
    }
    // Holding the CELO to sell but not the fee on top: selling less fixes it, not sending more.
    if (sell.gasCoin && held >= sellUnits && native >= inGasCoin.maxFee) {
      throw new UserError(`Swapping that much ${c.gas} would leave too little for the network fee, up to ${gasText(inGasCoin.maxFee)} ${c.gas}. Swap a little less${inUsdt ? ", or hold a little USDT to pay the fee" : ""}.`);
    }
    return { short: { gasCoin: c.gas, inGasCoin: inGasCoin.maxFee, ...(inUsdt ? { inUsdt: inUsdt.maxFee } : {}) } };
  }

  /** The protocol fee in force, from the pinned controller. Refuses if the reactor now points anywhere else. */
  private async feeBps(chain: EvmChain, venue: SwapVenue): Promise<bigint> {
    const rpc = this.evm.rpcFor(chain);
    const [controller] = REACTOR.decodeFunctionResult("feeController", await rpc.call(venue.reactor, REACTOR.encodeFunctionData("feeController")));
    if (!same(controller as string, venue.feeController)) throw new UserError("Textile's fee contract has changed, so Bitdrum won't swap until that's reviewed. Nothing was swapped.");
    const [bps] = FEE_CONTROLLER.decodeFunctionResult("FEE_BPS", await rpc.call(venue.feeController, FEE_CONTROLLER.encodeFunctionData("FEE_BPS")));
    return bps as bigint;
  }

  /**
   * Runs an approved swap: sets the allowance, gets a firm price, checks it
   * against the approval and sends it. `note` records each step as it happens.
   */
  async execute(id: string, plan: SwapPlan, note: (p: SwapProgress) => void): Promise<SwapProgress> {
    if (plan.venue === "uniswap") return this.executeUniswap(id, plan, note);
    const { venue, chain } = this.place(plan.chain);
    const { sell, buy } = this.tokens(venue, chain, plan.sell, plan.buy);
    const me = this.evm.address;
    const rpc = this.evm.rpcFor(chain);
    const key = `${id}-swap`;
    let budget = plan.maxFee;
    let approvedOnChain = false;
    let firm: RfqFirm | undefined;
    let sent: EvmSendStatus | undefined;
    const expired = () => new UserError("Textile's price expired before it could be sent. Nothing was swapped. Quote again.");
    try {
      // The firm price comes first, as in Textile's own flow (it doesn't check the allowance): when no maker
      // stands behind a price, or the one offered fails the checks, nothing is sent and no approval is paid for.
      firm = await this.firmQuote({ chainId: chain.chainId, sellToken: sell.address, buyToken: buy.address, sellAmount: plan.sellUnits.toString() }, me);
      note({ rfq_id: firm.rfqId });
      const { makers } = checkSwapTx(
        { chainId: chain.chainId, reactor: venue.reactor, validator: venue.validator, sell: sell.address, buy: buy.address, taker: me, maxSell: plan.sellUnits, minBuy: plan.minBuyUnits, feeBps: await this.feeBps(chain, venue), now: Math.floor(Date.now() / 1000) },
        firm,
      );
      // A contract as maker could make the swap burn its gas allowance at execution.
      for (const maker of makers) {
        if ((await rpc.code(maker)) !== "0x") throw new UserError("Textile's quote failed Bitdrum's check (a maker isn't a plain wallet). Nothing was swapped.");
      }

      // Exactly this amount, even over a larger leftover allowance: it's the hard limit on what the swap can take.
      if ((await rpc.allowance(sell.address, me, venue.reactor)) !== plan.sellUnits) {
        const left = firm.expiresAt - EXPIRY_MARGIN_MS - Date.now();
        if (left < APPROVAL_HEADROOM_MS) throw expired();
        const approveKey = `${id}-approve`;
        // Split the approved fee by the gas each step is sized for, adapter gas included when paying in USDT.
        const extra = plan.feeIn === "usdt" ? FEE_CURRENCY_GAS : 0n;
        const cap = (plan.maxFee * (APPROVE_GAS + extra)) / (APPROVE_GAS + SWAP_GAS + 2n * extra);
        const q = await this.evm.quoteCall(chain.id, sell.address, ERC20.encodeFunctionData("approve", [venue.reactor, plan.sellUnits]), plan.feeIn, cap);
        const approval = await this.evm.sendOrKeep(approveKey, q);
        if (approval?.txHash) note({ approve_tx: approval.txHash });
        const done = await this.evm.settled(approveKey, Math.min(APPROVE_WAIT_MS, left), this.pollMs);
        if (done.txHash) note({ approve_tx: done.txHash });
        if (done.feePaid) note({ fee_paid: done.feePaid.toString() });
        if (done.status !== "completed") throw new UserError("The token approval didn't confirm in time. Nothing was swapped.");
        approvedOnChain = true;
        budget -= cap;
        const visibleBy = Math.min(Date.now() + ALLOWANCE_VISIBLE_MS, firm.expiresAt - EXPIRY_MARGIN_MS);
        while ((await rpc.allowance(sell.address, me, venue.reactor).catch(() => -1n)) !== plan.sellUnits) {
          if (Date.now() >= visibleBy) throw new UserError("The network hasn't shown the token approval yet. Nothing was swapped. Try again in a minute.");
          await new Promise((r) => setTimeout(r, this.pollMs));
        }
      }

      // The gas estimate also simulates the swap: one that would revert stops here, unsigned.
      const q = await this.evm.quoteCall(chain.id, venue.reactor, firm.swap.data, plan.feeIn, budget);
      if (Date.now() >= firm.expiresAt - EXPIRY_MARGIN_MS) throw expired();
      note({ status: "swapping" });
      sent = await this.evm.sendOrKeep(key, q);
    } catch (err) {
      if (firm && !this.evm.has(key)) void this.textile.cancel(firm.rfqId).catch(() => {});
      throw approvedOnChain ? this.afterApproval(err) : err;
    }
    if (sent?.txHash) {
      note({ swap_tx: sent.txHash });
      void this.textile.submit(firm.rfqId, sent.txHash).catch(() => {});
    }
    return this.outcome(id, plan, this.swapWaitMs);
  }

  /**
   * Runs an approved swap through Uniswap, along the route the human
   * approved: prices it again, approves the pinned router for exactly the
   * approved amount, and sends one exact-input swap that pays this wallet at
   * least the approved minimum or reverts.
   */
  private async executeUniswap(id: string, plan: SwapPlan, note: (p: SwapProgress) => void): Promise<SwapProgress> {
    const { venue, chain } = this.place(plan.chain);
    const { sell, buy } = this.tokens(venue, chain, plan.sell, plan.buy);
    const d = UNISWAP[chain.id];
    const route = plan.route;
    if (!d || !route || !this.uniswap) throw new UserError("Uniswap isn't available for this swap now. Nothing was swapped. Quote again.");
    try {
      checkRoute(d, route, sell.address, buy.address);
    } catch {
      throw new UserError("This swap's route failed Bitdrum's check. Nothing was swapped. Quote again.");
    }
    const me = this.evm.address;
    const rpc = this.evm.rpcFor(chain);
    const key = `${id}-swap`;
    let budget = plan.maxFee;
    let approvedOnChain = false;
    let sent: EvmSendStatus | undefined;
    try {
      // Priced again first: if it no longer pays the approved minimum, stop before paying for an approval.
      let now: bigint;
      try {
        now = await this.uniswap.quotePath(chain.id, route, plan.sellUnits);
      } catch {
        throw new UserError("Couldn't get Uniswap's price just now. Nothing was swapped. Try again in a minute.");
      }
      if (now < plan.minBuyUnits) throw new UserError("Uniswap's price has fallen below the minimum you approved. Nothing was swapped. Quote again.");

      // Exactly this amount, even over a larger leftover allowance: it's the hard limit on what the swap can take.
      if ((await rpc.allowance(sell.address, me, d.router)) !== plan.sellUnits) {
        const approveKey = `${id}-approve`;
        const extra = plan.feeIn === "usdt" ? FEE_CURRENCY_GAS : 0n;
        const cap = (plan.maxFee * (APPROVE_GAS + extra)) / (APPROVE_GAS + UNISWAP_SWAP_GAS + 2n * extra);
        const q = await this.evm.quoteCall(chain.id, sell.address, ERC20.encodeFunctionData("approve", [d.router, plan.sellUnits]), plan.feeIn, cap);
        const approval = await this.evm.sendOrKeep(approveKey, q);
        if (approval?.txHash) note({ approve_tx: approval.txHash });
        const done = await this.evm.settled(approveKey, APPROVE_WAIT_MS, this.pollMs);
        if (done.txHash) note({ approve_tx: done.txHash });
        if (done.feePaid) note({ fee_paid: done.feePaid.toString() });
        if (done.status !== "completed") throw new UserError("The token approval didn't confirm in time. Nothing was swapped.");
        approvedOnChain = true;
        budget -= cap;
        const visibleBy = Date.now() + ALLOWANCE_VISIBLE_MS;
        while ((await rpc.allowance(sell.address, me, d.router).catch(() => -1n)) !== plan.sellUnits) {
          if (Date.now() >= visibleBy) throw new UserError("The network hasn't shown the token approval yet. Nothing was swapped. Try again in a minute.");
          await new Promise((r) => setTimeout(r, this.pollMs));
        }
      }

      const call = swapCall(d, route, me, plan.sellUnits, plan.minBuyUnits, Math.floor(Date.now() / 1000) + UNISWAP_DEADLINE_SECS);
      try {
        checkSwapCall(d, call.to, call.data, { sell: sell.address, buy: buy.address, recipient: me, amountIn: plan.sellUnits, minOut: plan.minBuyUnits });
      } catch (err) {
        this.log?.(`refused a Uniswap call: ${errorMessage(err)}`);
        throw new UserError("The Uniswap swap failed Bitdrum's check. Nothing was swapped.");
      }
      // The gas estimate also simulates the swap: one that would pay under the minimum reverts here, unsigned.
      const q = await this.evm.quoteCall(chain.id, call.to, call.data, plan.feeIn, budget);
      note({ status: "swapping" });
      sent = await this.evm.sendOrKeep(key, q);
    } catch (err) {
      throw approvedOnChain ? this.afterApproval(err, "Uniswap's router") : err;
    }
    if (sent?.txHash) note({ swap_tx: sent.txHash });
    return this.outcome(id, plan, this.swapWaitMs);
  }

  /** A firm price. Textile's docs say to just ask again when makers were asked and none answered in time. */
  private async firmQuote(body: RfqBody, taker: string): Promise<RfqFirm> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.textile.request(body, taker);
      } catch (err) {
        if (!(err instanceof NoQuote && err.retryable) || attempt >= FIRM_ATTEMPTS) throw err;
      }
    }
  }

  /** "Nothing was swapped" is true, but the approval did go out, and that cost a fee. */
  private afterApproval(err: unknown, spender = "Textile's swap contract"): UserError {
    if (!(err instanceof UserError)) this.log?.(`swap stopped after its approval: ${errorMessage(err)}`);
    const why = err instanceof UserError ? err.message : "The swap stopped before it went out. Nothing was swapped.";
    return new UserError(`${why} The token approval did go through, so its network fee was paid, and ${spender} stays approved for that amount until your next swap.`);
  }

  /** Where a swap that may already have gone out stands. Undefined: its transaction never existed. */
  async settle(id: string, plan: SwapPlan): Promise<SwapProgress | undefined> {
    if (!this.evm.has(`${id}-swap`)) return undefined;
    return this.outcome(id, plan, 0);
  }

  /**
   * Proof a swap can never have worked, for when its receipt can't be found.
   * A successful batch uses every order's one-time Permit2 nonce. So one order
   * whose nonce is still free, at a block well past its deadline, means the
   * batch hasn't run and now can't. The block is read first and the nonce at
   * that block, so a node running behind can't pass off old state as proof.
   */
  private async ordersUnfilled(chain: EvmChain, key: string): Promise<boolean> {
    try {
      const data = this.evm.signedData(key);
      const call = data ? REACTOR.parseTransaction({ data }) : null;
      if (!call || call.name !== "executeBatch") return false;
      const rpc = this.evm.rpcFor(chain);
      const head = await rpc.head();
      const coder = AbiCoder.defaultAbiCoder();
      for (const { order } of call.args[0] as Array<{ order: string }>) {
        const [o] = coder.decode([ORDER], order) as unknown as [DecodedOrder];
        if (o.info.deadline + DEADLINE_MARGIN_SECS >= BigInt(head.timestamp)) continue;
        const out = await rpc.call(PERMIT2_ADDRESS, PERMIT2.encodeFunctionData("nonceBitmap", [o.info.swapper, o.info.nonce >> 8n]), head.number);
        const [word] = PERMIT2.decodeFunctionResult("nonceBitmap", out) as unknown as [bigint];
        if ((word & (1n << (o.info.nonce & 255n))) === 0n) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private async outcome(id: string, plan: SwapPlan, waitMs: number): Promise<SwapProgress> {
    // By name, not by what's enabled now: a chain taken out of the config still answers for swaps made on it.
    const chainId = plan.chain.trim().toLowerCase();
    const venue = SWAP_VENUES[chainId];
    const chain = this.evm.chains.find((c) => c.id === chainId) ?? EVM_CHAINS[chainId];
    if (!venue || !chain) throw new Error(`Unknown swap chain "${plan.chain}".`);
    const { sell, buy } = this.tokens(venue, chain, plan.sell, plan.buy);
    const s = await this.evm.settled(`${id}-swap`, waitMs, this.pollMs);
    const tx = s.txHash ? { swap_tx: s.txHash } : {};
    // A used nonce with no receipt proves nothing about a swap. Only its orders can.
    if (s.nonceTaken ? !(await this.ordersUnfilled(chain, `${id}-swap`)) : s.status === "pending") return { status: "swapping", ...tx };
    const approveFee = this.evm.has(`${id}-approve`) ? ((await this.evm.status(`${id}-approve`).catch(() => undefined))?.feePaid ?? 0n) : 0n;
    const feePaid = approveFee + (s.feePaid ?? 0n);
    const fee = feePaid > 0n ? { fee_paid: feePaid.toString() } : {};
    if (s.status !== "completed") return { status: "failed", ...tx, ...fee, error: "The swap didn't execute, so your tokens didn't move." };

    const receipt = s.txHash ? await this.evm.rpcFor(chain).receipt(s.txHash).catch(() => null) : null;
    const moved = (token: string, topic: 1 | 2) =>
      (receipt?.logs ?? [])
        .filter((l) => same(l.address, token) && l.topics[0] === TRANSFER_TOPIC && l.topics[topic]?.toLowerCase() === zeroPadValue(this.evm.address, 32).toLowerCase())
        .reduce((sum, l) => sum + BigInt(l.data), 0n);
    if (!receipt?.logs) return { status: "completed", ...tx, ...fee };
    const bought = moved(buy.address, 2);
    return {
      status: "completed",
      ...tx,
      ...fee,
      sold_units: moved(sell.address, 1).toString(),
      bought_units: bought.toString(),
      ...(bought < plan.minBuyUnits ? { error: "This swap paid less than the minimum you approved." } : {}),
    };
  }
}
