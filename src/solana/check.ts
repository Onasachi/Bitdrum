/**
 * A token check before buying: what CoinGecko's on-chain data and the chain
 * itself say about a Solana token, with Bitdrum's verdict. The chain is the
 * authority on what the mint allows (who can create more, who can freeze
 * holders); CoinGecko gives the market: price, liquidity, pools, holders,
 * honeypot flag and GeckoTerminal's score. Each figure comes with where to
 * see it.
 *
 * Refused (Bitdrum won't buy it): its issuer can freeze holders, CoinGecko
 * flags it as a honeypot, CoinGecko has no price for it, its pools hold under
 * $10,000, or it runs on Token-2022, whose issuers can add transfer fees,
 * default freezing or a delegate that takes tokens back. USDC and USDT are
 * the exception for authorities: their issuers hold both by design.
 * Warned (shown on the approval screen): someone can still mint more, the 10
 * largest holders own over half, a GeckoTerminal score under 30, or its
 * developer holds over 10%.
 */
import { UserError } from "../errors.js";
import { geckoLinks, poolLink, type GeckoCandidate, type GeckoToken, type SolanaTokenData } from "./coingecko.js";
import { isSolanaAddress } from "./keys.js";
import type { MintAccount, SolanaChain } from "./rpc.js";
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM, WSOL_MINT } from "./tx.js";

export interface KnownSolanaToken {
  symbol: string;
  mint: string;
  decimals: number;
  name: string;
  /** Who issues it: they can freeze and mint it by design. */
  issuer?: string;
  /** SOL itself: trades as wrapped SOL inside a swap, and arrives as SOL. */
  native?: true;
}

/** Tokens a swap can name by symbol. Mints from CoinGecko's listings, decimals checked on-chain (2026-12-04). */
export const KNOWN_SOLANA_TOKENS: readonly KnownSolanaToken[] = [
  { symbol: "SOL", mint: WSOL_MINT, decimals: 9, name: "Solana's own coin, which pays its network fees", native: true },
  { symbol: "USDC", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6, name: "USD Coin", issuer: "Circle" },
  { symbol: "USDT", mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals: 6, name: "Tether USD", issuer: "Tether" },
];

export const knownToken = (symbolOrMint: string): KnownSolanaToken | undefined => {
  const s = symbolOrMint.trim();
  return KNOWN_SOLANA_TOKENS.find((t) => t.mint === s || t.symbol.toLowerCase() === s.toLowerCase() || (t.native && s.toLowerCase() === "wsol"));
};

export const MIN_LIQUIDITY_USD = 10_000;
const TOP10_WARN_PCT = 50;
const GT_SCORE_WARN = 30;
const DEVELOPER_WARN_PCT = 10;

/** A Solana token, as a swap uses it. */
export interface SolanaToken {
  mint: string;
  symbol: string;
  name: string;
  decimals: number;
  /** TOKEN_PROGRAM or TOKEN_2022_PROGRAM. */
  program: string;
  native: boolean;
  /** Who issues it, for USDC and USDT. */
  issuer?: string;
  known: boolean;
}

export interface TokenCheck {
  token: SolanaToken;
  verdict: "ok" | "caution" | "refused";
  /** Why Bitdrum won't buy it. */
  refusals: string[];
  /** What the human should know before buying it. */
  warnings: string[];
  /** From the chain. */
  mintAuthority: string | null;
  freezeAuthority: string | null;
  market?: GeckoToken;
  source: string;
  links: { explorer: string; geckoterminal: string; coingecko?: string };
}

