/**
 * The page's last check: before it signs anything, the request must fit the
 * plan the human approved (plan.ts). It refuses what a compromised server
 * could ask for: another recipient, a larger amount, another token or chain,
 * an approval above the swap, a contract Bitdrum doesn't know, more gas than
 * approved, or anything after the approval has expired. Pure: no network, so
 * it runs in the page and in Node tests alike, and swaps go through the same
 * checks the server already runs (swap-check.ts, uniswap-core.ts).
 */
import { AbiCoder, Interface, dataLength, getAddress, toBigInt } from "ethers";
import { CIP64_TYPE } from "../wallet/celo-tx.js";
import { EVM_CHAINS } from "../wallet/evm-chains.js";
import { LAYERSWAP_DEPOSIT_ADDRESSES, TRON_GASFREE_PINS } from "../wallet/pins.js";
import { ORDER, REACTOR, checkSwapTx, type DecodedOrder } from "../wallet/swap-check.js";
import { SWAP_VENUES, type SwapVenue } from "../wallet/swap-pairs.js";
import { UNISWAP, checkSwapCall, type UniswapDeployment } from "../wallet/uniswap-core.js";
import type { SignPlan, Spend, SwapAllowance } from "./plan.js";
import type { SignableEvmTx, TronPermit, TypedData } from "./sign.js";

export class Refused extends Error {
  constructor(why: string) {
    super(`Bitdrum's page refused to sign: ${why}. Nothing was signed.`);
  }
}

export type SignerNetwork = "mainnet" | "regtest";

const ERC20 = new Interface(["function transfer(address to, uint256 amount) returns (bool)", "function approve(address spender, uint256 amount) returns (bool)"]);
const TRANSFER = ERC20.getFunction("transfer")!.selector;
const APPROVE = ERC20.getFunction("approve")!.selector;
/** A transfer's or an approval's calldata: selector and two words. */
const CALL_BYTES = 68;
/** Layerswap's deposit is a transfer followed by its 32-byte tag. */
const TAG_BYTES = 32;
/** A control proof must be this fresh. */
const PROOF_WINDOW_MS = 10 * 60_000;
/** GasFree permits last 300 s; anything signed to last longer is refused. */
const PERMIT_MAX_SECS = 15 * 60;
const PROOF_TYPES = [
  { name: "taker", type: "address" },
  { name: "chainId", type: "uint256" },
  { name: "nonce", type: "bytes32" },
  { name: "issuedAt", type: "uint256" },
];

/** What a Textile batch pays out of the wallet and brings into it, before any check of who and which token. */
function batchTotals(data: string): { paid: bigint; received: bigint } | undefined {
  try {
    const call = REACTOR.parseTransaction({ data });
    if (!call || call.name !== "executeBatch") return undefined;
    const coder = AbiCoder.defaultAbiCoder();
    let paid = 0n;
    let received = 0n;
    for (const o of call.args[0] as Array<{ order: string }>) {
      const [d] = coder.decode([ORDER], o.order) as unknown as [DecodedOrder];
      received += d.input.amount;
      for (const out of d.outputs) paid += out.amount;
    }
    return { paid, received };
  } catch {
    return undefined;
  }
}

const same = (a: string, b: string): boolean => {
  try {
    return getAddress(a) === getAddress(b);
  } catch {
    return false;
  }
};

const CHAINS = Object.values(EVM_CHAINS);

/** Bitdrum's name for a chain id: the main entry, not a `-bridged` variant. */
const chainName = (chainId: number): string | undefined => CHAINS.find((c) => c.chainId === chainId && !c.id.endsWith("-bridged"))?.id;

/** Every token the page knows on a chain: each listed USDT (bridged ones too) and each swap token. */
export function pinnedTokens(chainId: number): Set<string> {
  const out = new Set<string>();
  for (const c of CHAINS) if (c.chainId === chainId) out.add(getAddress(c.usdt));
  const venue = SWAP_VENUES[chainName(chainId) ?? ""];
  for (const t of venue?.tokens ?? []) out.add(getAddress(t.address));
  return out;
}

export interface EvmSignRequest {
  /** One per step: signing the same step again replaces what it reserved, never adds to it. */
  opId: string;
  tx: SignableEvmTx;
  /** For a transfer: which of the plan's spends it pays. */
  use?: number;
  /** For a Textile swap: the firm quote it fills, checked against the orders in the call. */
  firm?: { buyAmount: string; takerPays: string };
  /** For a Textile swap: the reactor's protocol fee in basis points. */
  feeBps?: number;
}

export interface TronSignRequest {
  opId: string;
  permit: TronPermit;
  /** Which of the plan's Tron payments it is. */
  use: number;
}

