import { Interface, dataLength, dataSlice, getAddress, solidityPacked } from "ethers";
import { RpcError, type EvmRpc } from "./evm.js";

/**
 * Uniswap v3, where Bitdrum swaps when Textile has no usable price.
 *
 * Bitdrum finds the route and prices it with Uniswap's own quoter contract,
 * reading the chain, with no API in between. It builds the swap transaction
 * itself, so nothing outside the wallet writes the call it signs. A route may
 * only pass through the pinned tokens below, the transaction may only call
 * the pinned router, and the router refuses on-chain to pay less than the
 * minimum the human approved.
 */

export interface UniswapDeployment {
  factory: string;
  /** QuoterV2: prices a route by simulating it. */
  quoter: string;
  /** SwapRouter02: the only contract a fallback swap calls or approves. */
  router: string;
  /** Multicall3, for reading many pools in one request. */
  multicall: string;
  /** Tokens a route may pass through, besides the two being swapped. */
  hubs: ReadonlyArray<{ symbol: string; address: string }>;
}

/**
 * Celo's deployment, checked on-chain on 2026-11-24: the router's and the
 * quoter's `factory()` both return this factory, and each address has code.
 * BNB Smart Chain has no Uniswap v3 cNGN/USDT pool, so it has no fallback.
 */
