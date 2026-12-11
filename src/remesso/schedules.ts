/**
 * Remesso payments, built from this wallet's own Celo transactions. Remesso's
 * executor no longer sends payments on its own (MiniPay doesn't allow it), so
 * each payment is one schedule capped at one run that names this wallet as
 * its trigger, and this wallet runs it at once with `runNow`. In order: the
 * schedule's terms (`createSchedule`), then an allowance of its amount, then
 * `runNow`. A schedule that can't be run is cancelled, so nothing is paid
 * later. The contract fixes the recipient and the amount. The contract and
 * token details come from `remesso-sdk`, generated from what is live on
 * Celo. Bitdrum takes no fee on any of it.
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
/** As remesso-sdk's wallet payments: an hour apart (it never runs twice), alive a day at most. */
export const PAYMENT_INTERVAL = HOUR;
const PAYMENT_LIFETIME = 86_400;
/** The three transactions need this long before the schedule expires. */
export const PAYMENT_START_MARGIN = 10 * 60;
/** runNow can't be estimated before its schedule exists: a run measured on Celo used about 101k gas. */
export const RUN_GAS = { native: 200_000n, usdt: 250_000n };

/** Only USDT for now: it's what every Bitdrum wallet holds on Celo. */
export const SCHEDULE_TOKEN = remessoToken("USDT");
const TOKEN_ADDRESS = getAddress(SCHEDULE_TOKEN.address);
const CADENCE_NAMES = Object.keys(CADENCES) as Array<keyof typeof CADENCES>;

export interface PaymentInput {
  to: string;
  /** What leaves the wallet, in USDT. Or `receive`. */
  amount?: number;
  /** What the recipient gets after Remesso's fee, in USDT. */
  receive?: number;
}

export interface PaymentTerms {
  to: string;
  token: string;
  amountIn: bigint;
  recipientGets: bigint;
  feeBps: number;
}

/** When a payment's schedule is first due and when it lapses: due in an hour so only runNow pays it sooner, gone within a day. */
export interface PaymentTimes {
  firstRunAt: number;
  expiresAt: number;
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

/** Checks and fixes a payment's terms. `feeBps` is the contract's, read just before. */
export function paymentTerms(input: PaymentInput, owner: string, feeBps: number): PaymentTerms {
  let to: string;
  try {
    to = getAddress(input.to.trim());
  } catch {
    throw new UserError("The recipient must be a Celo (EVM) address starting 0x.");
  }
  if (to === getAddress(owner)) throw new UserError("That's this wallet's own address: paying itself only loses Remesso's fee.");
  if (BigInt(to) < 0x10000n || to === REMESSO_EXECUTOR) throw new UserError("That address can't receive Remesso payments.");
  if ((input.amount === undefined) === (input.receive === undefined)) throw new UserError("Give amount (what leaves the wallet) or receive (what arrives), not both.");
  const amountIn = input.receive !== undefined ? grossFor(usdtUnitsOf(input.receive), feeBps) : usdtUnitsOf(input.amount!);
  const { min, max } = runLimits(SCHEDULE_TOKEN);
  if (amountIn < min || amountIn > max) {
    throw new UserError(`Remesso sends ${usdtText(min)} to ${usdtText(max)} USDT per payment, and this is ${usdtText(amountIn)} USDT.`);
  }
  return { to, token: TOKEN_ADDRESS, amountIn, recipientGets: netOf(amountIn, feeBps), feeBps };
}

/** A payment's times from now; an invoice's payment must land before the invoice expires. */
export function paymentTimes(nowSecs: number, expiresBy?: number | null): PaymentTimes {
  const expiresAt = Math.min(nowSecs + PAYMENT_LIFETIME, expiresBy ? expiresBy - 60 : Number.MAX_SAFE_INTEGER);
  return { firstRunAt: Math.min(nowSecs + HOUR, expiresAt), expiresAt };
}

export function approveData(newAllowance: bigint): string {
  return ERC20_IFACE.encodeFunctionData("approve", [REMESSO_EXECUTOR, newAllowance]);
}

/** One run at most, with this wallet as the only trigger and one early run: the payment `runNow` sends. */
export function createScheduleData(t: PaymentTerms, times: PaymentTimes, owner: string): string {
  return EXECUTOR_IFACE.encodeFunctionData("createSchedule", [
    t.to, t.amountIn, BigInt(PAYMENT_INTERVAL), 0n, 1, BigInt(times.expiresAt), BigInt(times.firstRunAt), DIRECT, t.token, ZeroAddress, getAddress(owner), 1,
  ]);
}

export function runNowData(id: bigint): string {
  return EXECUTOR_IFACE.encodeFunctionData("runNow", [id, 0n]);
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

/** The payment a schedule's run made, from the executor's own RunExecuted log in these logs. */
export function runFromLogs(logs: Array<{ address: string; topics: string[]; data: string }> | undefined, scheduleId: string): { amountIn: bigint; amountOut: bigint; to: string } | undefined {
  for (const log of logs ?? []) {
    if (getAddress(log.address) !== REMESSO_EXECUTOR) continue;
    let parsed;
    try {
      parsed = EXECUTOR_IFACE.parseLog(log);
    } catch {
      continue;
    }
    if (parsed?.name !== "RunExecuted" || BigInt(parsed.args.id as bigint).toString() !== scheduleId) continue;
    return { amountIn: BigInt(parsed.args.amountIn as bigint), amountOut: BigInt(parsed.args.amountOut as bigint), to: getAddress(parsed.args.destination as string) };
  }
  return undefined;
}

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