/** Whose keys the page holds: the addresses the plan's spends come from. */
export interface OwnAddresses {
  evm: string;
  tron: string;
}

/**
 * One open plan and what the page has signed under it so far. A step signed
 * again (the same `opId`) replaces its earlier amount, so a retry never
 * counts twice; a new step adds to the total, which can't pass the cap.
 */
export class PlanLedger {
  private readonly used = new Map<string, Map<string, bigint>>();

  constructor(
    readonly plan: SignPlan,
    private readonly own: OwnAddresses,
    private readonly network: SignerNetwork,
    private readonly now: () => number = Date.now,
  ) {}

  /** What has been reserved so far under one cap: for tests and the page's progress view. */
  reserved(key: string): bigint {
    let total = 0n;
    for (const u of this.used.get(key)?.values() ?? []) total += u;
    return total;
  }

  checkEvmTx(r: EvmSignRequest): void {
    this.live();
    const tx = r.tx;
    if (!chainName(tx.chainId)) throw new Refused("it's for a network Bitdrum doesn't use");
    if (toBigInt(tx.value) !== 0n) throw new Refused("it would send the network's own coin");
    const to = (() => {
      try {
        return getAddress(tx.to);
      } catch {
        throw new Refused("it has no valid destination");
      }
    })();
    // Classify first, so nothing is reserved for a call that's refused.
    const commit: Array<() => void> = [];
    if (pinnedTokens(tx.chainId).has(to)) commit.push(this.checkTokenCall(r, to));
    else {
      const venue = SWAP_VENUES[chainName(tx.chainId)!];
      const uni = UNISWAP[chainName(tx.chainId)!];
      if (venue && same(to, venue.reactor)) commit.push(this.checkTextileSwap(r, venue));
      else if (uni && same(to, uni.router)) commit.push(this.checkUniswap(r, uni));
      else throw new Refused("it calls a contract Bitdrum doesn't know");
    }
    commit.push(this.checkGas(r));
    for (const c of commit) c();
  }