const pct = (n: number) => `${n.toFixed(1)}%`;
export const usd = (n: number) =>
  n >= 1_000_000 ? `$${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `$${(n / 1_000).toFixed(1)}K` : n >= 1 ? `$${n.toFixed(2)}` : `$${n.toPrecision(3)}`;

export class SolanaTokens {
  private readonly mints = new Map<string, MintAccount>();

  constructor(
    private readonly rpc: Pick<SolanaChain, "mint">,
    private readonly gecko: SolanaTokenData,
  ) {}

  /** A token named by a known symbol (SOL, USDC, USDT) or by its mint address, with its decimals from the chain. */
  async resolve(name: string): Promise<SolanaToken> {
    const known = knownToken(name);
    const mint = known?.mint ?? name.trim();
    if (!known && !isSolanaAddress(mint)) throw new UserError(`${name} isn't a Solana token Bitdrum can name by symbol (SOL, USDC or USDT). Give its mint address: check_solana_token finds it by name.`);
    const account = await this.mintAccount(mint);
    if (known && account.decimals !== known.decimals) throw new Error(`${known.symbol}'s mint reports ${account.decimals} decimals, not ${known.decimals}.`);
    return {
      mint,
      symbol: known?.symbol ?? "",
      name: known?.name ?? "",
      decimals: account.decimals,
      program: known?.native ? TOKEN_PROGRAM : account.program,
      native: Boolean(known?.native),
      ...(known?.issuer ? { issuer: known.issuer } : {}),
      known: Boolean(known),
    };
  }

  /**
   * Tokens whose Solana pools match a name or symbol, from CoinGecko's on-chain
   * search. A search's pool figures can be inflated by a scam pool's own price:
   * on 2026-12-06 a fake "Bonk" with $16.59 of liquidity showed $1.74M there,
   * ahead of the real one. So each is ranked by the liquidity CoinGecko reports
   * for the token itself, tokens CoinGecko lists first, and one that shares its
   * name with a listed token without being listed itself is flagged.
   */
  async search(query: string) {
    const found = await this.gecko.search(query);
    const own = await Promise.all(found.map((c) => this.gecko.token(c.mint).then((t) => t?.liquidityUsd, () => undefined)));
    const rows = found
      .map((c, i) => ({ c, liquidity: own[i], listed: Boolean(c.coinId) }))
      .sort((a, b) => Number(b.listed) - Number(a.listed) || (b.liquidity ?? -1) - (a.liquidity ?? -1));
    const names = (c: GeckoCandidate) => [c.symbol, c.name].map((s) => s.trim().toLowerCase()).filter(Boolean);
    return rows.map(({ c, liquidity, listed }) => {
      const twin = listed ? undefined : rows.find((r) => r.listed && names(r.c).some((n) => names(c).includes(n)));
      return {
        mint: c.mint,
        symbol: c.symbol,
        name: c.name,
        liquidity_usd: liquidity === undefined ? null : Math.round(liquidity),
        listed_on_coingecko: listed,
        ...(twin ? { warning: `It shares its name with ${twin.c.symbol} (${shortMint(twin.c.mint)}), which CoinGecko lists, but isn't listed itself: likely a lookalike.` } : {}),
        source: geckoLinks(c.mint, c.coinId).coingecko ?? geckoLinks(c.mint).geckoterminal,
      };
    });
  }

  /** The check for buying `token`. Never throws for a bad token: that's a refused verdict. */
  async check(token: SolanaToken): Promise<TokenCheck> {
    const [account, market] = await Promise.all([this.mintAccount(token.mint), this.gecko.token(token.mint)]);
    const named = { ...token, symbol: token.symbol || market?.symbol || shortMint(token.mint), name: token.name || market?.name || "" };
    const refusals: string[] = [];
    const warnings: string[] = [];
    const trusted = token.known;
    if (account.program === TOKEN_2022_PROGRAM && !token.native) {
      refusals.push("It runs on the Token-2022 program, whose issuers can add rules such as transfer fees, freezing by default or a delegate that takes tokens back. Bitdrum doesn't buy those yet.");
    }
    // A token borrowing a known one's name: the human could take it for the real one.
    const posing = !trusted && KNOWN_SOLANA_TOKENS.find((k) => [market?.symbol, market?.name].some((n) => n !== undefined && n.trim().toLowerCase() === k.symbol.toLowerCase()));
    if (posing) refusals.push(`It calls itself ${posing.symbol} but isn't ${posing.issuer ? `${posing.issuer}'s ` : ""}${posing.symbol} (${posing.mint}), so it could be mistaken for it.`);
    if (account.freezeAuthority && !trusted) refusals.push(`Its issuer can freeze holders' tokens (freeze authority ${account.freezeAuthority}), so you might not be able to sell it.`);
    if (account.mintAuthority && !trusted) warnings.push(`Its issuer can still create more of it (mint authority ${account.mintAuthority}), which would dilute holders.`);
    if (!market) refusals.push("CoinGecko has no data on it, so Bitdrum can't check its price or liquidity.");
    else {
      if (market.honeypot === "yes") refusals.push("CoinGecko flags it as a honeypot: people can buy it but not sell it.");
      if (market.priceUsd === undefined) refusals.push("CoinGecko has no price for it, so Bitdrum can't check what a swap should pay.");
      if (!trusted && (market.liquidityUsd ?? 0) < MIN_LIQUIDITY_USD) {
        refusals.push(`Its pools hold ${market.liquidityUsd === undefined ? "an unknown amount" : `only ${usd(market.liquidityUsd)}`}, under the ${usd(MIN_LIQUIDITY_USD)} Bitdrum needs to trade it without moving its price.`);
      }
      const top10 = market.holders?.top10Pct;
      if (top10 !== undefined && top10 > TOP10_WARN_PCT && !trusted) warnings.push(`Its 10 largest holders own ${pct(top10)} of it, so a few sellers could move its price.`);
      if (market.gtScore !== undefined && market.gtScore < GT_SCORE_WARN && !trusted) warnings.push(`GeckoTerminal scores it ${Math.round(market.gtScore)} out of 100.`);
      if (market.developerHoldingPct !== undefined && market.developerHoldingPct > DEVELOPER_WARN_PCT && !trusted) warnings.push(`Its developer holds ${pct(market.developerHoldingPct)} of it.`);
      // The chain decides; say so when CoinGecko reads it differently.
      const said = (v: "yes" | "no" | undefined, live: boolean) => v !== undefined && (v === "yes") !== live;
      if (said(market.mintAuthority, Boolean(account.mintAuthority)) || said(market.freezeAuthority, Boolean(account.freezeAuthority))) {
        warnings.push("CoinGecko's record of who controls this token differs from the chain's. Bitdrum goes by the chain.");
      }
    }
    return {
      token: named,
      verdict: refusals.length > 0 ? "refused" : warnings.length > 0 ? "caution" : "ok",
      refusals,
      warnings,
      mintAuthority: account.mintAuthority,
      freezeAuthority: account.freezeAuthority,
      ...(market ? { market } : {}),
      source: this.gecko.source,
      links: { explorer: `https://solscan.io/token/${token.mint}`, ...geckoLinks(token.mint, market?.coinId) },
    };
  }

  private async mintAccount(mint: string): Promise<MintAccount> {
    const cached = this.mints.get(mint);
    if (cached) return cached;
    const account = await this.rpc.mint(mint).catch((err) => {
      throw new UserError(`${mint} isn't a token mint on Solana (${err instanceof Error ? err.message : String(err)}).`);
    });
    if (!account) throw new UserError(`No token ${mint} exists on Solana.`);
    // Authorities can change, so only the decimals and program are kept long: re-read for checks.
    this.mints.set(mint, account);
    setTimeout(() => this.mints.delete(mint), 60_000).unref?.();
    return account;
  }
}

