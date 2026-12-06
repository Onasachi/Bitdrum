import type { SolanaArrival } from "../wallet/types.js";
import { knownToken } from "./check.js";
import type { SolanaTokenData } from "./coingecko.js";
import type { SolanaChain } from "./rpc.js";
import { WSOL_MINT } from "./tx.js";

const USDT = knownToken("USDT")!.mint;

/**
 * This wallet's Solana address as the far end of a move from Celo or BNB
 * Smart Chain: Layerswap delivers Solana USDT there, and SOL for its fees.
 * What arrived is read from Solana itself, never taken from Layerswap, and the
 * SOL a move buys is valued at CoinGecko's price.
 */
export class WalletOnSolana implements SolanaArrival {
  readonly usdt = USDT;

  constructor(
    readonly address: string,
    private readonly rpc: Pick<SolanaChain, "balance" | "landed">,
    private readonly gecko: Pick<SolanaTokenData, "prices">,
  ) {}

  lamports(): Promise<bigint> {
    return this.rpc.balance(this.address);
  }

  async received(signature: string): Promise<{ usdt: bigint; lamports: bigint } | undefined> {
    const t = await this.rpc.landed(signature, this.address);
    if (!t) return undefined;
    if (t.err) return { usdt: 0n, lamports: 0n };
    const usdt = (t.tokensAfter.get(USDT) ?? 0n) - (t.tokensBefore.get(USDT) ?? 0n);
    const lamports = t.solAfter - t.solBefore;
    return { usdt: usdt > 0n ? usdt : 0n, lamports: lamports > 0n ? lamports : 0n };
  }

  async solPrice(): Promise<number | undefined> {
    const price = (await this.gecko.prices([WSOL_MINT]))[WSOL_MINT];
    return typeof price === "number" && Number.isFinite(price) && price > 0 ? price : undefined;
  }
}
