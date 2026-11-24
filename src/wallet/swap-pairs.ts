import { EVM_CHAINS } from "./evm-chains.js";

/**
 * What Bitdrum swaps, through Textile's RFQ venue: every token and pair that
 * Textile's address book lists on BNB Smart Chain and Celo. Every contract is
 * pinned here and its symbol and decimals were read on-chain, BNB Smart
 * Chain's on 2026-11-21 and Celo's on 2026-11-24. Two of Textile's printed
 * addresses had their capitals wrong (VGBP, VCHF), so these are checksummed
 * from the chain. Nothing the API returns can add to this list.
 *
 * Kept free of heavy imports: the payment service reads it.
 */

export interface SwapToken {
  symbol: string;
  address: string;
  decimals: number;
  /** What it is, in words, for people choosing what to swap. */
  name?: string;
  /** The chain's own gas coin, through its token contract (CELO on Celo): a swap must leave enough of it for gas. */
  gasCoin?: true;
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
  /** Where anyone can look a contract up. */
  explorer: string;
  tokens: SwapToken[];
  /** Textile's corridors on this chain, by symbol. A swap goes either way along one. */
  pairs: ReadonlyArray<readonly [string, string]>;
}

const usdtOn = (chain: string): SwapToken => ({ symbol: "USDT", address: EVM_CHAINS[chain]!.usdt, decimals: EVM_CHAINS[chain]!.decimals, name: "Tether US dollar" });

