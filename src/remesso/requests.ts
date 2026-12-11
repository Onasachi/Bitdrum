/**
 * Remesso's payment requests ("please pay me") and the signed invoices built
 * on them. A request is answered by a one-payment schedule from the wallet it
 * was sent to, linked to the request before that wallet runs it. Bitdrum pays
 * and asks for one-off payments only: Remesso no longer sends recurring ones
 * by itself. Everything Remesso's API returns was written by whoever asked,
 * so it is checked here and shown to the human as theirs.
 */
import { TypedDataEncoder, getAddress, verifyTypedData } from "ethers";
import { deployment, findToken, invoiceTypedData, type SignedInvoice } from "remesso-sdk";
import { UserError, errorMessage } from "../errors.js";
import { REMESSO_EXECUTOR, SCHEDULE_TOKEN, usdtUnitsOf } from "./schedules.js";

const REQUEST_URL = deployment.functions["request-payment"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface RemessoRequest {
  id: string;
  status: string;
  payer: string;
  to: string;
  /** What the recipient receives per payment, in USDT units; undefined if it names none. */
  receiveUnits?: bigint;
  /** null: any token (paid in USDT). */
  token: string | null;
  intervalSecs: number | null;
  runs: number | null;
  /** Free text from whoever asked. */
  from?: string;
  note?: string;
  answered: boolean;
  /** Remesso's account of the payment: its schedule and transactions, still to be checked on-chain. */
  payment?: { state: string; scheduleId: string | null; txs: string[] };
}

/** A requester's free text, cut short and stripped of control characters. */
const text = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : undefined);

export function requestId(id: string): string {
  const s = String(id).trim().toLowerCase();
  if (!UUID.test(s)) throw new UserError("That isn't a Remesso request id (a UUID like 3f2a…-…).");
  return s;
}

function parseRequest(raw: Record<string, any>): RemessoRequest {
  const r = (raw.requested ?? raw) as Record<string, any>;
  const tokenName = typeof r.token === "string" ? r.token : null;
  let receiveUnits: bigint | undefined;
  if (typeof r.amount === "string" && r.amount) {
    if (!/^\d{1,12}(\.\d{1,6})?$/.test(r.amount)) throw new UserError("Remesso returned a request amount Bitdrum can't read.");
    receiveUnits = usdtUnitsOf(Number(r.amount));
  }
  return {
    id: requestId(String(raw.id)),
    status: String(raw.status),
    payer: getAddress(String(raw.payer)),
    to: getAddress(String(r.to)),
    ...(receiveUnits !== undefined ? { receiveUnits } : {}),
    token: tokenName,
    intervalSecs: typeof r.intervalSeconds === "number" ? r.intervalSeconds : null,
    runs: typeof r.runs === "number" ? r.runs : null,
    ...(text(raw.from, 40) ? { from: text(raw.from, 40) } : {}),
    ...(text(raw.note, 120) ? { note: text(raw.note, 120) } : {}),
    answered: Boolean(raw.payment),
    ...(raw.payment && typeof raw.payment === "object"
      ? {
          payment: {
            state: String(raw.payment.state),
            scheduleId: raw.payment.schedule && /^\d{1,12}$/.test(String(raw.payment.schedule.id)) && getAddress(String(raw.payment.schedule.contract)) === REMESSO_EXECUTOR ? String(raw.payment.schedule.id) : null,
            txs: Array.isArray(raw.payment.txs) ? raw.payment.txs.map((t: { txHash?: unknown }) => String(t?.txHash)).filter((h: string) => /^0x[0-9a-fA-F]{64}$/.test(h)).slice(0, 50) : [],
          },
        }
      : {}),
  };
}

/** Remesso's request API. Reads need no key; an answer is checked by Remesso against the chain. */
export class RemessoRequests {
  constructor(private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike, private readonly url = REQUEST_URL) {}

