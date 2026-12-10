/**
 * Remesso's scheduled payments, built from this wallet's own Celo
 * transactions. The owner signs two: `approve` of the schedule's total to
 * Remesso's executor, then `createSchedule`. From then on Remesso's agent
 * sends each payment when it is due. The contract fixes the recipient, the
 * amount and the cadence: nobody, Remesso included, can change them. The
 * contract and token details come from `remesso-sdk`, which is generated from
 * what is live on Celo. Bitdrum takes no fee on any of it.
 */
import { Interface, getAddress, ZeroAddress } from "ethers";
import { CADENCES, EXECUTOR, executorAbi, grossFor, netOf, runLimits, token as remessoToken } from "remesso-sdk";
import { UserError } from "../errors.js";
import type { EvmRpc } from "../wallet/evm.js";

export const REMESSO_EXECUTOR = getAddress(EXECUTOR);
export const EXECUTOR_IFACE = new Interface(executorAbi as never);
const ERC20_IFACE = new Interface(["function approve(address spender, uint256 value) returns (bool)"]);

/** Direct: the recipient receives the token the payer funds, with no swap. */
const DIRECT = 2;
const HOUR = 3_600;

/** Only USDT for now: it's what every Bitdrum wallet holds on Celo. */
export const SCHEDULE_TOKEN = remessoToken("USDT");
const TOKEN_ADDRESS = getAddress(SCHEDULE_TOKEN.address);

export type Cadence = keyof typeof CADENCES;
export const CADENCE_NAMES = Object.keys(CADENCES) as Cadence[];

export interface ScheduleInput {
  to: string;
  /** Per payment: what leaves the wallet, in USDT. Or `receive`. */
  amount?: number;
  /** Per payment: what the recipient gets after Remesso's fee, in USDT. */
  receive?: number;
  every?: Cadence;
  /** Instead of `every`: seconds between payments, at least an hour (a request's own cadence). */
  intervalSecs?: number;
  runs: number;
  /** Unix seconds. Default: now, so the first payment goes out within minutes. */
  firstRunAt?: number;
}

export interface ScheduleTerms {
  to: string;
  token: string;
  amountIn: bigint;
  recipientGets: bigint;
  feeBps: number;
  intervalSecs: number;
  runs: number;
  /** 0: now. */
  firstRunAt: number;
  total: bigint;
}

/** USDT units from a decimal number, refusing more than 6 decimals. */
export function usdtUnitsOf(amount: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) throw new UserError("The amount must be more than 0.");
  const s = amount.toFixed(6);
  if (Math.abs(Number(s) - amount) > 1e-9) throw new UserError("USDT has at most 6 decimals.");
  const [whole, frac = ""] = s.split(".");
  return BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
}