export const shortMint = (mint: string) => `${mint.slice(0, 4)}…${mint.slice(-4)}`;

/** A check as the agent sees it: every figure with where it comes from. */
export function checkView(c: TokenCheck) {
  const m = c.market;
  return {
    token: { mint: c.token.mint, symbol: c.token.symbol, name: c.token.name, decimals: c.token.decimals, ...(c.token.issuer ? { issuer: c.token.issuer } : {}) },
    verdict: c.verdict,
    ...(c.refusals.length > 0 ? { refused_because: c.refusals } : {}),
    ...(c.warnings.length > 0 ? { warnings: c.warnings } : {}),
    on_chain: {
      mint_authority: c.mintAuthority ?? "none: nobody can create more",
      freeze_authority: c.freezeAuthority ?? "none: nobody can freeze holders",
      source: c.links.explorer,
    },
    ...(m
      ? {
          market: {
            ...(m.priceUsd !== undefined ? { price_usd: m.priceUsd } : {}),
            ...(m.liquidityUsd !== undefined ? { liquidity_usd: Math.round(m.liquidityUsd) } : {}),
            ...(m.volume24hUsd !== undefined ? { volume_24h_usd: Math.round(m.volume24hUsd) } : {}),
            ...(m.marketCapUsd !== undefined ? { market_cap_usd: Math.round(m.marketCapUsd) } : {}),
            ...(m.holders?.count !== undefined ? { holders: m.holders.count } : {}),
            ...(m.holders?.top10Pct !== undefined ? { top_10_holders_pct: Number(m.holders.top10Pct.toFixed(2)) } : {}),
            ...(m.gtScore !== undefined ? { geckoterminal_score: Math.round(m.gtScore) } : {}),
            ...(m.honeypot !== undefined ? { honeypot: m.honeypot } : {}),
            top_pools: m.topPools.map((p) => ({ name: p.name, dex: p.dex, liquidity_usd: Math.round(p.liquidityUsd), source: poolLink(p.address) })),
            source: c.links.coingecko ?? c.links.geckoterminal,
          },
        }
      : {}),
    data_from: c.source,
  };
}

/** The check in one line per fact, for the approval screen. */
export function checkRows(c: TokenCheck): Array<{ label: string; value: string }> {
  const m = c.market;
  const rows = [
    { label: "Freeze authority", value: c.freezeAuthority ? (c.token.issuer ? `${c.token.issuer} (as for any ${c.token.symbol})` : "live: its issuer can freeze holders") : "none" },
    { label: "Mint authority", value: c.mintAuthority ? (c.token.issuer ? `${c.token.issuer} (as for any ${c.token.symbol})` : "live: more can be created") : "none" },
  ];
  if (m?.liquidityUsd !== undefined) rows.push({ label: "Liquidity", value: `${usd(m.liquidityUsd)} in its pools` });
  if (m?.holders?.top10Pct !== undefined) rows.push({ label: "Top 10 holders", value: `own ${pct(m.holders.top10Pct)}` });
  if (m?.gtScore !== undefined) rows.push({ label: "GeckoTerminal score", value: `${Math.round(m.gtScore)} out of 100` });
  return rows;
}
