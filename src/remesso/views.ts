/** What the agent and the human see of Remesso schedules: views, the approval screen and the receipt. */
import type { RemessoScheduleRow } from "../db/index.js";
import type { Prompt } from "../passkey/bridge.js";
import { gasText } from "../wallet/evm.js";
import { cadenceOf, usdtText, type OnChainSchedule } from "./schedules.js";

const iso = (ts: number) => new Date(ts * 1000).toISOString();
const celoscan = (tx: string) => `https://celoscan.io/tx/${tx}`;
const usdt = (units: bigint | string) => `${usdtText(units)} USDT`;
const pct = (bps: number) => `${bps / 100}%`;

function firstText(r: Pick<RemessoScheduleRow, "first_run_at">): string {
  return r.first_run_at ? iso(r.first_run_at) : "as soon as the schedule is created (within minutes)";
}

const feeText = (r: RemessoScheduleRow) => `at most ${gasText(BigInt(r.approve_max_fee) + BigInt(r.create_max_fee))} ${r.fee_asset} for the two transactions, paid from this wallet`;

export function scheduleView(r: RemessoScheduleRow) {
  return {
    schedule_quote_id: r.id,
    status: r.status,
    chain: "celo",
    to: r.recipient,
    each_payment: usdt(r.amount_units),
    recipient_gets_each: usdt(r.receive_units),
    remesso_fee: `${pct(r.fee_bps)} of each payment, taken by Remesso's contract`,
    bitdrum_fee: "none",
    cadence: cadenceOf(r.interval_secs),
    payments: r.runs,
    total_at_most: usdt(r.total_units),
    first_payment: firstText(r),
    network_fee: feeText(r),
    ...(r.status === "quoted" ? { expires_at: iso(r.expires_at) } : {}),
    ...(r.schedule_id ? { schedule_id: r.schedule_id } : {}),
    ...(r.approve_tx ? { approve_transaction: celoscan(r.approve_tx) } : {}),
    ...(r.create_tx ? { create_transaction: celoscan(r.create_tx) } : {}),
    ...(r.error ? { error: r.error } : {}),
  };
}

/** The approval screen, from Bitdrum's own record. */
export function schedulePrompt(r: RemessoScheduleRow): Prompt {
  return {
    title: "Set up a scheduled payment with Remesso?",
    rows: [
      { label: "Each payment", value: `${usdt(r.amount_units)} (the recipient gets ${usdt(r.receive_units)})` },
      { label: "How often", value: cadenceOf(r.interval_secs) },
      { label: "Payments", value: `${r.runs}, ${usdt(r.total_units)} in all` },
      { label: "First payment", value: firstText(r) },
      { label: "To", value: r.recipient },
      { label: "Network", value: "Celo" },
      { label: "Fees", value: `Remesso ${pct(r.fee_bps)} of each payment; Bitdrum none` },
      { label: "Network fee", value: feeText(r) },
    ],
    detail: [
      `You sign two transactions now: an allowance of ${usdt(r.total_units)} to Remesso's contract, and the schedule. Remesso's agent then sends each payment when it's due, without asking again.`,
      "The contract fixes the recipient, the amount and how often: nobody, Remesso included, can change them. You can cancel at any time with cancel_schedule.",
      "Remesso's contracts are live on Celo and have not been audited by a person. Check the address with the recipient: payments can't be reversed.",
    ],
    action: "Approve with passkey",
    tone: "pay",
  };
}

export function cancelPrompt(s: OnChainSchedule, maxFee: bigint, feeAsset: string): Prompt {
  const left = Math.max(0, s.maxRuns - s.runsExecuted);
  return {
    title: "Cancel this scheduled payment?",
    rows: [
      { label: "Schedule", value: `#${s.id} on Remesso` },
      { label: "Each payment", value: `${usdt(s.amountIn)} ${cadenceOf(s.intervalSecs)}` },
      { label: "To", value: s.to },
      { label: "Payments left", value: `${left} of ${s.maxRuns}` },
      { label: "Network fee", value: `at most ${gasText(maxFee)} ${feeAsset}, paid from this wallet` },
    ],
    detail: ["Cancelling is final: no further payments go out on this schedule. Payments already made stay made."],
    action: "Approve with passkey",
  };
}

export function onChainView(s: OnChainSchedule, nowSecs: number) {
  const finished = s.runsExecuted >= s.maxRuns || s.expiresAt <= nowSecs;
  return {
    schedule_id: s.id.toString(),
    state: s.cancelled ? "cancelled" : finished ? "finished" : s.active ? "active" : "paused",
    to: s.to,
    each_payment: usdt(s.amountIn),
    recipient_gets_each: usdt(s.recipientGets),
    cadence: cadenceOf(s.intervalSecs),
    payments_made: `${s.runsExecuted} of ${s.maxRuns}`,
    ...(!s.cancelled && !finished ? { next_payment: iso(s.nextRunAt) } : {}),
    ...(s.lastRunAt ? { last_payment: iso(s.lastRunAt) } : {}),
    ends_by: iso(s.expiresAt),
  };
}

type ReceiptRow = readonly [label: string, value: string];
function receiptText(title: string, rows: ReadonlyArray<ReceiptRow | false | null | undefined | "">, notes: string[] = []): string {
  const shown = rows.filter((row): row is ReceiptRow => Array.isArray(row));
  const width = Math.max(...shown.map(([label]) => label.length));
  return [title, "-".repeat(title.length), ...shown.map(([label, value]) => `${label.padEnd(width)}: ${value}`), ...(notes.length > 0 ? ["", ...notes] : [])].join("\n");
}

export function scheduleReceipt(r: RemessoScheduleRow) {
  const text = receiptText(
    "Bitdrum scheduled payment receipt (Remesso)",
    [
      ["Quote ID", r.id],
      r.schedule_id && ["Remesso schedule", `#${r.schedule_id}`],
      ["Network", "Celo"],
      ["Each payment", `${usdt(r.amount_units)}, recipient gets ${usdt(r.receive_units)}`],
      ["How often", cadenceOf(r.interval_secs)],
      ["Payments", `${r.runs}, ${usdt(r.total_units)} in all`],
      ["First payment", firstText(r)],
      ["To", r.recipient],
      ["Fees", `Remesso ${pct(r.fee_bps)} of each payment; Bitdrum none`],
      r.approve_tx && ["Allowance tx", celoscan(r.approve_tx)],
      r.create_tx && ["Schedule tx", celoscan(r.create_tx)],
      ["Created at", iso(r.finished_at ?? r.updated_at)],
      ["Approved by", r.approval ? `human (${r.approval})` : "human"],
    ],
    ["Remesso's agent sends each payment when it's due. Cancel with cancel_schedule."],
  );
  return { schedule_id: r.schedule_id, text };
}