export const usdtText = (units: bigint | string): string => {
  const u = BigInt(units);
  const whole = u / 1_000_000n;
  const frac = (u % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
};

/** Checks and fixes a schedule's terms. `feeBps` is the contract's, read just before. */
export function scheduleTerms(input: ScheduleInput, owner: string, feeBps: number, nowSecs: number): ScheduleTerms {
  let to: string;
  try {
    to = getAddress(input.to.trim());
  } catch {
    throw new UserError("The recipient must be a Celo (EVM) address starting 0x.");
  }
  if (to === getAddress(owner)) throw new UserError("That's this wallet's own address: a schedule paying itself only loses Remesso's fee.");
  if (BigInt(to) < 0x10000n || to === REMESSO_EXECUTOR) throw new UserError("That address can't receive scheduled payments.");
  const intervalSecs = input.intervalSecs ?? (input.every ? CADENCES[input.every] : undefined);
  if (!intervalSecs || !Number.isSafeInteger(intervalSecs) || intervalSecs < HOUR) throw new UserError(`every must be one of ${CADENCE_NAMES.join(", ")}.`);
  if (!Number.isSafeInteger(input.runs) || input.runs < 1 || input.runs > 520) throw new UserError("runs must be a whole number of payments, from 1 to 520.");
  if ((input.amount === undefined) === (input.receive === undefined)) throw new UserError("Give amount (what leaves the wallet each time) or receive (what arrives each time), not both.");
  const amountIn = input.receive !== undefined ? grossFor(usdtUnitsOf(input.receive), feeBps) : usdtUnitsOf(input.amount!);
  const { min, max } = runLimits(SCHEDULE_TOKEN);
  if (amountIn < min || amountIn > max) {
    throw new UserError(`Remesso sends ${usdtText(min)} to ${usdtText(max)} USDT per payment, and this is ${usdtText(amountIn)} USDT. A schedule outside that would never run.`);
  }
  let firstRunAt = 0;
  if (input.firstRunAt !== undefined) {
    if (!Number.isSafeInteger(input.firstRunAt) || input.firstRunAt < nowSecs - 60) throw new UserError("The first payment can't be in the past.");
    if (input.firstRunAt > nowSecs + 180 * 86_400) throw new UserError("The first payment must be within 180 days.");
    firstRunAt = input.firstRunAt > nowSecs + 60 ? input.firstRunAt : 0;
  }
  return { to, token: TOKEN_ADDRESS, amountIn, recipientGets: netOf(amountIn, feeBps), feeBps, intervalSecs, runs: input.runs, firstRunAt, total: amountIn * BigInt(input.runs) };
}

/** When the schedule stops being valid on-chain: an interval and an hour past the last slot, as Remesso's SDK sets it. */
export function scheduleExpiry(t: Pick<ScheduleTerms, "firstRunAt" | "runs" | "intervalSecs">, nowSecs: number, expiresBy?: number | null): number {
  const natural = (t.firstRunAt || nowSecs) + t.runs * t.intervalSecs + HOUR;
  // An invoice's payment must land before the invoice expires.
  return expiresBy ? Math.min(natural, expiresBy - 60) : natural;
}

export function approveData(newAllowance: bigint): string {
  return ERC20_IFACE.encodeFunctionData("approve", [REMESSO_EXECUTOR, newAllowance]);
}

export function createScheduleData(t: ScheduleTerms, expiresAt: number): string {
  return EXECUTOR_IFACE.encodeFunctionData("createSchedule", [
    t.to, t.amountIn, BigInt(t.intervalSecs), 0n, t.runs, BigInt(expiresAt), BigInt(t.firstRunAt), DIRECT, t.token, ZeroAddress, ZeroAddress, 0,
  ]);
}

export function cancelScheduleData(id: bigint): string {
  return EXECUTOR_IFACE.encodeFunctionData("cancelSchedule", [id]);
}

async function read<T>(rpc: EvmRpc, fn: string, args: unknown[] = []): Promise<T> {
  const raw = await rpc.call(REMESSO_EXECUTOR, EXECUTOR_IFACE.encodeFunctionData(fn, args));
  return EXECUTOR_IFACE.decodeFunctionResult(fn, raw)[0] as T;
}

/** What the contract says about new schedules right now. */
export async function executorRules(rpc: EvmRpc): Promise<{ allowed: boolean; feeBps: number; maxLifetime: number }> {
  const [allowed, feeBps, maxLifetime] = await Promise.all([
    read<boolean>(rpc, "directTokenAllowed", [TOKEN_ADDRESS]),
    read<bigint>(rpc, "feeBps"),
    read<bigint>(rpc, "MAX_LIFETIME"),
  ]);
  return { allowed, feeBps: Number(feeBps), maxLifetime: Number(maxLifetime) };
}

export interface OnChainSchedule {
  id: bigint;
  sender: string;
  to: string;
  token: string;
  amountIn: bigint;
  recipientGets: bigint;
  feeBps: number;
  intervalSecs: number;
  maxRuns: number;
  runsExecuted: number;
  nextRunAt: number;
  lastRunAt: number;
  expiresAt: number;
  active: boolean;
  cancelled: boolean;
}

export async function getSchedule(rpc: EvmRpc, id: bigint): Promise<OnChainSchedule | undefined> {
  const s = await read<Record<string, unknown>>(rpc, "getSchedule", [id]);
  if (s.sender === ZeroAddress) return undefined;
  const feeBps = Number(s.feeBps);
  return {
    id,
    sender: getAddress(s.sender as string),
    to: getAddress(s.destination as string),
    token: getAddress(s.token as string),
    amountIn: BigInt(s.amountIn as bigint),
    recipientGets: netOf(BigInt(s.amountIn as bigint), feeBps),
    feeBps,
    intervalSecs: Number(s.interval),
    maxRuns: Number(s.maxRuns),
    runsExecuted: Number(s.runsExecuted),
    nextRunAt: Number(s.nextRunAt),
    lastRunAt: Number(s.lastRunAt),
    expiresAt: Number(s.expiresAt),
    active: Boolean(s.active),
    cancelled: Boolean(s.cancelled),
  };
}

export async function schedulesOf(rpc: EvmRpc, sender: string): Promise<bigint[]> {
  return [...(await read<bigint[]>(rpc, "schedulesOf", [getAddress(sender)]))].map((x) => BigInt(x));
}

/** The id from the transaction's own ScheduleCreated log, never from a counter a lagging node could misread. */
export function scheduleIdFromLogs(logs: Array<{ address: string; topics: string[]; data: string }> | undefined): bigint | undefined {
  for (const log of logs ?? []) {
    if (getAddress(log.address) !== REMESSO_EXECUTOR) continue;
    try {
      const parsed = EXECUTOR_IFACE.parseLog(log);
      if (parsed?.name === "ScheduleCreated") return BigInt(parsed.args.id as bigint);
    } catch {
      // Another event.
    }
  }
  return undefined;
}

export const cadenceOf = (secs: number): string => {
  const named = CADENCE_NAMES.find((c) => CADENCES[c] === secs);
  return named ? `every ${named}` : `every ${Math.round(secs / 86_400)} days`;
};

/**
 * What a Remesso run paid this wallet, read from the transaction's own
 * RunExecuted log on Celo: nothing Remesso's API says is taken on trust.
 */
export async function runPaidTo(rpc: EvmRpc, txHash: string, scheduleId: string | null, to: string): Promise<{ amountOut: bigint; scheduleId: string; from: string } | undefined> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) return undefined;
  const receipt = await rpc.receipt(txHash);
  if (!receipt || receipt.status !== 1) return undefined;
  for (const log of receipt.logs ?? []) {
    if (getAddress(log.address) !== REMESSO_EXECUTOR) continue;
    let parsed;
    try {
      parsed = EXECUTOR_IFACE.parseLog(log);
    } catch {
      continue;
    }
    if (parsed?.name !== "RunExecuted") continue;
    const id = BigInt(parsed.args.id as bigint).toString();
    if (getAddress(parsed.args.destination as string) !== getAddress(to)) continue;
    if (scheduleId !== null && id !== scheduleId) continue;
    return { amountOut: BigInt(parsed.args.amountOut as bigint), scheduleId: id, from: getAddress(parsed.args.sender as string) };
  }
  return undefined;
}
