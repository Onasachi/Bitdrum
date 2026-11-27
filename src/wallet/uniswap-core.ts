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


export const ROUTER = new Interface([
  "function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)",
  "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results)",
]);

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
