import { Interface, dataLength, getAddress } from "ethers";
import { RpcError, type EvmRpc } from "./evm.js";
import { FEE_TIERS, UNISWAP, encodePath, same, type UniswapDeployment } from "./uniswap-core.js";

export { FEE_TIERS, UNISWAP, checkRoute, checkSwapCall, decodePath, encodePath, routeFeeBps, swapCall, unwraps, type SwapCallCheck, type UniswapDeployment } from "./uniswap-core.js";

/**
 * Uniswap v3, where Bitdrum swaps on Celo when Textile has no usable price,
 * and where it buys BNB on BNB Smart Chain, which Textile doesn't trade.
 *
 * Bitdrum finds the route and prices it with Uniswap's own quoter contract,
 * reading the chain, with no API in between. It builds the swap transaction
 * itself, so nothing outside the wallet writes the call it signs. A route may
 * only pass through the pinned tokens below, the transaction may only call
 * the pinned router, and the router refuses on-chain to pay less than the
 * minimum the human approved.
 */


/** Uniswap v3's fee tiers, in hundredths of a basis point: 0.01%, 0.05%, 0.3%, 1%. */
/** Pools tried per pair at a route's two ends, deepest first: the deepest at today's price can still be nearly empty on one side. */
const END_POOLS = 2;
/**
 * Routes priced per request. Many nodes allow a read no more gas than one
 * block holds (30 million on Celo), and one route through a nearly empty pool
 * can need most of that: 25 G$ routes needed over 30 million on 2026-11-24,
 * 13 of them 7.4 million. A request the node refuses is split in half.
 */
const QUOTES_PER_CALL = 8;
const MAX_ROUTES = 150;
/** Which pools exist barely changes. Their depth is read fresh for every price. */
const POOL_LIST_MS = 6 * 60 * 60 * 1000;

const FACTORY = new Interface(["function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)"]);
const POOL = new Interface(["function liquidity() view returns (uint128)"]);
const QUOTER = new Interface([
  "function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)",
]);
const MULTICALL = new Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);
const ZERO = "0x0000000000000000000000000000000000000000";

export interface UniswapRoute {
  tokens: string[];
  fees: number[];
  /** Uniswap's packed path: token, fee, token, … */
  path: string;
  amountOut: bigint;
}

/** Prices routes. A fake stands in for it in tests. */
export interface UniswapPricer {
  /** The best-paying route for `amountIn` of `sell`, or undefined when no pool path prices it. */
  bestRoute(chain: string, sell: string, buy: string, amountIn: bigint): Promise<UniswapRoute | undefined>;
  /** What one route pays now. Throws if it can't be priced. */
  quotePath(chain: string, path: string, amountIn: bigint): Promise<bigint>;
}



/**
 * Refuses a route Bitdrum didn't build from its pins: it must start at the
 * sold token and end at the bought one, pass only through the pinned hubs,
 * use real fee tiers, visit no token twice and take at most three pools.
 */

/** Route finding and prices from Uniswap's contracts, over the wallet's own RPC. */
export class UniswapV3 implements UniswapPricer {
  private readonly pools = new Map<string, { at: number; byPair: Map<string, Array<{ fee: number; pool: string }>> }>();

