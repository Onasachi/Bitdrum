/**
 * The pinned Uniswap deployments and the checks a swap call must pass. Pure:
 * no network or storage, so the passkey page runs the same check before it
 * signs a Uniswap swap that the server runs before it asks for a signature.
 */
import { Interface, dataLength, dataSlice, getAddress, solidityPacked } from "ethers";

export const FEE_TIERS: readonly number[] = [100, 500, 3000, 10000];
/** At most four pools: three tokens in between. G$ to cNGN takes four on Celo (G$, USDGLO, USDm, USDT, cNGN). */
export const MAX_HOPS = 4;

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
  /**
   * The chain's wrapped coin, where the coin itself isn't a token (WBNB on
   * BNB Smart Chain). Bitdrum never holds it: a route that ends there pays the
   * router, which unwraps all of it to the wallet in the same transaction.
   */
  wrappedNative?: string;
  /** Gas a swap's network fee cap is sized for on this chain. */
  swapGas: number;
}

/**
 * Celo's deployment, checked on-chain on 2026-11-24: the router's and the
 * quoter's `factory()` both return this factory, and each address has code.
 * 25,000 G$ through three pools used 684k gas on a Celo fork (G$ is a
 * Superfluid token, with costly transfers), and a fourth pool adds more.
 *
 * BNB Smart Chain's, checked the same way on 2026-12-02, plus the router's
 * `WETH9()` returning WBNB. It has no cNGN pool, so it isn't a fallback for
 * Textile there: it only buys BNB. Its USDT/WBNB pools held about 1.6 million
 * USDT that day and priced BNB within 0.06% of CoinGecko, from 1 to 1,000 USDT.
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
    swapGas: 1_000_000,
  },
  bsc: {
    factory: "0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7",
    quoter: "0x78D78E420Da98ad378D7799bE8f4AF69033EB077",
    router: "0xB971eF87ede563556b2ED4b1C0b0019111Dd85d2",
    multicall: "0xcA11bde05977b3631167028862bE2a173976CA11",
    hubs: [
      { symbol: "USDT", address: "0x55d398326f99059fF775485246999027B3197955" },
      { symbol: "USDC", address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d" },
      { symbol: "WBNB", address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c" },
    ],
    wrappedNative: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
    swapGas: 400_000,
  },
});


export const ROUTER = new Interface([
  "function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)",
  "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results)",
  "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
]);

const MULTICALL_FN = "multicall(uint256,bytes[])";
const UNWRAP_FN = "unwrapWETH9(uint256,address)";

/** Whether a swap buying `buy` must unwrap: it's the chain's wrapped coin, so the wallet gets the coin itself. */
export const unwraps = (d: UniswapDeployment, buy: string): boolean => d.wrappedNative !== undefined && same(buy, d.wrappedNative);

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

export const same = (a: string, b: string) => {
  try {
    return getAddress(a) === getAddress(b);
  } catch {
    return false;
  }
};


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

/**
 * The router call for a swap: exactly `amountIn` in, at least `minOut` out,
 * paid to `recipient`, void after `deadline` (unix seconds). A route ending at
 * the chain's wrapped coin pays the router, which then unwraps everything it
 * holds of it, at least `minOut`, to `recipient`: one transaction, so the coin
 * arrives or nothing moves.
 */
export function swapCall(d: UniswapDeployment, path: string, recipient: string, amountIn: bigint, minOut: bigint, deadline: number): { to: string; data: string } {
  const unwrap = unwraps(d, decodePath(path).tokens.at(-1)!);
  const swap = ROUTER.encodeFunctionData("exactInput", [[path, unwrap ? d.router : getAddress(recipient), amountIn, minOut]]);
  const calls = unwrap ? [swap, ROUTER.encodeFunctionData(UNWRAP_FN, [minOut, getAddress(recipient)])] : [swap];
  return { to: d.router, data: ROUTER.encodeFunctionData(MULTICALL_FN, [deadline, calls]) };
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
 * at least the approved minimum. Buying the chain's own coin, it must instead
 * be that swap paying the router, then one unwrap of at least the minimum to
 * this wallet, and nothing else. Bitdrum builds the call itself: this guards
 * against a mistake in that code, or a stored swap that was edited.
 */
export function checkSwapCall(d: UniswapDeployment, to: string, data: string, c: SwapCallCheck): void {
  const refuse = (why: string) => new Error(`The Uniswap swap failed Bitdrum's check (${why}).`);
  if (!same(to, d.router)) throw refuse("it doesn't call the pinned router");
  const unwrap = unwraps(d, c.buy);
  const plain = unwrap ? "it isn't one plain swap and unwrap" : "it isn't one plain swap";
  let calls: string[];
  try {
    const outer = ROUTER.parseTransaction({ data });
    if (!outer || outer.signature !== MULTICALL_FN) throw new Error("not multicall");
    calls = [...(outer.args[1] as string[])];
    if (calls.length !== (unwrap ? 2 : 1)) throw new Error("wrong number of calls");
    if (ROUTER.encodeFunctionData(MULTICALL_FN, [outer.args[0], calls]).toLowerCase() !== data.toLowerCase()) throw new Error("not canonical");
  } catch {
    throw refuse(plain);
  }
  const inner = calls[0]!;
  const call = ROUTER.parseTransaction({ data: inner });
  if (!call || call.name !== "exactInput") throw refuse("it isn't an exact-input swap");
  const p = call.args[0] as unknown as { path: string; recipient: string; amountIn: bigint; amountOutMinimum: bigint };
  if (ROUTER.encodeFunctionData("exactInput", [[p.path, p.recipient, p.amountIn, p.amountOutMinimum]]).toLowerCase() !== inner.toLowerCase()) throw refuse(plain);
  try {
    checkRoute(d, p.path, c.sell, c.buy);
  } catch (err) {
    throw refuse((err as Error).message.replace(/^The swap's route /, "its route ").replace(/\.$/, ""));
  }
  // Buying the coin, the router holds the wrapped token for the unwrap that follows.
  if (!same(p.recipient, unwrap ? d.router : c.recipient)) throw refuse("it pays someone else");
  if (p.amountIn !== c.amountIn) throw refuse("it spends a different amount than you approved");
  if (p.amountOutMinimum < c.minOut) throw refuse("its minimum is below the one you approved");
  if (!unwrap) return;
  const u = ROUTER.parseTransaction({ data: calls[1]! });
  if (!u || u.signature !== UNWRAP_FN) throw refuse("it doesn't pay the coin out to this wallet");
  const [amountMinimum, recipient] = u.args as unknown as [bigint, string];
  if (ROUTER.encodeFunctionData(UNWRAP_FN, [amountMinimum, recipient]).toLowerCase() !== calls[1]!.toLowerCase()) throw refuse(plain);
  if (!same(recipient, c.recipient)) throw refuse("it pays someone else");
  if (amountMinimum < c.minOut) throw refuse("its minimum is below the one you approved");
}