/** Celo's tokens besides USDT. Each trades against USDT, and cNGN also against G$. */
const CELO_TOKENS: SwapToken[] = [
  { symbol: "cNGN", address: "0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f", decimals: 6, name: "Nigerian naira" },
  { symbol: "USDC", address: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C", decimals: 6, name: "Circle US dollar" },
  { symbol: "USAT", address: "0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771", decimals: 6, name: "Tether America US dollar" },
  { symbol: "CELO", address: "0x471EcE3750Da237f93B8E339c536989b8978a438", decimals: 18, gasCoin: true, name: "Celo's own coin, which also pays its network fees" },
  { symbol: "WETH", address: "0xD221812de1BD094f35587EE8E174B07B6167D9Af", decimals: 18, name: "Ether, bridged to Celo" },
  { symbol: "G$", address: "0x62B8B11039FcfE5aB0C56E502b1C372A3d2a9c7A", decimals: 18, name: "GoodDollar" },
  { symbol: "wARS", address: "0x0DC4F92879B7670e5f4e4e6e3c801D229129D90D", decimals: 18, name: "Argentine peso" },
  { symbol: "wBRL", address: "0xD76f5Faf6888e24D9F04Bf92a0c8B921FE4390e0", decimals: 18, name: "Brazilian real" },
  { symbol: "wCOP", address: "0x8a1D45e102e886510e891d2Ec656a708991e2D76", decimals: 18, name: "Colombian peso" },
  { symbol: "COPM", address: "0xC92E8Fc2947E32F2B574CCA9F2F12097A71d5606", decimals: 18, name: "Colombian peso, from Minteo" },
  { symbol: "wMXN", address: "0x337E7456B420bD3481e7FA61fA9850343d610d34", decimals: 18, name: "Mexican peso" },
  { symbol: "IDRX", address: "0x18Bc5bcC660cf2B9cE3cd51a404aFe1a0cBD3C22", decimals: 2, name: "Indonesian rupiah" },
  { symbol: "VGBP", address: "0x7aE4265eCFC1F31bc0E112DfCFe3D78E01f4BB7f", decimals: 18, name: "British pound, from VNX" },
  { symbol: "VCHF", address: "0xC5ebEa9984C485EC5D58cA5a2D376620d93aF871", decimals: 18, name: "Swiss franc, from VNX" },
];

export const SWAP_VENUES: Readonly<Record<string, SwapVenue>> = Object.freeze({
  bsc: {
    chain: "bsc",
    reactor: "0xe03261c0436DB575F92F09EdDF3591E2566B7D97",
    validator: "0xBCA5E344077AaC751A1C548a45F28215bB7ec165",
    feeController: "0xeaf9cd187c51B2B7BFF3667D9A124c36A105F9F0",
    market: { defiLlama: "bsc", coinGecko: "binance-smart-chain" },
    explorer: "https://bscscan.com",
    tokens: [{ ...usdtOn("bsc"), name: "Tether US dollar (BSC-USD)" }, { symbol: "cNGN", address: "0xa8AEA66B361a8d53e8865c62D142167Af28Af058", decimals: 6, name: "Nigerian naira" }],
    pairs: [["cNGN", "USDT"]],
  },
  celo: {
    chain: "celo",
    reactor: "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3",
    validator: "0x10B9EbA3a175Df418a35CB8329a527691EE258C5",
    feeController: "0x356f4FBe18893997D2F893AE8860eD6060b4521d",
    market: { defiLlama: "celo", coinGecko: "celo" },
    explorer: "https://celoscan.io",
    tokens: [usdtOn("celo"), ...CELO_TOKENS],
    pairs: [...CELO_TOKENS.map((t) => [t.symbol, "USDT"] as const), ["cNGN", "G$"]],
  },
});

/** A pinned token by symbol, in any letter case. */
export function swapToken(venue: SwapVenue, symbol: string): SwapToken | undefined {
  return venue.tokens.find((t) => t.symbol.toLowerCase() === symbol.trim().toLowerCase());
}

/** Whether Textile trades these two tokens against each other on this chain. */
export function swapPair(venue: SwapVenue, a: SwapToken, b: SwapToken): boolean {
  return venue.pairs.some(([x, y]) => (x === a.symbol && y === b.symbol) || (x === b.symbol && y === a.symbol));
}

/** Every symbol Bitdrum swaps on any chain, for the swap tool's schema. */
export const SWAP_SYMBOLS: readonly string[] = [...new Set(Object.values(SWAP_VENUES).flatMap((v) => v.tokens.map((t) => t.symbol)))];

/** What a chain offers, in words: "between USDT and cNGN", or "between USDT and any of …, and between cNGN and G$". */
export function swapOffer(venue: SwapVenue): string {
  const partners = venue.pairs.filter((p) => p.includes("USDT")).map(([a, b]) => (a === "USDT" ? b : a));
  const others = venue.pairs.filter((p) => !p.includes("USDT")).map(([a, b]) => `between ${a} and ${b}`);
  const first = partners.length === 1 ? `between USDT and ${partners[0]}` : `between USDT and any of ${partners.slice(0, -1).join(", ")} or ${partners.at(-1)}`;
  return [first, ...others].join(", and ");
}

export interface SwapCatalogToken {
  symbol: string;
  name: string;
  /** What this token swaps with directly. Anything else goes through USDT. */
  swapsWith: string[];
  contract: string;
  explorer: string;
}

export interface SwapCatalogChain {
  chain: string;
  name: string;
  pairs: string[];
  tokens: SwapCatalogToken[];
}

/** Every swap Bitdrum offers, for people: by chain, most pairs first, with what each token is and where to check its contract. */
export function swapCatalog(): SwapCatalogChain[] {
  return Object.values(SWAP_VENUES)
    .map((v) => ({
      chain: v.chain,
      name: EVM_CHAINS[v.chain]!.name,
      pairs: v.pairs.map(([a, b]) => `${a} ↔ ${b}`),
      tokens: v.tokens.map((t) => ({
        symbol: t.symbol,
        name: t.name ?? t.symbol,
        swapsWith: v.pairs.filter((p) => p.includes(t.symbol)).map(([a, b]) => (a === t.symbol ? b : a)),
        contract: t.address,
        explorer: `${v.explorer}/token/${t.address}`,
      })),
    }))
    .sort((a, b) => b.pairs.length - a.pairs.length);
}

/** The same advice wherever the list is shown. */
export const SWAP_NOTES: readonly string[] = [
  "A pair that isn't listed takes two swaps through USDT. For example, USDC to cNGN on Celo is USDC to USDT, then USDT to cNGN.",
  "Textile's market makers decide what they quote, so a pair can have no price in one direction for a while. On Celo, Bitdrum then tries Uniswap.",
  "Every price is checked against CoinGecko and DefiLlama, Uniswap's too. Bitdrum won't swap at more than 2% worse than the market.",
  "Ask for a quote before you send a token to swap: it shows the price right now, and what to send.",
  "Each swap needs your passkey, and a little of the chain's gas coin for the network fee: CELO or USDT on Celo, BNB on BNB Smart Chain. A wallet holding only the token it swaps can't pay the fee.",
  "Only send a token to your Bitdrum address on the chain it's listed under, and check its contract address.",
];
