/**
 * CoinGecko's on-chain data for Solana tokens: prices, the token's facts
 * (mint and freeze authority, holders, honeypot flag, GeckoTerminal score),
 * its liquidity and pools, and a search by name. With COINGECKO_API_KEY it
 * calls CoinGecko's paid API; without one, or once the key stops working (the
 * hackathon's Analyst access ends on 31 Dec 2026), it calls GeckoTerminal's
 * free API, which serves the same on-chain data from CoinGecko.
 */

export const COINGECKO_PRO_API = "https://pro-api.coingecko.com/api/v3/onchain";
export const GECKOTERMINAL_API = "https://api.geckoterminal.com/api/v2";

export interface GeckoPool {
  /** The pool's address. */
  address: string;
  name: string;
  dex: string;
  liquidityUsd: number;
}

/** A token as CoinGecko describes it. Numbers are absent where CoinGecko has none. */
export interface GeckoToken {
  mint: string;
  name: string;
  symbol: string;
  decimals?: number;
  /** CoinGecko's own id, when the token is also listed on CoinGecko (not only on GeckoTerminal). */
  coinId?: string;
  priceUsd?: number;
  /** Total liquidity across its pools. */
  liquidityUsd?: number;
  volume24hUsd?: number;
  marketCapUsd?: number;
  fdvUsd?: number;
  topPools: GeckoPool[];
  /** CoinGecko's reading of the mint: whether someone can still mint more, or freeze holders. */
  mintAuthority?: "yes" | "no";
  freezeAuthority?: "yes" | "no";
  honeypot?: "yes" | "no" | "unknown";
  /** GeckoTerminal's 0–100 trust score. */
  gtScore?: number;
  holders?: { count?: number; top10Pct?: number };
  developerHoldingPct?: number;
}

export interface GeckoCandidate {
  mint: string;
  name: string;
  symbol: string;
  coinId?: string;
  /** Liquidity across the pools the search found for it. */
  liquidityUsd: number;
}

/** What Bitdrum asks CoinGecko. Tests swap in a fake. */
export interface SolanaTokenData {
  /** USD prices by mint. A mint CoinGecko can't price is missing. */
  prices(mints: string[]): Promise<Record<string, number>>;
  /** Undefined: CoinGecko doesn't know the token. */
  token(mint: string): Promise<GeckoToken | undefined>;
  search(query: string): Promise<GeckoCandidate[]>;
  /** Names the source in what Bitdrum shows: "CoinGecko API", or GeckoTerminal's free API once the key is gone. */
  readonly source: string;
}

const num = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const yesNo = (v: unknown): "yes" | "no" | undefined => (v === "yes" || v === "no" ? v : undefined);
const stripNetwork = (id: unknown) => (typeof id === "string" ? id.replace(/^solana_/, "") : "");

type Json = Record<string, unknown>;
type JsonApi = { data?: Json | Json[]; included?: Json[] };

export class CoinGeckoOnchain implements SolanaTokenData {
  private keyWorks: boolean;

  constructor(
    private readonly apiKey: string | undefined,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly log?: (msg: string) => void,
  ) {
    this.keyWorks = Boolean(apiKey);
  }

  get source(): string {
    return this.keyWorks ? "CoinGecko API" : "CoinGecko's on-chain data (GeckoTerminal API)";
  }

