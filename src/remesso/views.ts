/** What the agent and the human see of Remesso schedules: views, the approval screen and the receipt. */
import type { RemessoScheduleRow, X402Row } from "../db/index.js";
import type { Prompt } from "../passkey/bridge.js";
import { gasText } from "../wallet/evm.js";
import type { RemessoRequest } from "./requests.js";
import { cadenceOf, usdtText, type OnChainSchedule } from "./schedules.js";

const iso = (ts: number) => new Date(ts * 1000).toISOString();
const celoscan = (tx: string) => `https://celoscan.io/tx/${tx}`;
const usdt = (units: bigint | string) => `${usdtText(units)} USDT`;
const pct = (bps: number) => `${bps / 100}%`;

function firstText(r: Pick<RemessoScheduleRow, "first_run_at">): string {
  return r.first_run_at ? iso(r.first_run_at) : "as soon as the schedule is created (within minutes)";
}

const oneOff = (r: Pick<RemessoScheduleRow, "runs" | "request_id">) => r.runs === 1 && r.request_id !== null;
const howOften = (r: RemessoScheduleRow) => (oneOff(r) ? "once" : cadenceOf(r.interval_secs));

/** Who asked and why, in their own words, marked as theirs. */
function askedRows(r: RemessoScheduleRow): Array<{ label: string; value: string }> {
  return [
    ...(r.requester ? [{ label: "Asked by (their words)", value: r.requester }] : []),
    ...(r.request_note ? [{ label: "Their note", value: r.request_note }] : []),
    ...(r.order_id ? [{ label: "Invoice order (their words)", value: r.order_id }] : []),
  ];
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
    cadence: howOften(r),
    payments: r.runs,
    ...(r.request_id ? { request_id: r.request_id } : {}),
    ...(r.invoice_id ? { invoice_id: r.invoice_id } : {}),
    ...(r.requester ? { asked_by: r.requester } : {}),
    ...(r.request_note ? { their_note: r.request_note } : {}),
    ...(r.request_answer ? { request: `answered on Remesso (${r.request_answer})` } : r.request_id && r.status === "active" ? { request: "not yet linked on Remesso: schedule_status retries" } : {}),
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
  const once = oneOff(r);
  return {
    title: r.invoice_id ? "Pay this Remesso invoice?" : r.request_id ? "Pay this Remesso request?" : "Set up a scheduled payment with Remesso?",
    rows: [
      ...askedRows(r),
      { label: once ? "You pay" : "Each payment", value: `${usdt(r.amount_units)} (the recipient gets ${usdt(r.receive_units)})` },
      ...(once
        ? [{ label: "When", value: "once, within minutes, sent by Remesso's agent" }]
        : [
            { label: "How often", value: cadenceOf(r.interval_secs) },
            { label: "Payments", value: `${r.runs}, ${usdt(r.total_units)} in all` },
            { label: "First payment", value: firstText(r) },
          ]),
      { label: "To", value: r.recipient },
      { label: "Network", value: "Celo" },
      { label: "Fees", value: `Remesso ${pct(r.fee_bps)} of each payment; Bitdrum none` },
      { label: "Network fee", value: feeText(r) },
    ],
    detail: [
      once
        ? `You sign two transactions now: an allowance of ${usdt(r.total_units)} to Remesso's contract, and a one-payment schedule that Remesso's agent sends within minutes.`
        : `You sign two transactions now: an allowance of ${usdt(r.total_units)} to Remesso's contract, and the schedule. Remesso's agent then sends each payment when it's due, without asking again.`,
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
      ["How often", howOften(r)],
      r.request_id && ["Remesso request", r.request_id],
      r.invoice_id && ["Invoice", r.invoice_id],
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

export function requestView(r: RemessoRequest) {
  const oneOff = r.intervalSecs === null && (r.runs === null || r.runs === 1);
  return {
    request_id: r.id,
    status: r.status,
    pay_to: r.to,
    amount: r.receiveUnits !== undefined ? `${usdt(r.receiveUnits)}${oneOff ? "" : " each payment"}` : "not named: the human chooses",
    ...(r.token ? { token: r.token } : {}),
    ...(oneOff ? { cadence: "once" } : { cadence: r.intervalSecs ? cadenceOf(r.intervalSecs) : "unspecified", payments: r.runs ?? "unspecified" }),
    ...(r.from ? { asked_by: r.from } : {}),
    ...(r.note ? { their_note: r.note } : {}),
  };
}

export function x402View(r: X402Row) {
  const u = new URL(r.url);
  return {
    x402_id: r.id,
    status: r.status,
    service: u.host,
    request: `${r.method} ${u.pathname}${u.search}`,
    price: usdt(r.amount_units),
    pay_to: r.pay_to,
    ...(r.description ? { what_for: r.description } : {}),
    chain: "celo",
    network_fee: "none: the service's facilitator pays the gas",
    bitdrum_fee: "none",
    ...(r.status === "quoted" ? { expires_at: iso(r.expires_at) } : {}),
    ...(r.settlement_tx ? { transaction: celoscan(r.settlement_tx) } : {}),
    ...(r.response_status !== null ? { service_answered: r.response_status } : {}),
    ...(r.error ? { error: r.error } : {}),
  };
}

export function x402Prompt(r: X402Row): Prompt {
  const u = new URL(r.url);
  return {
    title: "Pay for this request?",
    rows: [
      { label: "Price", value: usdt(r.amount_units) },
      { label: "Service", value: u.host },
      { label: "Request", value: `${r.method} ${u.pathname}`.slice(0, 120) },
      ...(r.description ? [{ label: "What for (their words)", value: r.description }] : []),
      { label: "Paid to", value: r.pay_to },
      { label: "Network", value: "Celo, no network fee" },
    ],
    detail: [
      "You sign a transfer of exactly this USDT to this address, usable once and for a few minutes. The service's facilitator submits it.",
      "Bitdrum takes no fee. Payments can't be reversed: approve only a service you trust.",
    ],
    action: "Approve with passkey",
    tone: "pay",
  };
}
