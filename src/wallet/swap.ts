import { AbiCoder, Interface, getAddress, zeroPadValue } from "ethers";
import { UserError } from "../errors.js";
import type { EvmChain } from "./evm-chains.js";
import { type EvmSendStatus, type EvmUsdt, gasText, usdtUnits } from "./evm.js";
import { SWAP_VENUES, swapToken, type SwapToken, type SwapVenue } from "./swap-pairs.js";
import type { RfqFirm, TextileClient } from "./textile.js";
import type { FeeChoice, SwapApi, SwapPlan, SwapProgress, SwapQuoteInput, SwapQuoteResult } from "./types.js";

/**
 * Swaps through Textile's RFQ venue, from this wallet's own EVM key.
 *
 * Textile returns the transaction to sign, and nothing it says is trusted:
 * the wallet approves its pinned reactor for exactly what the human approved,
 * then decodes the swap and checks every order against that approval before
 * signing. Each on-chain step goes through the send journal, so it runs at
 * most once. A swap settles atomically in one transaction.
 */

/** The price may move this much between the quote and the firm price, and the human approves that floor. */
const SLIPPAGE_BPS = 100n;
/** Textile charges 2 to 3 basis points. Anything far above that is not the quote we think it is. */
const MAX_FEE_BPS = 10n;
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

const ERC20 = new Interface(["function approve(address spender, uint256 amount) returns (bool)"]);
const REACTOR = new Interface(["function executeBatch((bytes order, bytes sig)[] orders)"]);
const ORDER =
  "tuple(tuple(address reactor,address swapper,uint256 nonce,uint256 deadline,address additionalValidationContract,bytes additionalValidationData) info," +
  "tuple(address token,uint256 amount,uint256 maxAmount) input,tuple(address token,uint256 amount,address recipient)[] outputs)";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const same = (a: string, b: string): boolean => {
  try {
    return getAddress(a) === getAddress(b);
  } catch {
    return false;
  }
};

export interface SwapCheck {
  chainId: number;
  reactor: string;
  sell: string;
  buy: string;
  taker: string;
  /** The most the human approved leaving the wallet. */
  maxSell: bigint;
  /** The least the human approved receiving. */
  minBuy: bigint;
  /** Unix seconds. */
  now: number;
}

/**
 * Refuses a Textile quote unless its transaction does what the human approved:
 * it calls the pinned reactor, every order pays this wallet the bought token,
 * and everything this wallet pays is the sold token, within the approved
 * amount. Vault-routed quotes call another contract, so they're refused too.
 */
export function checkSwapTx(c: SwapCheck, firm: Pick<RfqFirm, "reactor" | "buyAmount" | "takerPays" | "feeAmount" | "swap">): void {
  const refuse = (why: string) => new UserError(`Textile's quote failed Bitdrum's check (${why}). Nothing was swapped.`);
  if (!same(firm.reactor, c.reactor) || !same(firm.swap.to, c.reactor)) throw refuse("it doesn't use the expected contract");
  if (firm.swap.chainId !== c.chainId) throw refuse("wrong chain");
  if (!/^(0|0x0*)$/.test(firm.swap.value)) throw refuse("it would send coins with the call");
  if (firm.takerPays > c.maxSell) throw refuse("it would spend more than you approved");
  if (firm.buyAmount < c.minBuy) throw refuse("it pays less than the minimum you approved");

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
  let received = 0n;
  let paid = 0n;
  for (const { order } of orders) {
    let o: {
      info: { reactor: string; swapper: string; deadline: bigint };
      input: { token: string; amount: bigint; maxAmount: bigint };
      outputs: Array<{ token: string; amount: bigint; recipient: string }>;
    };
    try {
      [o] = coder.decode([ORDER], order) as unknown as [typeof o];
      if (coder.encode([ORDER], [o]).toLowerCase() !== order.toLowerCase()) throw new Error("not canonical");
    } catch {
      throw refuse("an order can't be read");
    }
    if (!same(o.info.reactor, c.reactor)) throw refuse("an order is for another contract");
    if (same(o.info.swapper, c.taker)) throw refuse("an order would spend from this wallet");
    if (o.info.deadline <= BigInt(c.now)) throw refuse("an order has expired");
    // The maker's input is what this wallet receives.
    if (!same(o.input.token, c.buy)) throw refuse("it pays the wrong token");
    if (o.input.amount !== o.input.maxAmount) throw refuse("an order's amount can change");
    received += o.input.amount;
    if (o.outputs.length === 0) throw refuse("an order pays nothing");
    for (const out of o.outputs) {
      // The maker's outputs are what this wallet pays.
      if (!same(out.token, c.sell)) throw refuse("it would spend the wrong token");
      paid += out.amount;
    }
  }
  if (received !== firm.buyAmount) throw refuse("its orders don't add up to the quote");
  if (received < c.minBuy) throw refuse("it pays less than the minimum you approved");
  if (paid + firm.feeAmount > firm.takerPays || firm.takerPays > c.maxSell) throw refuse("it would spend more than you approved");
  if (firm.feeAmount * 10_000n > paid * MAX_FEE_BPS) throw refuse("its fee is higher than expected");
}