  async prices(mints: string[]): Promise<Record<string, number>> {
    const unique = [...new Set(mints)];
    if (unique.length === 0) return {};
    const body = await this.get(`/simple/networks/solana/token_price/${unique.join(",")}`);
    const attrs = (body.data as Json | undefined)?.attributes as Json | undefined;
    const raw = (attrs?.token_prices ?? {}) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const m of unique) {
      const p = num(raw[m]);
      if (p !== undefined && p > 0) out[m] = p;
    }
    return out;
  }

  async token(mint: string): Promise<GeckoToken | undefined> {
    let market: JsonApi;
    try {
      market = await this.get(`/networks/solana/tokens/${mint}?include=top_pools`);
    } catch (err) {
      if (err instanceof GeckoNotFound) return undefined;
      throw err;
    }
    // The facts can be missing for a brand-new token: the market data still counts.
    const info = await this.get(`/networks/solana/tokens/${mint}/info`).catch((err) => {
      if (err instanceof GeckoNotFound) return {} as JsonApi;
      throw err;
    });
    const a = ((market.data as Json | undefined)?.attributes ?? {}) as Json;
    const i = ((info.data as Json | undefined)?.attributes ?? {}) as Json;
    const holders = (i.holders ?? {}) as Json;
    const dist = (holders.distribution_percentage ?? {}) as Json;
    const volume = (a.volume_usd ?? {}) as Json;
    const topPools = (market.included ?? [])
      .filter((p) => p.type === "pool")
      .map((p): GeckoPool => {
        const pa = (p.attributes ?? {}) as Json;
        const dex = ((p.relationships as Json | undefined)?.dex as Json | undefined)?.data as Json | undefined;
        return { address: typeof pa.address === "string" ? pa.address : stripNetwork(p.id), name: String(pa.name ?? ""), dex: String(dex?.id ?? ""), liquidityUsd: num(pa.reserve_in_usd) ?? 0 };
      })
      .sort((x, y) => y.liquidityUsd - x.liquidityUsd)
      .slice(0, 3);
    return {
      mint,
      name: String(i.name ?? a.name ?? ""),
      symbol: String(i.symbol ?? a.symbol ?? ""),
      decimals: num(i.decimals ?? a.decimals),
      coinId: typeof (i.coingecko_coin_id ?? a.coingecko_coin_id) === "string" ? String(i.coingecko_coin_id ?? a.coingecko_coin_id) : undefined,
      priceUsd: num(a.price_usd),
      liquidityUsd: num(a.total_reserve_in_usd),
      volume24hUsd: num(volume.h24),
      marketCapUsd: num(a.market_cap_usd),
      fdvUsd: num(a.fdv_usd),
      topPools,
      mintAuthority: yesNo(i.mint_authority),
      freezeAuthority: yesNo(i.freeze_authority),
      honeypot: i.is_honeypot === "yes" || i.is_honeypot === "no" ? i.is_honeypot : i.is_honeypot === undefined ? undefined : "unknown",
      gtScore: num(i.gt_score),
      holders: holders.count === undefined && dist.top_10 === undefined ? undefined : { count: num(holders.count), top10Pct: num(dist.top_10) },
      developerHoldingPct: num(i.developer_holding_percentage),
    };
  }

  /** Tokens whose Solana pools match `query`, most liquid first. */
  async search(query: string): Promise<GeckoCandidate[]> {
    const body = await this.get(`/search/pools?query=${encodeURIComponent(query)}&network=solana&include=base_token`);
    const tokens = new Map<string, Json>();
    for (const t of body.included ?? []) if (t.type === "token") tokens.set(String(t.id), (t.attributes ?? {}) as Json);
    const byMint = new Map<string, GeckoCandidate>();
    for (const p of (Array.isArray(body.data) ? body.data : []) as Json[]) {
      const baseId = (((p.relationships as Json | undefined)?.base_token as Json | undefined)?.data as Json | undefined)?.id;
      const t = tokens.get(String(baseId));
      const mint = stripNetwork(baseId);
      if (!t || !mint) continue;
      const liquidity = num(((p.attributes ?? {}) as Json).reserve_in_usd) ?? 0;
      const seen = byMint.get(mint);
      if (seen) seen.liquidityUsd += liquidity;
      else byMint.set(mint, { mint, name: String(t.name ?? ""), symbol: String(t.symbol ?? ""), coinId: typeof t.coingecko_coin_id === "string" ? t.coingecko_coin_id : undefined, liquidityUsd: liquidity });
    }
    return [...byMint.values()].sort((a, b) => b.liquidityUsd - a.liquidityUsd).slice(0, 5);
  }

  private async get(path: string): Promise<JsonApi> {
    if (this.keyWorks) {
      const res = await this.fetch(`${COINGECKO_PRO_API}${path}`, { "x-cg-pro-api-key": this.apiKey! });
      // An expired or wrong key: use the free API from now on rather than failing every check.
      if (res.status === 401 || res.status === 403) {
        this.keyWorks = false;
        this.log?.(`CoinGecko's API refused the key (${res.status}): using GeckoTerminal's free API instead.`);
      } else return this.read(res);
    }
    return this.read(await this.fetch(`${GECKOTERMINAL_API}${path}`, {}));
  }

  private async fetch(url: string, headers: Record<string, string>): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.fetchFn(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(15_000) });
        if (res.status === 429 && attempt < 2) {
          await new Promise((r) => setTimeout(r, 1_000 * (attempt + 1)));
          continue;
        }
        return res;
      } catch (err) {
        if (attempt < 1) continue;
        throw new Error(`CoinGecko didn't answer: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async read(res: Response): Promise<JsonApi> {
    if (res.status === 404) throw new GeckoNotFound();
    if (!res.ok) throw new Error(`CoinGecko answered ${res.status}.`);
    return (await res.json()) as JsonApi;
  }
}

class GeckoNotFound extends Error {
  constructor() {
    super("CoinGecko doesn't know that token.");
  }
}

const shared = new Map<string, CoinGeckoOnchain>();

/** One client per key for the whole server, so every wallet shares its rate limit and learns together when the key stops working. */
export function sharedCoinGecko(apiKey: string | undefined, log?: (msg: string) => void): CoinGeckoOnchain {
  const id = apiKey ?? "";
  let c = shared.get(id);
  if (!c) {
    c = new CoinGeckoOnchain(apiKey, fetch, log);
    shared.set(id, c);
  }
  return c;
}

/** Where a person can see the same data CoinGecko gave Bitdrum. */
export const geckoLinks = (mint: string, coinId?: string) => ({
  geckoterminal: `https://www.geckoterminal.com/solana/tokens/${mint}`,
  ...(coinId ? { coingecko: `https://www.coingecko.com/en/coins/${coinId}` } : {}),
});

export const poolLink = (address: string) => `https://www.geckoterminal.com/solana/pools/${address}`;
