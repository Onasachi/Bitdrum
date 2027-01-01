import { UserError } from "../errors.js";
import type { SwapToken, SwapVenue } from "./swap-pairs.js";

/**
 * Market prices from sources that aren't Textile, so a compromised quote can't
 * set its own floor. Fails closed: with no independent price, nothing swaps.
 */

const TIMEOUT_MS = 8_000;
const CACHE_MS = 60_000;
/** A source older than this says nothing about the market now. */
const MAX_AGE_SECS = 2 * 3600;
/** Two sources further apart than this mean at least one is wrong. */
const MAX_SPLIT_BPS = 200;
const MAX_BODY = 256 * 1024;
/** Paycrest's names for the networks cNGN trades on. */
const PAYCREST_NETWORKS: Readonly<Record<string, string>> = { bsc: "bnb-smart-chain", celo: "celo" };
/** USDT amounts to ask Paycrest's rate for, in order: it has quoted some and refused others. */
const PAYCREST_SIZES = [20, 100, 5] as const;

export interface MarketRate {
  /** Whole `buy` tokens per whole `sell` token: the stricter of the sources. */
  rate: number;
  sources: string[];
}

/** Parses a JSON response, refusing one larger than `maxBytes` without reading the rest. */
export async function cappedJson(res: Response, maxBytes: number): Promise<unknown> {
  if (Number(res.headers.get("content-length") ?? 0) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error("response too large");
  }
  const reader = res.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

const usable = (price: unknown, at: unknown, nowSecs: number): price is number =>
  typeof price === "number" && Number.isFinite(price) && price > 0 && typeof at === "number" && nowSecs - at <= MAX_AGE_SECS;

export class MarketPrices {
  private readonly cache = new Map<string, { at: number; value: MarketRate }>();
  /** CoinGecko's public API takes one token per request and limits requests, so each token's price is shared by every pair. */
  private readonly geckoPrices = new Map<string, { at: number; usd: number }>();
  private readonly inFlight = new Map<string, Promise<MarketRate>>();

  constructor(
    private readonly doFetch: typeof fetch = (...args) => fetch(...args),
    private readonly now: () => number = () => Date.now(),
  ) {}

  private async json(url: string): Promise<unknown> {
    const res = await this.doFetch(url, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`status ${res.status}`);
    return cappedJson(res, MAX_BODY);
  }

  private async defiLlama(venue: SwapVenue, sell: SwapToken, buy: SwapToken): Promise<number | undefined> {
    const id = (t: SwapToken) => `${venue.market.defiLlama}:${t.address}`;
    const body = (await this.json(`https://coins.llama.fi/prices/current/${id(sell)},${id(buy)}?searchWidth=2h`)) as { coins?: Record<string, { price?: unknown; timestamp?: unknown; confidence?: unknown }> } | undefined;
    const coins = new Map(Object.entries(body?.coins ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const nowSecs = this.now() / 1000;
    const read = (t: SwapToken) => {
      const c = coins.get(id(t).toLowerCase());
      return c && usable(c.price, c.timestamp, nowSecs) && (typeof c.confidence !== "number" || c.confidence >= 0.9) ? c.price : undefined;
    };
    const [a, b] = [read(sell), read(buy)];
    return a !== undefined && b !== undefined ? a / b : undefined;
  }

  private async coinGecko(venue: SwapVenue, sell: SwapToken, buy: SwapToken): Promise<number | undefined> {
    const nowSecs = this.now() / 1000;
    // The public API takes one contract per request.
    const read = async (t: SwapToken) => {
      const address = t.address.toLowerCase();
      const key = `${venue.market.coinGecko}:${address}`;
      const hit = this.geckoPrices.get(key);
      if (hit && this.now() - hit.at < CACHE_MS) return hit.usd;
      const body = (await this.json(`https://api.coingecko.com/api/v3/simple/token_price/${venue.market.coinGecko}?contract_addresses=${address}&vs_currencies=usd&include_last_updated_at=true`)) as Record<string, { usd?: unknown; last_updated_at?: unknown }> | undefined;
      const c = body?.[address];
      if (!c || !usable(c.usd, c.last_updated_at, nowSecs)) return undefined;
      this.geckoPrices.set(key, { at: this.now(), usd: c.usd });
      return c.usd;
    };
    const [a, b] = await Promise.all([read(sell), read(buy)]);
    return a !== undefined && b !== undefined ? a / b : undefined;
  }

  /**
   * Naira per USDT from Paycrest's public rate, for cNGN (one Naira each) when CoinGecko and DefiLlama
   * can't price it. Both went unusable for cNGN for hours in late December 2026 (one stale, the other
   * under its confidence bar), which stopped every Busha payout. It isn't Textile's price, so a quote
   * still can't set its own floor. Paycrest prices some sizes and not others, so it asks a few.
   */
  private async paycrest(venue: SwapVenue, sell: SwapToken, buy: SwapToken): Promise<number | undefined> {
    const network = PAYCREST_NETWORKS[venue.chain];
    const pair = [sell.symbol, buy.symbol].sort().join("/");
    if (!network || pair !== "USDT/cNGN") return undefined;
    for (const size of PAYCREST_SIZES) {
      const body = (await this.json(`https://api.paycrest.io/v1/rates/USDT/${size}/NGN?network=${network}`).catch(() => undefined)) as { status?: unknown; data?: unknown } | undefined;
      const naira = body?.status === "success" && typeof body.data === "string" && /^\d{1,6}(\.\d{1,8})?$/.test(body.data) ? Number(body.data) : NaN;
      // A Naira rate outside this band is a broken reply, not the market.
      if (naira >= 200 && naira <= 20_000) return sell.symbol === "USDT" ? naira : 1 / naira;
    }
    return undefined;
  }

  /** The market rate for selling `sell` into `buy`. Throws rather than guess. */
  async rate(venue: SwapVenue, sell: SwapToken, buy: SwapToken): Promise<MarketRate> {
    const key = `${venue.chain}:${sell.symbol}:${buy.symbol}`;
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < CACHE_MS) return hit.value;
    const running = this.inFlight.get(key);
    if (running) return running;
    const read = this.read(venue, sell, buy, key).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, read);
    return read;
  }

  private async read(venue: SwapVenue, sell: SwapToken, buy: SwapToken, key: string): Promise<MarketRate> {
    // Buying cNGN is what every Busha payout does, and Paycrest's rate is what Nigerians really get for USDT.
    // CoinGecko's and DefiLlama's cNGN prices went stale, fell under their confidence bar, sat 2-3% above that
    // real rate and disagreed with each other by 8% in late December 2026, each time stopping every payout.
    // So that direction is held to Paycrest first, and to the other two only when Paycrest can't answer.
    if (sell.symbol === "USDT" && buy.symbol === "cNGN") {
      const naira = await this.paycrest(venue, sell, buy).catch(() => undefined);
      if (naira !== undefined) {
        const value = { rate: naira, sources: ["Paycrest's Naira rate"] };
        this.cache.set(key, { at: this.now(), value });
        return value;
      }
    }
    const [llama, gecko] = await Promise.all([this.defiLlama(venue, sell, buy).catch(() => undefined), this.coinGecko(venue, sell, buy).catch(() => undefined)]);
    const found = [...(gecko !== undefined ? [{ source: "CoinGecko", rate: gecko }] : []), ...(llama !== undefined ? [{ source: "DefiLlama", rate: llama }] : [])];
    if (found.length === 0 && !(sell.symbol === "USDT" && buy.symbol === "cNGN")) {
      const naira = await this.paycrest(venue, sell, buy).catch(() => undefined);
      if (naira !== undefined) found.push({ source: "Paycrest's Naira rate", rate: naira });
    }
    if (found.length === 0) throw new UserError("Bitdrum couldn't get an independent market price, so it won't swap right now. Nothing was swapped. Try again in a minute.");
    const high = Math.max(...found.map((f) => f.rate));
    const low = Math.min(...found.map((f) => f.rate));
    if ((high - low) * 10_000 > high * MAX_SPLIT_BPS) throw new UserError("The independent market prices disagree right now, so Bitdrum won't swap. Nothing was swapped. Try again later.");
    const value = { rate: high, sources: found.map((f) => f.source) };
    this.cache.set(key, { at: this.now(), value });
    return value;
  }
}

/** One per process: every wallet on the server shares these public APIs' rate limits. */
export const marketPrices = new MarketPrices();