export class SwapEngine implements SwapApi {
  constructor(
    private readonly evm: EvmUsdt,
    private readonly textile: TextileClient,
    private readonly pollMs = 1_500,
  ) {}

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
    if (!sell || !buy || sell === buy) throw new UserError(`On ${chain.name} you can swap between ${venue.tokens.map((t) => t.symbol).join(" and ")}.`);
    return { sell, buy };
  }

  async quote(input: SwapQuoteInput): Promise<SwapQuoteResult> {
    const { venue, chain } = this.place(input.chain);
    const { sell, buy } = this.tokens(venue, chain, input.sell, input.buy);
    if (!Number.isFinite(input.amount) || input.amount <= 0) throw new UserError("A swap amount must be positive.");
    const sellUnits = usdtUnits(input.amount, sell.decimals);
    const rpc = this.evm.rpcFor(chain);
    const me = this.evm.address;
    const [held, native, allowance] = await Promise.all([rpc.tokenBalance(sell.address, me), rpc.balance(me), rpc.allowance(sell.address, me, venue.reactor)]);
    if (held < sellUnits) throw new UserError(`Not enough ${sell.symbol} on ${chain.name}. Fund ${me} or swap less.`);
    const preview = await this.textile.preview({ chainId: chain.chainId, sellToken: sell.address, buyToken: buy.address, sellAmount: sellUnits.toString() });
    if (preview.takerPays > sellUnits || preview.buyAmount === 0n) throw new UserError("Textile's price didn't match that amount. Nothing was swapped.");
    const steps = allowance === sellUnits ? 1n : 2n;
    const gas = (steps === 2n ? APPROVE_GAS : 0n) + SWAP_GAS;
    const fee = await this.chooseFee(chain, gas, steps, native, sell, sellUnits);
    return {
      chain: chain.id,
      chainName: chain.name,
      sell: sell.symbol,
      buy: buy.symbol,
      sellUnits,
      buyUnits: preview.buyAmount,
      minBuyUnits: (preview.buyAmount * (10_000n - SLIPPAGE_BPS)) / 10_000n,
      textileFeeUnits: preview.feeAmount,
      ...fee,
    };
  }

  /** The chain's gas coin when the wallet holds enough, else USDT where the chain takes it (Celo). */
  private async chooseFee(c: EvmChain, gas: bigint, steps: bigint, native: bigint, sell: SwapToken, sellUnits: bigint): Promise<{ feeIn: FeeChoice; maxFee: bigint; feeAsset: string }> {
    const inGasCoin = await this.evm.gasBudget(c.id, gas, "native");
    if (native >= inGasCoin.maxFee) return { feeIn: "native", ...inGasCoin };
    if (c.feeCurrency) {
      const inUsdt = await this.evm.gasBudget(c.id, gas + steps * FEE_CURRENCY_GAS, "usdt");
      const usdt = await this.evm.rpcFor(c).tokenBalance(c.usdt, this.evm.address);
      const spare = usdt - (same(sell.address, c.usdt) ? sellUnits : 0n);
      if (spare * 10n ** BigInt(18 - c.decimals) >= inUsdt.maxFee) return { feeIn: "usdt", ...inUsdt };
      throw new UserError(`Not enough for the ${c.name} network fee: it needs up to ${gasText(inGasCoin.maxFee)} ${c.gas} or ${gasText(inUsdt.maxFee)} USDT. Send a little to ${this.evm.address}.`);
    }
    throw new UserError(`Not enough ${c.gas} on ${c.name} for the network fee: it needs up to ${gasText(inGasCoin.maxFee)} ${c.gas}. Send a little to ${this.evm.address}.`);
  }

  /**
   * Runs an approved swap: sets the allowance, gets a firm price, checks it
   * against the approval and sends it. `note` records each step as it happens.
   */
  async execute(id: string, plan: SwapPlan, note: (p: SwapProgress) => void): Promise<SwapProgress> {
    const { venue, chain } = this.place(plan.chain);
    const { sell, buy } = this.tokens(venue, chain, plan.sell, plan.buy);
    const me = this.evm.address;
    const rpc = this.evm.rpcFor(chain);
    let budget = plan.maxFee;

    // Exactly this amount, even over a larger leftover allowance: it's the hard limit on what the swap can take.
    if ((await rpc.allowance(sell.address, me, venue.reactor)) !== plan.sellUnits) {
      const key = `${id}-approve`;
      // Split the approved fee by the gas each step is sized for, adapter gas included when paying in USDT.
      const extra = plan.feeIn === "usdt" ? FEE_CURRENCY_GAS : 0n;
      const cap = (plan.maxFee * (APPROVE_GAS + extra)) / (APPROVE_GAS + SWAP_GAS + 2n * extra);
      const q = await this.evm.quoteCall(chain.id, sell.address, ERC20.encodeFunctionData("approve", [venue.reactor, plan.sellUnits]), plan.feeIn, cap);
      const sent = await this.sendOrKeep(key, q);
      if (sent?.txHash) note({ approve_tx: sent.txHash });
      const done = await this.settled(key, APPROVE_WAIT_MS);
      if (done.txHash) note({ approve_tx: done.txHash });
      if (done.status !== "completed") throw new UserError("The token approval didn't confirm in time. Nothing was swapped.");
      budget -= cap;
      const visibleBy = Date.now() + ALLOWANCE_VISIBLE_MS;
      while ((await rpc.allowance(sell.address, me, venue.reactor).catch(() => -1n)) !== plan.sellUnits) {
        if (Date.now() >= visibleBy) throw new UserError("The network hasn't shown the token approval yet. Nothing was swapped. Try again in a minute.");
        await new Promise((r) => setTimeout(r, this.pollMs));
      }
    }

    const body = { chainId: chain.chainId, sellToken: sell.address, buyToken: buy.address, sellAmount: plan.sellUnits.toString() };
    const firm = await this.textile.request(body, me);
    note({ rfq_id: firm.rfqId });
    let q;
    try {
      checkSwapTx({ chainId: chain.chainId, reactor: venue.reactor, sell: sell.address, buy: buy.address, taker: me, maxSell: plan.sellUnits, minBuy: plan.minBuyUnits, now: Math.floor(Date.now() / 1000) }, firm);
      // The gas estimate also simulates the swap: one that would revert stops here, unsigned.
      q = await this.evm.quoteCall(chain.id, venue.reactor, firm.swap.data, plan.feeIn, budget);
      if (Date.now() >= firm.expiresAt - EXPIRY_MARGIN_MS) throw new UserError("Textile's price expired before it could be sent. Nothing was swapped. Quote again.");
    } catch (err) {
      void this.textile.cancel(firm.rfqId).catch(() => {});
      throw err;
    }

    note({ status: "swapping" });
    const key = `${id}-swap`;
    const sent = await this.sendOrKeep(key, q);
    if (sent?.txHash) {
      note({ swap_tx: sent.txHash });
      void this.textile.submit(firm.rfqId, sent.txHash).catch(() => {});
    }
    return this.outcome(id, plan, SWAP_WAIT_MS);
  }

  /** Where a swap that may already have gone out stands. Undefined: its transaction never existed. */
  async settle(id: string, plan: SwapPlan): Promise<SwapProgress | undefined> {
    if (!this.evm.has(`${id}-swap`)) return undefined;
    return this.outcome(id, plan, 0);
  }

  /** A send whose answer was lost may still be out: it stays journaled and `settled` finds out. A refusal is final. */
  private async sendOrKeep(key: string, q: Parameters<EvmUsdt["send"]>[1]): Promise<EvmSendStatus | undefined> {
    try {
      return await this.evm.send(key, q);
    } catch (err) {
      if (!this.evm.has(key) || this.evm.notSent(key)) throw err;
      return undefined;
    }
  }

  private async settled(key: string, waitMs: number): Promise<EvmSendStatus> {
    const until = Date.now() + waitMs;
    for (;;) {
      let s: EvmSendStatus | undefined;
      try {
        s = await this.evm.status(key);
      } catch {
        // Unknown for now: ask again.
      }
      if (s && s.status !== "pending") return s;
      if (Date.now() >= until) return s ?? { status: "pending" };
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
  }

  private async outcome(id: string, plan: SwapPlan, waitMs: number): Promise<SwapProgress> {
    const { venue, chain } = this.place(plan.chain);
    const { sell, buy } = this.tokens(venue, chain, plan.sell, plan.buy);
    const s = await this.settled(`${id}-swap`, waitMs);
    const tx = s.txHash ? { swap_tx: s.txHash } : {};
    if (s.status === "pending") return { status: "swapping", ...tx };
    const approveFee = this.evm.has(`${id}-approve`) ? ((await this.evm.status(`${id}-approve`).catch(() => undefined))?.feePaid ?? 0n) : 0n;
    const feePaid = approveFee + (s.feePaid ?? 0n);
    const fee = feePaid > 0n ? { fee_paid: feePaid.toString() } : {};
    if (s.status === "failed") return { status: "failed", ...tx, ...fee, error: "The swap didn't execute, so your tokens didn't move." };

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