  private async post<T>(body: Record<string, unknown>): Promise<T> {
    let res;
    try {
      res = await this.fetchImpl(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    } catch (err) {
      throw new UserError(`Couldn't reach Remesso (${errorMessage(err).slice(0, 80)}). Try again.`);
    }
    const raw = await res.text();
    let json: any = null;
    try {
      json = raw ? JSON.parse(raw) : null;
    } catch {
      // Not JSON.
    }
    if (!res.ok) {
      const err = new UserError(res.status === 404 ? "Remesso has no such request." : `Remesso refused (${res.status}).`) as UserError & { status?: number; said?: string };
      err.status = res.status;
      err.said = typeof json?.error === "string" ? json.error.slice(0, 200) : undefined;
      throw err;
    }
    return json as T;
  }

  async status(id: string): Promise<RemessoRequest> {
    return parseRequest(await this.post<Record<string, any>>({ action: "status", id: requestId(id) }));
  }

  /** Live requests addressed to `payer`: pending and under 30 days old. */
  async list(payer: string): Promise<RemessoRequest[]> {
    const out = await this.post<{ requests?: Array<Record<string, any>> }>({ action: "list", payer: getAddress(payer) });
    const list: RemessoRequest[] = [];
    for (const r of out?.requests ?? []) {
      try {
        list.push(parseRequest({ ...r, payer: getAddress(payer) }));
      } catch {
        // One Bitdrum can't read is left out rather than guessed at.
      }
    }
    return list;
  }

  /**
   * Tells Remesso about a schedule just created, so it's seen in seconds.
   * Safe to repeat; retries while Remesso's node hasn't seen it yet.
   */
  async notify(scheduleId: string, waitMs = 30_000, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
    const until = Date.now() + waitMs;
    for (let wait = 2_000; ; wait = Math.min(wait * 2, 8_000)) {
      try {
        await this.post({ action: "notify", schedule: scheduleId });
        return;
      } catch (err) {
        const status = (err as { status?: number }).status ?? 0;
        if (!(status === 404 || status >= 500) || Date.now() + wait > until) throw err;
        await sleep(wait);
      }
    }
  }

  /** Records a signed invoice with Remesso, so the payment that settles it names it. Idempotent. */
  async registerInvoice(invoice: unknown): Promise<void> {
    await this.post({ action: "invoice", invoice });
  }

  /**
   * Tells Remesso which schedule answers a request. Its indexer may not have
   * seen a schedule seconds old, so this retries for up to `waitMs`.
   */
  async answer(id: string, scheduleId: string, waitMs = 90_000, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<string> {
    const until = Date.now() + waitMs;
    for (let wait = 3_000; ; wait = Math.min(wait * 2, 15_000)) {
      try {
        const out = await this.post<{ status?: string }>({ action: "answer", id: requestId(id), schedule: scheduleId, contract: REMESSO_EXECUTOR });
        return String(out?.status ?? "accepted");
      } catch (err) {
        const e = err as { status?: number; said?: string };
        const unseen = e.status === 409 && /seen on-chain yet/.test(e.said ?? "");
        if (!(unseen || (e.status ?? 0) >= 500) || Date.now() + wait > until) throw err;
        await sleep(wait);
      }
    }
  }

  /** Ask `payer` to pay `to` once. Free; returns the request and the link that opens the payer's form. */
  async create(input: { payer: string; to: string; amount: string; from?: string; note?: string }): Promise<{ id: string; link: string; status: string }> {
    const out = await this.post<{ id: string; link: string; status: string }>({
      payer: getAddress(input.payer), to: getAddress(input.to), amount: input.amount, token: "USDT", runs: 1,
      ...(input.from ? { from: input.from } : {}), ...(input.note ? { note: input.note } : {}),
    });
    return { id: requestId(out.id), link: String(out.link), status: String(out.status) };
  }
}

/** What a request asks this wallet to pay, as one payment Bitdrum can quote. */
export interface RequestTerms {
  requestId: string;
  to: string;
  receiveUnits: bigint;
  /** The payment must land before this (an invoice's own expiry). */
  expiresBy?: number;
  invoiceId?: string;
  orderId?: string;
  from?: string;
  note?: string;
}

/** A request for one payment, not a schedule. */
export const isOneOff = (r: Pick<RemessoRequest, "intervalSecs" | "runs">): boolean => r.intervalSecs === null && (r.runs === null || r.runs === 1);

/** Checks a request is this wallet's to pay now, once, in USDT. */
export function requestTerms(r: RemessoRequest, owner: string, amountIfNone?: number): RequestTerms {
  if (getAddress(r.payer) !== getAddress(owner)) throw new UserError("This request was sent to another wallet, not this one.");
  if (r.answered || r.status !== "pending") throw new UserError(`This request is ${r.status === "pending" ? "already answered" : r.status}, so there's nothing to pay.`);
  if (r.token !== null && findToken(r.token)?.address.toLowerCase() !== SCHEDULE_TOKEN.address.toLowerCase()) {
    throw new UserError(`This request asks for ${text(r.token, 12)}; Bitdrum pays Remesso requests in USDT only.`);
  }
  let receiveUnits = r.receiveUnits;
  if (receiveUnits === undefined) {
    if (amountIfNone === undefined) throw new UserError("This request names no amount: ask the human how much, and pass it as amount.");
    receiveUnits = usdtUnitsOf(amountIfNone);
  } else if (amountIfNone !== undefined && usdtUnitsOf(amountIfNone) !== receiveUnits) {
    throw new UserError("This request names its own amount; it can't be paid with a different one.");
  }
  if (!isOneOff(r)) {
    throw new UserError("This request asks for recurring payments. Bitdrum pays Remesso requests one payment at a time only, so ask the requester for a one-off request.");
  }
  return { requestId: r.id, to: r.to, receiveUnits, ...(r.from ? { from: r.from } : {}), ...(r.note ? { note: r.note } : {}) };
}

/**
 * A signed Remesso invoice, checked offline: Remesso's own strict format, an
 * EOA signature by its recipient, addressed to this wallet, not expired. Its
 * request is then checked to carry exactly the same terms.
 */
export function checkInvoice(raw: unknown, owner: string, nowSecs: number): { invoice: SignedInvoice; id: string } {
  let invoice: SignedInvoice;
  try {
    invoice = (typeof raw === "string" ? JSON.parse(raw) : raw) as SignedInvoice;
  } catch {
    throw new UserError("That invoice isn't valid JSON.");
  }
  let typed: ReturnType<typeof invoiceTypedData>;
  try {
    typed = invoiceTypedData(invoice);
  } catch (err) {
    throw new UserError(`That isn't a valid Remesso invoice (${errorMessage(err).slice(0, 120)}).`);
  }
  const sig = (invoice as { signature?: unknown }).signature;
  if (typeof sig !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(sig)) throw new UserError("This invoice isn't signed by a plain wallet key, which is all Bitdrum checks.");
  const domain = { ...typed.domain };
  const types = { Invoice: typed.types.Invoice.map((f) => ({ ...f })) };
  let signer: string;
  try {
    signer = verifyTypedData(domain, types, typed.message, sig);
  } catch {
    throw new UserError("This invoice's signature doesn't check out.");
  }
  const m = invoice.message;
  if (getAddress(signer) !== getAddress(m.issuer)) throw new UserError("This invoice wasn't signed by the address it pays.");
  if (getAddress(m.payer) !== getAddress(owner)) throw new UserError("This invoice is addressed to another wallet, not this one.");
  if (getAddress(m.token) !== getAddress(SCHEDULE_TOKEN.address)) throw new UserError("This invoice is in a token other than USDT; Bitdrum pays Remesso invoices in USDT only.");
  if (m.issuedAt > nowSecs + 300) throw new UserError("This invoice hasn't been issued yet.");
  if (m.expiresAt <= nowSecs + 15 * 60) throw new UserError("This invoice has expired, or expires too soon to be paid on time.");
  if (!m.requestId) throw new UserError("This invoice has no Remesso request, so a payment from this wallet couldn't be tied to it. Ask the sender to make it with a request.");
  return { invoice, id: TypedDataEncoder.hash(domain, types, typed.message) };
}

/** The invoice's request must ask for exactly what the invoice says. */
export function invoiceTerms(inv: SignedInvoice, id: string, r: RemessoRequest, owner: string): RequestTerms {
  const m = inv.message;
  if (r.id !== m.requestId) throw new UserError("Remesso returned a different request from the one this invoice names.");
  const t = requestTerms(r, owner);
  if (t.to !== getAddress(m.recipient) || t.receiveUnits !== BigInt(m.amount)) {
    throw new UserError("This invoice's request asks for something other than the invoice: different recipient, amount or terms. Nothing was paid.");
  }
  return { ...t, expiresBy: m.expiresAt, invoiceId: id, orderId: text(m.orderId, 128)! };
}