  constructor(
    private readonly rpcFor: (chain: string) => EvmRpc,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /**
   * One request for many reads. A read that fails comes back undefined. When
   * the node refuses the request, typically out of gas, it's split in half
   * until each part fits, and a read that can't fit alone is left out. The
   * node not answering at all is thrown, so a down node isn't asked again and again.
   */
  private async many(rpc: EvmRpc, d: UniswapDeployment, calls: Array<{ target: string; data: string }>): Promise<Array<string | undefined>> {
    if (calls.length === 0) return [];
    try {
      const out = await rpc.call(d.multicall, MULTICALL.encodeFunctionData("aggregate3", [calls.map((c) => [c.target, true, c.data])]));
      const [results] = MULTICALL.decodeFunctionResult("aggregate3", out) as unknown as [Array<{ success: boolean; returnData: string }>];
      if (results.length !== calls.length) throw new Error("Multicall3 answered for the wrong number of reads.");
      return results.map((r) => (r.success && dataLength(r.returnData) > 0 ? r.returnData : undefined));
    } catch (err) {
      if (!(err instanceof RpcError)) throw err;
      if (calls.length === 1) return [undefined];
      const half = Math.ceil(calls.length / 2);
      return [...(await this.many(rpc, d, calls.slice(0, half))), ...(await this.many(rpc, d, calls.slice(half)))];
    }
  }

  private pairKey = (a: string, b: string) => [getAddress(a), getAddress(b)].sort().join("|");

  /** Every pool between any two of `tokens`, read from the factory and kept a few hours. */
  private async poolsBetween(chain: string, rpc: EvmRpc, d: UniswapDeployment, tokens: string[]): Promise<Map<string, Array<{ fee: number; pool: string }>>> {
    const cache = this.pools.get(chain);
    const fresh = cache && this.now() - cache.at < POOL_LIST_MS ? cache.byPair : new Map<string, Array<{ fee: number; pool: string }>>();
    const wanted: Array<{ key: string; a: string; b: string; fee: number }> = [];
    for (let i = 0; i < tokens.length; i++) {
      for (let j = i + 1; j < tokens.length; j++) {
        const key = this.pairKey(tokens[i]!, tokens[j]!);
        if (!fresh.has(key)) for (const fee of FEE_TIERS) wanted.push({ key, a: tokens[i]!, b: tokens[j]!, fee });
      }
    }
    if (wanted.length > 0) {
      const found = await this.many(rpc, d, wanted.map((w) => ({ target: d.factory, data: FACTORY.encodeFunctionData("getPool", [w.a, w.b, w.fee]) })));
      for (const w of wanted) if (!fresh.has(w.key)) fresh.set(w.key, []);
      wanted.forEach((w, i) => {
        const hex = found[i];
        if (!hex) return;
        const [pool] = FACTORY.decodeFunctionResult("getPool", hex) as unknown as [string];
        if (!same(pool, ZERO)) fresh.get(w.key)!.push({ fee: w.fee, pool: getAddress(pool) });
      });
      this.pools.set(chain, { at: cache && fresh === cache.byPair ? cache.at : this.now(), byPair: fresh });
    }
    return fresh;
  }

  async bestRoute(chain: string, sell: string, buy: string, amountIn: bigint): Promise<UniswapRoute | undefined> {
    const d = UNISWAP[chain];
    if (!d || amountIn <= 0n) return undefined;
    const rpc = this.rpcFor(chain);
    const from = getAddress(sell);
    const to = getAddress(buy);
    const hubs = d.hubs.map((h) => getAddress(h.address)).filter((h) => h !== from && h !== to);
    const pools = await this.poolsBetween(chain, rpc, d, [from, to, ...hubs]);

    // Each pair's pools with liquidity at today's price, deepest first, read now.
    const all = [...pools.entries()].flatMap(([key, list]) => list.map((p) => ({ key, ...p })));
    const depth = await this.many(rpc, d, all.map((p) => ({ target: p.pool, data: POOL.encodeFunctionData("liquidity") })));
    const ranked = new Map<string, Array<{ fee: number; liquidity: bigint }>>();
    all.forEach((p, i) => {
      const hex = depth[i];
      if (!hex) return;
      const [liquidity] = POOL.decodeFunctionResult("liquidity", hex) as unknown as [bigint];
      if (liquidity > 0n) ranked.set(p.key, [...(ranked.get(p.key) ?? []), { fee: p.fee, liquidity }]);
    });
    for (const list of ranked.values()) list.sort((a, b) => (b.liquidity > a.liquidity ? 1 : b.liquidity < a.liquidity ? -1 : 0));
    const fees = (a: string, b: string, n: number) => (ranked.get(this.pairKey(a, b)) ?? []).slice(0, n).map((p) => p.fee);

    // Every way through the hubs. A route's two ends touch the swapped tokens, whose pools vary most, so
    // those try two pools each; between hubs (deep stablecoin and CELO pools) the deepest is used.
    const candidates: Array<{ tokens: string[]; fees: number[] }> = [];
    const add = (tokens: string[], options: number[][]) => {
      let combos: number[][] = [[]];
      for (const o of options) combos = combos.flatMap((c) => o.map((f) => [...c, f]));
      for (const c of combos) candidates.push({ tokens, fees: c });
    };
    add([from, to], [fees(from, to, FEE_TIERS.length)]);
    for (const h of hubs) add([from, h, to], [fees(from, h, END_POOLS), fees(h, to, END_POOLS)]);
    for (const h1 of hubs) {
      for (const h2 of hubs) {
        if (h1 === h2) continue;
        add([from, h1, h2, to], [fees(from, h1, END_POOLS), fees(h1, h2, 1), fees(h2, to, END_POOLS)]);
        for (const h3 of hubs) {
          if (h3 !== h1 && h3 !== h2) add([from, h1, h2, h3, to], [fees(from, h1, 1), fees(h1, h2, 1), fees(h2, h3, 1), fees(h3, to, 1)]);
        }
      }
    }
    // Shorter routes first, so a cap drops the longest.
    const routes = candidates.slice(0, MAX_ROUTES);
    if (routes.length === 0) return undefined;

    const paths = routes.map((c) => encodePath(c.tokens, c.fees));
    const chunks: string[][] = [];
    for (let i = 0; i < paths.length; i += QUOTES_PER_CALL) chunks.push(paths.slice(i, i + QUOTES_PER_CALL));
    // Side by side: each request is its own simulation, and one after another took up to 20 seconds on forno.
    const answers = await Promise.all(chunks.map((chunk) => this.many(rpc, d, chunk.map((path) => ({ target: d.quoter, data: QUOTER.encodeFunctionData("quoteExactInput", [path, amountIn]) })))));
    const quotes = answers.flat();
    let best: UniswapRoute | undefined;
    quotes.forEach((hex, i) => {
      if (!hex) return;
      const [amountOut] = QUOTER.decodeFunctionResult("quoteExactInput", hex) as unknown as [bigint];
      if (amountOut > 0n && (!best || amountOut > best.amountOut)) best = { ...routes[i]!, path: paths[i]!, amountOut };
    });
    return best;
  }

  async quotePath(chain: string, path: string, amountIn: bigint): Promise<bigint> {
    const d = UNISWAP[chain];
    if (!d) throw new Error(`No Uniswap deployment on ${chain}.`);
    const out = await this.rpcFor(chain).call(d.quoter, QUOTER.encodeFunctionData("quoteExactInput", [path, amountIn]));
    const [amountOut] = QUOTER.decodeFunctionResult("quoteExactInput", out) as unknown as [bigint];
    return amountOut;
  }
}
