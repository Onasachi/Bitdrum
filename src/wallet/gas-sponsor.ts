import { Transaction, getAddress } from "ethers";
import { UserError, errorMessage } from "../errors.js";
import { EVM_CHAINS } from "./evm-chains.js";
import { type EvmRpc, type EvmSigner, type GasUsdPrices, jsonRpc, keySigner } from "./evm.js";
import type { GasSponsor } from "./types.js";

/**
 * Bitdrum's own BNB account on BNB Smart Chain (BSC_GAS_SPONSOR_KEY). After a
 * move from Stellar to BNB Smart Chain, where Layerswap adds no gas, it sends
 * the wallet the BNB its Busha payout spends on the swap and the payout. The
 * wallet has paid that back in USDC first, in the move's pay-back to the
 * Stellar sponsor. The server spends from this account without asking anyone,
 * so it should hold little, and each send is capped in size and in number.
 */

const BSC = EVM_CHAINS.bsc!;
/** A plain BNB transfer. */
const TRANSFER_GAS = 21_000n;
/** No one send above 0.005 BNB (about $4.50 in December 2026). The Busha route's 1M gas cost about 0.0001 BNB then. */
export const MAX_TOPUP_WEI = 5_000_000_000_000_000n;
const RECEIPT_WAIT_MS = 30_000;
/** The most a top-up after a move gives: the Busha route's swap and payout (layerswap.ts ARRIVAL_GAS). */
const TOPUP_GAS = 1_000_000n;
/** Under this many top-ups left, the account is low: the totals page says so and the server log warns, once. */
export const LOW_TOPUPS = 20;
const DAY_SECS = 86_400;

/** Where Bitdrum's BNB account stands, for the totals page. */
export interface BnbGasStatus {
  address: string;
  /** BNB held. Null: BNB Smart Chain didn't answer. */
  bnb: number | null;
  /** The most one top-up costs now, gas to send it included, in BNB. */
  perTopUpBnb: number | null;
  /** How many full top-ups the balance covers at today's gas price. */
  topUpsLeft: number | null;
  usdPrice: number | null;
  low: boolean;
  /** Sends in the last 24 hours, and the daily limit. */
  sent24h: number;
  dailySends: number;
}

export class BnbGasSponsor implements GasSponsor {
  readonly address: string;
  /** One send at a time, so two never read the same nonce. */
  private turn: Promise<unknown> = Promise.resolve();
  private readonly sentAt: number[] = [];
  /** Whether the low warning has been logged since the balance was last fine. */
  private warned = false;

  constructor(
    private readonly signer: EvmSigner,
    private readonly rpc: EvmRpc,
    private readonly prices: GasUsdPrices,
    private readonly opts: { dailySends: number; log?: (msg: string) => void; now?: () => number; pollMs?: number },
  ) {
    this.address = getAddress(signer.address);
  }

  static fromKey(privateKey: string, prices: GasUsdPrices, opts: { dailySends: number; rpc?: string; log?: (msg: string) => void }): BnbGasSponsor {
    return new BnbGasSponsor(keySigner(privateKey), jsonRpc(opts.rpc ?? BSC.rpc), prices, opts);
  }

  async usdPrice(): Promise<number | undefined> {
    const p = (await this.prices([BSC.gasPriceId!]))[BSC.gasPriceId!];
    return typeof p === "number" && Number.isFinite(p) && p > 0 ? p : undefined;
  }

  async sendCost(): Promise<bigint> {
    return TRANSFER_GAS * (await this.gasPrice());
  }

  private async gasPrice(): Promise<bigint> {
    const f = await this.rpc.fees();
    return (f.gasPrice * 12n + 9n) / 10n;
  }

  send(to: string, wei: bigint, signed: (hash: string) => void): Promise<{ status: "success" | "failed" | "pending"; hash?: string; error?: string }> {
    const run = this.turn.then(() => this.sendNow(to, wei, signed));
    this.turn = run.catch(() => {});
    return run;
  }

  /** The balance, and how many top-ups it covers at today's gas price. Logs a warning once when it runs low. */
  async status(): Promise<BnbGasStatus> {
    const t = this.now();
    const sent24h = this.sentAt.filter((at) => at > t - DAY_SECS).length;
    const [held, fees, price] = await Promise.all([
      this.rpc.balance(this.address).catch(() => null),
      this.rpc.fees().catch(() => null),
      this.usdPrice().catch(() => undefined),
    ]);
    // A top-up's budget, as the move prices it: base fee doubled plus the tip, else the gas price; and the send at 120% of the gas price.
    const per = fees ? TOPUP_GAS * (fees.baseFee !== undefined ? fees.baseFee * 2n + (fees.tip ?? 0n) : fees.gasPrice) + TRANSFER_GAS * ((fees.gasPrice * 12n + 9n) / 10n) : null;
    const left = held !== null && per !== null && per > 0n ? Number(held / per) : null;
    const low = left !== null && left < LOW_TOPUPS;
    if (low && !this.warned) {
      this.warned = true;
      this.opts.log?.(`Bitdrum's BNB account ${this.address} is low: about ${left} top-ups left. Send BNB to it on BNB Smart Chain, or moves from Stellar to BNB Smart Chain will stop sending BNB for fees.`);
    } else if (left !== null && !low) this.warned = false;
    return {
      address: this.address,
      bnb: held === null ? null : Number(held) / 1e18,
      perTopUpBnb: per === null ? null : Number(per) / 1e18,
      topUpsLeft: left,
      usdPrice: price ?? null,
      low,
      sent24h,
      dailySends: this.opts.dailySends,
    };
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Math.floor(Date.now() / 1000);
  }