export const UNISWAP: Readonly<Record<string, UniswapDeployment>> = Object.freeze({
  celo: {
    factory: "0xAfE208a311B21f13EF87E33A90049fC17A7acDEc",
    quoter: "0x82825d0554fA07f7FC52Ab63c961F330fdEFa8E8",
    router: "0x5615CDAb10dc425a742d643d949a7F474C01abc4",
    multicall: "0xcA11bde05977b3631167028862bE2a173976CA11",
    hubs: [
      { symbol: "USDT", address: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e" },
      { symbol: "USDC", address: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C" },
      { symbol: "USDm", address: "0x765DE816845861e75A25fCA122bb6898B8B1282a" },
      { symbol: "USDGLO", address: "0x4F604735c1cF31399C6E711D5962b2B3E0225AD3" },
      { symbol: "CELO", address: "0x471EcE3750Da237f93B8E339c536989b8978a438" },
    ],
  },
});

/** Uniswap v3's fee tiers, in hundredths of a basis point: 0.01%, 0.05%, 0.3%, 1%. */
export const FEE_TIERS: readonly number[] = [100, 500, 3000, 10000];
/** At most four pools: three tokens in between. G$ to cNGN takes four on Celo (G$, USDGLO, USDm, USDT, cNGN). */
const MAX_HOPS = 4;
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
const ROUTER = new Interface([
  "function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)",
  "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results)",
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

export function encodePath(tokens: readonly string[], fees: readonly number[]): string {
  if (tokens.length !== fees.length + 1 || fees.length === 0) throw new Error("A path needs one fee between each pair of tokens.");
  const types: string[] = [];
  const values: Array<string | number> = [];
  tokens.forEach((t, i) => {
    types.push("address");
    values.push(getAddress(t));
    if (i < fees.length) {
      types.push("uint24");
      values.push(fees[i]!);
    }
  });
  return solidityPacked(types, values);
}

export function decodePath(path: string): { tokens: string[]; fees: number[] } {
  const n = dataLength(path);
  if (n < 43 || (n - 20) % 23 !== 0) throw new Error("Not a Uniswap path.");
  const tokens: string[] = [getAddress(dataSlice(path, 0, 20))];
  const fees: number[] = [];
  for (let at = 20; at < n; at += 23) {
    fees.push(Number(BigInt(dataSlice(path, at, at + 3))));
    tokens.push(getAddress(dataSlice(path, at + 3, at + 23)));
  }
  return { tokens, fees };
}

/** The pools' fees along a route, added up, in basis points: 0.05% + 0.01% + 0.01% is 7. */
export const routeFeeBps = (path: string): number => decodePath(path).fees.reduce((s, f) => s + f, 0) / 100;

const same = (a: string, b: string) => {
  try {
    return getAddress(a) === getAddress(b);
  } catch {
    return false;
  }
};

/**
 * Refuses a route Bitdrum didn't build from its pins: it must start at the
 * sold token and end at the bought one, pass only through the pinned hubs,
 * use real fee tiers, visit no token twice and take at most three pools.
 */
export function checkRoute(d: UniswapDeployment, path: string, sell: string, buy: string): { tokens: string[]; fees: number[] } {
  let r: { tokens: string[]; fees: number[] };
  try {
    r = decodePath(path);
  } catch {
    throw new Error("The swap's route can't be read.");
  }
  if (r.fees.length > MAX_HOPS) throw new Error("The swap's route is too long.");
  if (!same(r.tokens[0]!, sell) || !same(r.tokens.at(-1)!, buy)) throw new Error("The swap's route doesn't go from the sold token to the bought one.");
  if (!r.fees.every((f) => FEE_TIERS.includes(f))) throw new Error("The swap's route names an unknown pool fee.");
  if (!r.tokens.slice(1, -1).every((t) => d.hubs.some((h) => same(h.address, t)))) throw new Error("The swap's route passes through a token Bitdrum doesn't route through.");
  if (new Set(r.tokens.map((t) => getAddress(t))).size !== r.tokens.length) throw new Error("The swap's route visits a token twice.");
  return r;
}

/** The router call for a swap: exactly `amountIn` in, at least `minOut` out, paid to `recipient`, void after `deadline` (unix seconds). */
export function swapCall(d: UniswapDeployment, path: string, recipient: string, amountIn: bigint, minOut: bigint, deadline: number): { to: string; data: string } {
  const inner = ROUTER.encodeFunctionData("exactInput", [[path, getAddress(recipient), amountIn, minOut]]);
  return { to: d.router, data: ROUTER.encodeFunctionData("multicall(uint256,bytes[])", [deadline, [inner]]) };
}

export interface SwapCallCheck {
  sell: string;
  buy: string;
  recipient: string;
  amountIn: bigint;
  minOut: bigint;
}

/**
 * Reads a router call back and refuses it unless it is exactly one
 * exactInput on a pinned route, for the approved amount, paying this wallet
 * at least the approved minimum. Bitdrum builds the call itself: this guards
 * against a mistake in that code, or a stored swap that was edited.
 */
export function checkSwapCall(d: UniswapDeployment, to: string, data: string, c: SwapCallCheck): void {
  const refuse = (why: string) => new Error(`The Uniswap swap failed Bitdrum's check (${why}).`);
  if (!same(to, d.router)) throw refuse("it doesn't call the pinned router");
  let inner: string;
  try {
    const outer = ROUTER.parseTransaction({ data });
    if (!outer || outer.signature !== "multicall(uint256,bytes[])") throw new Error("not multicall");
    const calls = outer.args[1] as string[];
    if (calls.length !== 1) throw new Error("not one call");
    inner = calls[0]!;
    if (ROUTER.encodeFunctionData("multicall(uint256,bytes[])", [outer.args[0], [inner]]).toLowerCase() !== data.toLowerCase()) throw new Error("not canonical");
  } catch {
    throw refuse("it isn't one plain swap");
  }
  const call = ROUTER.parseTransaction({ data: inner });
  if (!call || call.name !== "exactInput") throw refuse("it isn't an exact-input swap");
  const p = call.args[0] as unknown as { path: string; recipient: string; amountIn: bigint; amountOutMinimum: bigint };
  if (ROUTER.encodeFunctionData("exactInput", [[p.path, p.recipient, p.amountIn, p.amountOutMinimum]]).toLowerCase() !== inner.toLowerCase()) throw refuse("it isn't one plain swap");
  try {
    checkRoute(d, p.path, c.sell, c.buy);
  } catch (err) {
    throw refuse((err as Error).message.replace(/^The swap's route /, "its route ").replace(/\.$/, ""));
  }
  if (!same(p.recipient, c.recipient)) throw refuse("it pays someone else");
  if (p.amountIn !== c.amountIn) throw refuse("it spends a different amount than you approved");
  if (p.amountOutMinimum < c.minOut) throw refuse("its minimum is below the one you approved");
}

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