  /** Textile's control proof: it moves nothing, but it must be this wallet's, fresh, and exactly that shape. */
  checkTypedData(data: TypedData): void {
    this.live();
    if (!this.plan.proofs) throw new Refused("this approval doesn't cover proofs");
    const d = data.domain;
    if (Object.keys(d).sort().join() !== "chainId,name,version" || d.name !== "Textile Taker Control" || d.version !== "1") throw new Refused("it isn't Textile's control proof");
    const chainId = Number(d.chainId);
    if (!chainName(chainId)) throw new Refused("it's for a network Bitdrum doesn't use");
    if (Object.keys(data.types).join() !== "TakerControl" || JSON.stringify(data.types.TakerControl) !== JSON.stringify(PROOF_TYPES)) throw new Refused("it isn't Textile's control proof");
    const m = data.message;
    if (!same(String(m.taker), this.own.evm)) throw new Refused("it speaks for another wallet");
    if (Number(m.chainId) !== chainId) throw new Refused("its chain doesn't match");
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(m.nonce))) throw new Refused("its nonce isn't 32 bytes");
    if (Math.abs(Number(m.issuedAt) - this.now()) > PROOF_WINDOW_MS) throw new Refused("it isn't fresh");
  }

  checkTronPermit(r: TronSignRequest): void {
    this.live();
    const pins = TRON_GASFREE_PINS[this.network];
    const p = r.permit;
    const d = p.domain;
    if (d.name !== "GasFreeController" || d.version !== "V1.0.0" || Number(d.chainId) !== pins.chainId || d.verifyingContract !== pins.verifyingContract) throw new Refused("it isn't GasFree's permit");
    const m = p.message;
    if (pins.usdt && m.token !== pins.usdt) throw new Refused("it pays a token other than USDT");
    if (m.user !== this.own.tron) throw new Refused("it spends from another wallet");
    if (m.version !== 1) throw new Refused("it's a permit version Bitdrum doesn't use");
    const s = this.plan.tron[r.use];
    if (!s) throw new Refused("it isn't one of the payments you approved");
    if (m.receiver !== s.to) throw new Refused("it pays someone you didn't approve");
    if (BigInt(m.maxFee) > BigInt(s.maxFeeUnits)) throw new Refused("its fee is above what you approved");
    if (m.deadline > Math.floor(this.now() / 1000) + PERMIT_MAX_SECS) throw new Refused("it would stay valid too long");
    this.reserve(`tron:${r.use}`, r.opId, BigInt(m.value), BigInt(s.maxUnits), "");
  }

  private live(): void {
    if (this.now() > this.plan.expiresAt) throw new Refused("the approval has expired");
  }

  private reserve(key: string, opId: string, units: bigint, max: bigint, what: string): void {
    if (units < 0n) throw new Refused("it has a negative amount");
    const byOp = this.used.get(key) ?? new Map<string, bigint>();
    let others = 0n;
    for (const [op, u] of byOp) if (op !== opId) others += u;
    if (others + units > max) throw new Refused(`it would pay more${what} than you approved`);
    byOp.set(opId, units);
    this.used.set(key, byOp);
  }

  private checkGas(r: EvmSignRequest): () => void {
    const tx = r.tx;
    let asset: "native" | "usdt" = "native";
    if (tx.type === CIP64_TYPE) {
      const pinned = CHAINS.find((c) => c.chainId === tx.chainId && c.feeCurrency)?.feeCurrency;
      if (!pinned || !same(tx.feeCurrency, pinned)) throw new Refused("it pays its fee in a token Bitdrum doesn't know");
      asset = "usdt";
    }
    const budget = this.plan.gas.find((g) => g.chainId === tx.chainId && g.asset === asset);
    if (!budget) throw new Refused("it pays a network fee you didn't approve");
    const perGas = tx.type === 0 ? tx.gasPrice : tx.maxFeePerGas;
    const cost = toBigInt(tx.gasLimit) * toBigInt(perGas);
    const key = `gas:${tx.chainId}:${asset}`;
    // Checked now, reserved only once the whole request passes.
    this.reserveCheck(key, r.opId, cost, BigInt(budget.maxUnits), " in network fees");
    return () => this.reserve(key, r.opId, cost, BigInt(budget.maxUnits), " in network fees");
  }

  private reserveCheck(key: string, opId: string, units: bigint, max: bigint, what: string): void {
    let others = 0n;
    for (const [op, u] of this.used.get(key) ?? []) if (op !== opId) others += u;
    if (others + units > max) throw new Refused(`it would pay more${what} than you approved`);
  }

  private checkTokenCall(r: EvmSignRequest, token: string): () => void {
    const data = r.tx.data;
    const len = dataLength(data);
    const selector = data.slice(0, 10).toLowerCase();
    if (selector === TRANSFER) {
      if (len !== CALL_BYTES && len !== CALL_BYTES + TAG_BYTES) throw new Refused("its transfer isn't a plain one");
      const head = data.slice(0, 2 + CALL_BYTES * 2);
      const [to, amount] = this.decodeCanonical("transfer", head);
      const tagged = len !== CALL_BYTES;
      const use = r.use ?? this.matchSpend(r.tx.chainId, token, to, tagged, r.opId, amount);
      const spend = this.plan.spends[use];
      if (!spend || spend.chainId !== r.tx.chainId || !same(spend.token, token)) throw new Refused("it isn't one of the payments you approved");
      if (!this.recipientFits(spend, to, tagged)) throw new Refused("it pays someone you didn't approve");
      const key = `spend:${use}`;
      this.reserveCheck(key, r.opId, amount, BigInt(spend.maxUnits), "");
      return () => this.reserve(key, r.opId, amount, BigInt(spend.maxUnits), "");
    }
    if (selector === APPROVE) {
      if (len !== CALL_BYTES) throw new Refused("its approval isn't a plain one");
      const [spender, amount] = this.decodeCanonical("approve", data);
      const i = this.plan.swaps.findIndex((s) => s.chainId === r.tx.chainId && same(s.sell, token) && same(spender, this.spenderOf(s)));
      if (i < 0) throw new Refused("it approves a spender you didn't approve");
      const s = this.plan.swaps[i]!;
      // Never more than the swap you approved, so no approval outlives it. (A swap that sells what a move
      // delivered approves a little less.)
      if (amount > BigInt(s.maxSell)) throw new Refused("it approves more than the swap you approved");
      const key = `approve:${i}`;
      this.reserveCheck(key, r.opId, amount, BigInt(s.maxSell), " in approvals");
      return () => this.reserve(key, r.opId, amount, BigInt(s.maxSell), " in approvals");
    }
    throw new Refused("it calls the token in a way Bitdrum doesn't use");
  }

  /**
   * Which approved payment a transfer is, when the server doesn't say: one
   * to that exact address first, then Layerswap's tagged deposit, then a
   * partner deposit on the same chain and token with room left under its cap.
   */
  private matchSpend(chainId: number, token: string, to: string, tagged: boolean, opId: string, amount: bigint): number {
    const candidates = this.plan.spends
      .map((spend, i) => ({ spend, i }))
      .filter(({ spend }) => spend.chainId === chainId && same(spend.token, token) && this.recipientFits(spend, to, tagged));
    const exact = candidates.find(({ spend }) => "address" in spend.to);
    if (exact) return exact.i;
    const fits = candidates.find(({ spend, i }) => {
      let others = 0n;
      for (const [op, u] of this.used.get(`spend:${i}`) ?? []) if (op !== opId) others += u;
      return others + amount <= BigInt(spend.maxUnits);
    });
    if (fits) return fits.i;
    if (candidates.length > 0) throw new Refused("it would pay more than you approved");
    throw new Refused("it pays someone you didn't approve");
  }

  private decodeCanonical(fn: "transfer" | "approve", data: string): [string, bigint] {
    try {
      const [a, n] = ERC20.decodeFunctionData(fn, data) as unknown as [string, bigint];
      if (ERC20.encodeFunctionData(fn, [a, n]).toLowerCase() !== data.toLowerCase()) throw new Error("not canonical");
      return [getAddress(a), n];
    } catch {
      throw new Refused(`its ${fn} can't be read`);
    }
  }

  private recipientFits(spend: Spend, to: string, tagged: boolean): boolean {
    if ("address" in spend.to) return !tagged && same(spend.to.address, to);
    if (spend.to.partner === "layerswap") return tagged && LAYERSWAP_DEPOSIT_ADDRESSES.has(getAddress(to));
    // Busha, Paycrest and Bitdrum's fee address come from the server; the cap still holds.
    return !tagged;
  }

  private spenderOf(s: SwapAllowance): string {
    const name = chainName(s.chainId) ?? "";
    const spender = s.venue === "textile" ? SWAP_VENUES[name]?.reactor : UNISWAP[name]?.router;
    if (!spender) throw new Refused(`there's no ${s.venue} on that network`);
    return spender;
  }

  private swapOn(chainId: number, venue: SwapAllowance["venue"]): { index: number; swap: SwapAllowance } {
    const index = this.plan.swaps.findIndex((s) => s.chainId === chainId && s.venue === venue);
    if (index < 0) throw new Refused("it swaps when you didn't approve a swap");
    return { index, swap: this.plan.swaps[index]! };
  }

  private checkTextileSwap(r: EvmSignRequest, venue: SwapVenue): () => void {
    const { index, swap: s } = this.swapOn(r.tx.chainId, "textile");
    // The page reads what the batch pays and gets itself, so it needn't trust the server's quote figures.
    const totals = batchTotals(r.tx.data);
    if (!totals) throw new Refused("its transaction isn't a plain swap");
    // The reactor's fee rate, when the server reads it (at most 5 bps, which checkSwapTx enforces). Without it the
    // page counts none: the approval it signed, never above the swap you approved, is the on-chain cap on what the
    // reactor can take, fee included.
    const feeBps = BigInt(r.feeBps ?? 0);
    const spent = totals.paid + (totals.paid * feeBps) / 10_000n;
    const maxSell = BigInt(s.maxSell);
    // The approved floor, pro rata: a swap of what a move delivered sells a little less and may buy that much less.
    const minBuy = (BigInt(s.minBuy) * spent + maxSell - 1n) / maxSell;
    try {
      checkSwapTx(
        { chainId: r.tx.chainId, reactor: venue.reactor, validator: venue.validator, sell: s.sell, buy: s.buy, taker: this.own.evm, maxSell, minBuy, feeBps, now: Math.floor(this.now() / 1000) },
        {
          reactor: venue.reactor,
          buyAmount: r.firm ? BigInt(r.firm.buyAmount) : totals.received,
          takerPays: r.firm ? BigInt(r.firm.takerPays) : spent,
          swap: { to: r.tx.to, chainId: r.tx.chainId, value: "0", data: r.tx.data },
        } as never,
      );
    } catch (err) {
      throw new Refused((err as Error).message.replace(/^Textile's quote failed Bitdrum's check \((.*)\)\. Nothing was swapped\.$/, "$1"));
    }
    return () => this.reserve(`swap:${index}`, r.opId, 1n, 1n, " swaps");
  }

  private checkUniswap(r: EvmSignRequest, d: UniswapDeployment): () => void {
    const { index, swap: s } = this.swapOn(r.tx.chainId, "uniswap");
    try {
      checkSwapCall(d, r.tx.to, r.tx.data, { sell: s.sell, buy: s.buy, recipient: this.own.evm, amountIn: BigInt(s.maxSell), minOut: BigInt(s.minBuy) });
    } catch (err) {
      throw new Refused((err as Error).message.replace(/^The Uniswap swap failed Bitdrum's check \((.*)\)\.$/, "$1"));
    }
    return () => this.reserve(`swap:${index}`, r.opId, 1n, 1n, " swaps");
  }
}