  private async sendNow(to: string, wei: bigint, signed: (hash: string) => void): Promise<{ status: "success" | "failed" | "pending"; hash?: string; error?: string }> {
    const target = getAddress(to);
    if (wei <= 0n || wei > MAX_TOPUP_WEI) return { status: "failed", error: "That's more BNB than Bitdrum sends at once." };
    if (target === this.address) return { status: "failed", error: "That's Bitdrum's own BNB account." };
    const t = this.now();
    while (this.sentAt.length && this.sentAt[0]! <= t - DAY_SECS) this.sentAt.shift();
    if (this.sentAt.length >= this.opts.dailySends) {
      this.opts.log?.(`BNB sponsor: the daily limit of ${this.opts.dailySends} sends is reached`);
      return { status: "failed", error: "Bitdrum has sent as much BNB as it does in a day." };
    }
    const [gasPrice, held, nonce] = await Promise.all([this.gasPrice(), this.rpc.balance(this.address), this.rpc.nonce(this.address, "pending")]);
    if (held < wei + TRANSFER_GAS * gasPrice) {
      this.opts.log?.(`BNB sponsor ${this.address} is too low to send gas: top it up`);
      return { status: "failed", error: "Bitdrum's BNB account is too low right now." };
    }
    const raw = await this.signer.signTransaction({ type: 0, chainId: BSC.chainId, nonce, to: target, value: wei, data: "0x", gasLimit: TRANSFER_GAS, gasPrice });
    const tx = Transaction.from(raw);
    // Check what was signed before it can leave.
    if (tx.from !== this.address || tx.to !== target || tx.value !== wei || tx.data !== "0x" || tx.chainId !== BigInt(BSC.chainId) || tx.nonce !== nonce || !tx.hash) {
      throw new Error("The signed BNB transfer doesn't match. Nothing was sent.");
    }
    signed(tx.hash);
    this.sentAt.push(t);
    try {
      await this.rpc.sendRaw(raw);
    } catch (err) {
      this.opts.log?.(`BNB sponsor: sending ${tx.hash} failed: ${errorMessage(err)}`);
      // It may still be in a mempool: whether it landed is read from its receipt.
    }
    // Each send rechecks the balance, so the log warns as soon as it runs low.
    void this.status().catch(() => {});
    const until = Date.now() + RECEIPT_WAIT_MS;
    for (;;) {
      const r = await this.rpc.receipt(tx.hash).catch(() => null);
      if (r) return r.status === 1 ? { status: "success", hash: tx.hash } : { status: "failed", hash: tx.hash, error: "The BNB transfer reverted." };
      if (Date.now() >= until) return { status: "pending", hash: tx.hash };
      await new Promise((res) => setTimeout(res, this.opts.pollMs ?? 1_500));
    }
  }
}

/** BNB sent is rounded up to a millionth of a BNB. */
const TOPUP_STEP_WEI = 1_000_000_000_000n;

/**
 * The BNB to send a wallet that holds `held` so it has `need`, rounded up,
 * and what that and its sending cost in micro-dollars at CoinGecko's price,
 * rounded up. Undefined when the wallet already has enough. Refuses an
 * unusually large top-up, and one it can't price.
 */
export async function priceTopUp(gas: GasSponsor, held: bigint, need: bigint): Promise<{ wei: bigint; microUsd: bigint } | undefined> {
  if (held >= need) return undefined;
  const wei = ((need - held + TOPUP_STEP_WEI - 1n) / TOPUP_STEP_WEI) * TOPUP_STEP_WEI;
  if (wei > MAX_TOPUP_WEI) throw new UserError("BNB Smart Chain's network fees are unusually high right now. Nothing was sent. Try again later.");
  const [price, cost] = await Promise.all([gas.usdPrice().catch(() => undefined), gas.sendCost()]);
  if (price === undefined) throw new UserError("Bitdrum can't price BNB right now, so it can't charge for the network fees on BNB Smart Chain. Nothing was sent. Try again in a few minutes.");
  const perBnb = BigInt(Math.ceil(price * 1e6));
  return { wei, microUsd: ((wei + cost) * perBnb + 10n ** 18n - 1n) / 10n ** 18n };
}

let shared: { key: string; value: BnbGasSponsor } | undefined;

/** One per process, whichever wallet or page asks: its sends take turns for its nonce. */
export function sharedBnbSponsor(privateKey: string, prices: GasUsdPrices, opts: { dailySends: number; rpc?: string; log?: (msg: string) => void }): BnbGasSponsor {
  if (shared?.key !== privateKey) shared = { key: privateKey, value: BnbGasSponsor.fromKey(privateKey, prices, opts) };
  return shared.value;
}
