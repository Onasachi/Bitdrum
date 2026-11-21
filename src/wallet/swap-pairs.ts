import { EVM_CHAINS } from "./evm-chains.js";

/**
 * What Bitdrum swaps, through Textile's RFQ venue. Every contract is pinned
 * here, from Textile's address book and read on-chain on 2026-11-21. Nothing
 * the API returns can add to this list.
 *
 * Kept free of heavy imports: the payment service reads it.
 */

export interface SwapToken {
  symbol: string;
  address: string;
  decimals: number;
}

export interface SwapVenue {
  /** Bitdrum's chain name, as in EVM_CHAINS. */
  chain: string;
  /** Textile's UniswapX LimitOrderReactor on this chain: the only contract a swap may call or be approved to. */
  reactor: string;
  /** The validation contract every Textile order on this chain names. It reserves an order for its taker. */
  validator: string;
  /** The reactor's protocol fee controller. */
  feeController: string;
  /** How independent price sources name this chain. */
  market: { defiLlama: string; coinGecko: string };
  tokens: SwapToken[];
}

const usdtOn = (chain: string): SwapToken => ({ symbol: "USDT", address: EVM_CHAINS[chain]!.usdt, decimals: EVM_CHAINS[chain]!.decimals });

export const SWAP_VENUES: Readonly<Record<string, SwapVenue>> = Object.freeze({
  bsc: {
    chain: "bsc",
    reactor: "0xe03261c0436DB575F92F09EdDF3591E2566B7D97",
    validator: "0xBCA5E344077AaC751A1C548a45F28215bB7ec165",
    feeController: "0xeaf9cd187c51B2B7BFF3667D9A124c36A105F9F0",
    market: { defiLlama: "bsc", coinGecko: "binance-smart-chain" },
    tokens: [usdtOn("bsc"), { symbol: "cNGN", address: "0xa8AEA66B361a8d53e8865c62D142167Af28Af058", decimals: 6 }],
  },
  celo: {
    chain: "celo",
    reactor: "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3",
    validator: "0x10B9EbA3a175Df418a35CB8329a527691EE258C5",
    feeController: "0x356f4FBe18893997D2F893AE8860eD6060b4521d",
    market: { defiLlama: "celo", coinGecko: "celo" },
    tokens: [usdtOn("celo"), { symbol: "cNGN", address: "0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f", decimals: 6 }],
  },
});

/** A pinned token by symbol, in any letter case. */
export function swapToken(venue: SwapVenue, symbol: string): SwapToken | undefined {
  return venue.tokens.find((t) => t.symbol.toLowerCase() === symbol.trim().toLowerCase());
}
