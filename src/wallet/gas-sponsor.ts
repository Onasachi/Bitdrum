import { Transaction, getAddress } from "ethers";
import { errorMessage } from "../errors.js";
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
const DAY_SECS = 86_400;

export class BnbGasSponsor implements GasSponsor {
  readonly address: string;
  /** One send at a time, so two never read the same nonce. */
  private turn: Promise<unknown> = Promise.resolve();
  private readonly sentAt: number[] = [];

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
    const until = Date.now() + RECEIPT_WAIT_MS;
    for (;;) {
      const r = await this.rpc.receipt(tx.hash).catch(() => null);
      if (r) return r.status === 1 ? { status: "success", hash: tx.hash } : { status: "failed", hash: tx.hash, error: "The BNB transfer reverted." };
      if (Date.now() >= until) return { status: "pending", hash: tx.hash };
      await new Promise((res) => setTimeout(res, this.opts.pollMs ?? 1_500));
    }
  }
}
