/**
 * The Paycrest route's KYC: Cracked Studios checks each sender with Self
 * before their first payout (KYC policy 7.5, AML policy 7.2).
 *
 * Records live in their own database, outside each wallet's folder, because
 * the law keeps them for five years after the wallet's last Paycrest payout,
 * even if the user deletes their account. The AI app only ever learns whether
 * the check passed: nothing here returns a name, a date or a number to a tool.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import Database from "better-sqlite3";
import { errorMessage } from "../errors.js";
import { type SelfClient, verifySelfWebhook, type VerificationCompleted } from "./self.js";

const DAY_MS = 86_400_000;
/** Money Laundering (Prevention and Prohibition) Act 2022: five years. */
const KEEP_MS = 5 * 365 * DAY_MS;
/** A session's link stays usable this long; one with less left is replaced. */
const SESSION_SECS = 3600;
const REUSE_MIN_LEFT_MS = 10 * 60_000;
/**
 * A link older than this that Self still calls pending is given up on: a new
 * one is offered. On 2026-12-09 a sender's scan showed as approved in the Self
 * app, but Self's session stayed pending and its retries failed, so Bitdrum
 * said "in progress" for the link's whole hour. A check that worked on
 * 2026-12-08 took 90 seconds from link to result, scan included. A late
 * result for the old session still counts.
 */
const STALL_MS = 3 * 60_000;
const MAX_BODY = 256 * 1024;

/**
 * Countries under comprehensive UN, US, UK or EU sanctions, or on FATF's list
 * for a call for action (AML policy 7.7), as ISO 3166-1 alpha-3. A document
 * from one of them, or a holder of that nationality, can't pass, whatever the
 * flow in Self's dashboard says.
 */
export const BLOCKED_COUNTRIES = ["CUB", "IRN", "PRK", "SYR", "MMR"] as const;

/** What the flow in Self's dashboard must reveal, for the KYC record (KYC policy 7.5). */
const REVEALS = ["name", "dateOfBirth", "nationality", "idNumber", "issuingState", "expiryDate"] as const;

/** The same reveals under the names Self's dashboard uses. */
const REVEAL_ALIASES: Partial<Record<(typeof REVEALS)[number], string>> = { name: "fullName", idNumber: "documentNumber", expiryDate: "expirationDate" };

/** Self's attestation ids, as its contracts number them. */
const DOCUMENT_TYPES: Record<string, string> = { "1": "passport", "2": "national ID card", "3": "Aadhaar" };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,              -- Bitdrum's id, sent to Self as externalUuid
  user_id TEXT NOT NULL,
  wallet TEXT,                      -- the wallet's EVM address when the check started
  self_id TEXT NOT NULL,
  url TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  reason TEXT,
  verification_id TEXT,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id, created_at);
CREATE TABLE IF NOT EXISTS identities (
  user_id TEXT PRIMARY KEY,
  nullifier TEXT NOT NULL UNIQUE,   -- Self's code for the document: one document, one wallet
  environment TEXT NOT NULL,
  name TEXT NOT NULL,
  date_of_birth TEXT NOT NULL,
  nationality TEXT NOT NULL,
  document_type TEXT,
  document_number TEXT NOT NULL,
  issuing_state TEXT NOT NULL,
  expiry_date TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  wallet TEXT,
  verification_id TEXT NOT NULL,
  verified_at INTEGER NOT NULL,
  last_payout_at INTEGER
);
CREATE TABLE IF NOT EXISTS payouts (
  payout_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  nullifier TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS flags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL,
  at INTEGER NOT NULL
);
`;

export type SelfCheckState =
  | { state: "verified" }
  | { state: "expired" }
  | { state: "pending" }
  /** The last link has sat unfinished at Self for over 3 minutes: offer a new one. */
  | { state: "stalled" }
  | { state: "refused"; reason: string }
  | { state: "none" };

/** One wallet's view, which `PaymentService` uses. */
export interface SelfCheckHooks {
  passed(): Promise<boolean>;
  state(): Promise<SelfCheckState>;
  /** A link to Self's check for this wallet's owner. Only the passkey page receives it. */
  link(wallet?: string): Promise<string>;
  /** Records a Paycrest payout against the verified sender. */
  paidOut(payoutId: string): void;
}

interface IdentityRow {
  user_id: string;
  nullifier: string;
  environment: string;
  expires_at: number;
  last_payout_at: number | null;
  verified_at: number;
}

interface SessionRow {
  id: string;
  user_id: string;
  wallet: string | null;
  self_id: string;
  url: string;
  created_at: number;
  expires_at: number;
  status: string;
  reason: string | null;
  verification_id: string | null;
}

/** A date from Self's reveal: YYYY-MM-DD, DD-MM-YYYY, DD-MM-YY or YYMMDD. Undefined if it can't be read. */
export function parseDocDate(raw: string, kind: "birth" | "expiry", nowMs = Date.now()): number | undefined {
  const s = raw.trim();
  let y: number, m: number, d: number;
  let two = false;
  let r: RegExpMatchArray | null;
  if ((r = s.match(/^(\d{4})-(\d{2})-(\d{2})/))) [y, m, d] = [+r[1]!, +r[2]!, +r[3]!];
  else if ((r = s.match(/^(\d{2})[-/.](\d{2})[-/.](\d{4})$/))) [d, m, y] = [+r[1]!, +r[2]!, +r[3]!];
  else if ((r = s.match(/^(\d{2})[-/.](\d{2})[-/.](\d{2})$/))) ([d, m, y] = [+r[1]!, +r[2]!, +r[3]!]), (two = true);
  else if ((r = s.match(/^(\d{2})(\d{2})(\d{2})$/))) ([y, m, d] = [+r[1]!, +r[2]!, +r[3]!]), (two = true);
  else return undefined;
  if (two) {
    const year = new Date(nowMs).getUTCFullYear();
    // A birth year can't be in the future; an expiry year is this century.
    y = kind === "birth" ? (2000 + y > year ? 1900 + y : 2000 + y) : 2000 + y;
  }
  if (m < 1 || m > 12 || d < 1 || d > 31) return undefined;
  const ms = Date.UTC(y, m - 1, d);
  return Number.isFinite(ms) ? ms : undefined;
}

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : undefined);

/** Self's attestation id, from wherever the event carries it. */
function documentType(e: VerificationCompleted): string | null {
  const a = e.proof_attributes;
  const p = (e.proof ?? {}) as Record<string, unknown>;
  const id = text(a.documentType) ?? text(a.attestationId) ?? text(p.attestationId) ?? text(p.attestation_id);
  if (!id) return null;
  return DOCUMENT_TYPES[id] ?? id;
}

export interface SelfChecksOptions {
  client: SelfClient;
  webhookSecret: string;
  /** Holds identity/self.db, outside every wallet's folder. */
  dataDir: string;
  now?: () => number;
  log?: (msg: string) => void;
}

export class SelfChecks {
  private readonly db: Database.Database;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;

  constructor(private readonly o: SelfChecksOptions) {
    const dir = path.join(o.dataDir, "identity");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new Database(path.join(dir, "self.db"));
    this.db.pragma("journal_mode = WAL");
    this.db.exec(SCHEMA);
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.forgetOld();
  }

  close(): void {
    this.db.close();
  }

  get environment(): "test" | "live" {
    return this.o.client.environment;
  }

  /** Removes records past their five years, counted from the last Paycrest payout (or the check, if none). */
  forgetOld(): number {
    const before = this.now() - KEEP_MS;
    const gone = this.db.prepare("DELETE FROM identities WHERE COALESCE(last_payout_at, verified_at) < ?").run(before).changes;
    this.db.prepare("DELETE FROM sessions WHERE created_at < ?").run(before);
    this.db.prepare("DELETE FROM payouts WHERE at < ? AND user_id NOT IN (SELECT user_id FROM identities)").run(before);
    return gone;
  }

  private identity(userId: string): IdentityRow | undefined {
    return this.db.prepare("SELECT * FROM identities WHERE user_id = ?").get(userId) as IdentityRow | undefined;
  }

  passed(userId: string): boolean {
    const row = this.identity(userId);
    return Boolean(row && row.environment === this.o.client.environment && row.expires_at > this.now());
  }

  /** Where this wallet's check stands, asking Self about a link that's still open. */
  async state(userId: string): Promise<SelfCheckState> {
    const row = this.identity(userId);
    if (row && row.environment === this.o.client.environment) return row.expires_at > this.now() ? { state: "verified" } : { state: "expired" };
    const last = this.db.prepare("SELECT * FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").get(userId) as SessionRow | undefined;
    if (!last) return { state: "none" };
    if (last.status === "refused" || last.status === "invalid" || last.status === "error") return { state: "refused", reason: last.reason ?? "Self couldn't verify the document." };
    if (last.status !== "pending") return { state: "none" };
    if (last.expires_at <= this.now()) return { state: "none" };
    try {
      const s = await this.o.client.getSession(last.self_id);
      // A valid session waits for Self's webhook, which alone carries the document's code.
      if (s.status === "valid") return { state: "pending" };
      if (s.status === "pending") return last.created_at < this.now() - STALL_MS ? { state: "stalled" } : { state: "pending" };
      if (s.status === "expired") return { state: "none" };
      return { state: "refused", reason: last.reason ?? "Self couldn't verify the document." };
    } catch (err) {
      this.log(`self: couldn't read a session: ${errorMessage(err)}`);
      return { state: "pending" };
    }
  }

  /** The open link for this wallet, or a new one. */
  async link(userId: string, wallet?: string): Promise<string> {
    const open = this.db
      .prepare("SELECT * FROM sessions WHERE user_id = ? AND status = 'pending' AND expires_at > ? AND created_at > ? ORDER BY created_at DESC LIMIT 1")
      .get(userId, this.now() + REUSE_MIN_LEFT_MS, this.now() - STALL_MS) as SessionRow | undefined;
    if (open) return open.url;
    const id = crypto.randomUUID();
    const s = await this.o.client.createSession(id, SESSION_SECS);
    const expires = Date.parse(s.expiresAt);
    this.db
      .prepare("INSERT INTO sessions (id, user_id, wallet, self_id, url, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, userId, wallet ?? null, s.id, s.verificationUrl, this.now(), Number.isFinite(expires) ? expires : this.now() + SESSION_SECS * 1000);
    return s.verificationUrl;
  }

  paidOut(userId: string, payoutId: string): void {
    const row = this.identity(userId);
    if (!row) return;
    const at = this.now();
    this.db.transaction(() => {
      this.db.prepare("INSERT OR IGNORE INTO payouts (payout_id, user_id, nullifier, at) VALUES (?, ?, ?, ?)").run(payoutId, userId, row.nullifier, at);
      this.db.prepare("UPDATE identities SET last_payout_at = ? WHERE user_id = ?").run(at, userId);
    })();
  }

  private flag(userId: string, kind: string, detail: string): void {
    this.db.prepare("INSERT INTO flags (user_id, kind, detail, at) VALUES (?, ?, ?, ?)").run(userId, kind, detail, this.now());
    // The Compliance Officer reviews these (KYC policy 9.3, AML policy 9.4). No personal data in the log.
    this.log(`self: warning sign for user ${userId}: ${kind}`);
  }

  private refuse(session: SessionRow, e: VerificationCompleted, reason: string): "refused" {
    this.db
      .prepare("UPDATE sessions SET status = 'refused', reason = ?, verification_id = ?, completed_at = ? WHERE id = ?")
      .run(reason, e.verification_id, this.now(), session.id);
    return "refused";
  }

  /**
   * Applies one of Self's events. The signature was checked by the caller;
   * the session it names must be one Bitdrum opened, and in this key's
   * environment. Returns what happened, for the reply and for tests.
   */
  apply(e: VerificationCompleted): "ignored" | "duplicate" | "verified" | "refused" {
    if (e?.type !== "verification.completed" || typeof e.external_uuid !== "string") return "ignored";
    const session = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(e.external_uuid) as SessionRow | undefined;
    if (!session) return "ignored";
    if (session.verification_id === e.verification_id) return "duplicate";
    if (e.environment !== this.o.client.environment) return this.refuse(session, e, `A ${e.environment} check can't pass on Bitdrum's ${this.o.client.environment} service.`);

    if (e.status !== "valid") {
      const reason = text(e.reason) ?? "Self couldn't verify the document.";
      if (/ofac|sanction/i.test(reason)) this.flag(session.user_id, "possible_ofac_match", reason.slice(0, 200));
      this.db
        .prepare("UPDATE sessions SET status = ?, reason = ?, verification_id = ?, completed_at = ? WHERE id = ?")
        .run(e.status, reason.slice(0, 300), e.verification_id, this.now(), session.id);
      return "refused";
    }

    const a = e.proof_attributes ?? {};
    const nullifier = text(e.nullifier);
    if (!nullifier) return this.refuse(session, e, "Self's answer didn't identify the document.");
    // The flow's own checks, which the dashboard sets: refuse a flow that dropped one.
    if (a.ofac !== true) {
      this.log("self: the flow doesn't screen against OFAC; turn it on in Self's dashboard");
      return this.refuse(session, e, "Bitdrum's check with Self is misconfigured (no OFAC screening). Nothing was recorded.");
    }
    if (!(typeof a.minimumAge === "number" && a.minimumAge >= 18)) {
      this.log("self: the flow doesn't prove age 18 or over; set it in Self's dashboard");
      return this.refuse(session, e, "Bitdrum's check with Self is misconfigured (no age check). Nothing was recorded.");
    }
    // Self's dashboard names some reveals differently from its webhook docs: take either.
    const reveal = (k: (typeof REVEALS)[number]) => text(a[k]) ?? (REVEAL_ALIASES[k] ? text(a[REVEAL_ALIASES[k]!]) : undefined);
    const missing = REVEALS.filter((k) => !reveal(k));
    if (missing.length) {
      this.log(`self: the flow doesn't reveal ${missing.join(", ")}; turn them on in Self's dashboard`);
      return this.refuse(session, e, "Bitdrum's check with Self is misconfigured (the KYC record would be incomplete). Nothing was recorded.");
    }
    const r = Object.fromEntries(REVEALS.map((k) => [k, reveal(k)!])) as Record<(typeof REVEALS)[number], string>;
    const country = (c: string) => c.toUpperCase();
    if ((BLOCKED_COUNTRIES as readonly string[]).some((c) => c === country(r.nationality) || c === country(r.issuingState))) {
      this.flag(session.user_id, "sanctioned_jurisdiction", `nationality or issuing state in ${BLOCKED_COUNTRIES.join("/")}`);
      return this.refuse(session, e, "Bitdrum can't serve holders of this document (sanctioned jurisdiction).");
    }
    const born = parseDocDate(r.dateOfBirth, "birth", this.now());
    const expires = parseDocDate(r.expiryDate, "expiry", this.now());
    if (born === undefined || expires === undefined) {
      this.log("self: couldn't read the document's dates; Bitdrum's parser needs Self's date format");
      return this.refuse(session, e, "Bitdrum couldn't read the document's dates. Nothing was recorded; the Bitdrum team has been told.");
    }
    if (expires <= this.now()) return this.refuse(session, e, "This document has expired. Use one that's still valid.");
    const eighteen = new Date(born);
    eighteen.setUTCFullYear(eighteen.getUTCFullYear() + 18);
    if (eighteen.getTime() > this.now()) return this.refuse(session, e, "The holder must be 18 or over.");

    const holder = this.db.prepare("SELECT user_id FROM identities WHERE nullifier = ?").get(nullifier) as { user_id: string } | undefined;
    if (holder && holder.user_id !== session.user_id) {
      this.flag(session.user_id, "document_reused", `document already verified another wallet (user ${holder.user_id})`);
      return this.refuse(session, e, "This document has already verified another Bitdrum wallet. One document can verify only one wallet.");
    }

    const verifiedAt = Number.isFinite(Date.parse(e.verified_at)) ? Date.parse(e.verified_at) : this.now();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO identities (user_id, nullifier, environment, name, date_of_birth, nationality, document_type, document_number, issuing_state, expiry_date, expires_at, wallet, verification_id, verified_at)
           VALUES (@user, @nullifier, @env, @name, @dob, @nat, @type, @num, @state, @expiry, @expiresAt, @wallet, @vid, @at)
           ON CONFLICT (user_id) DO UPDATE SET nullifier = excluded.nullifier, environment = excluded.environment, name = excluded.name,
             date_of_birth = excluded.date_of_birth, nationality = excluded.nationality, document_type = excluded.document_type,
             document_number = excluded.document_number, issuing_state = excluded.issuing_state, expiry_date = excluded.expiry_date,
             expires_at = excluded.expires_at, wallet = excluded.wallet, verification_id = excluded.verification_id, verified_at = excluded.verified_at`,
        )
        .run({
          user: session.user_id,
          nullifier,
          env: e.environment,
          name: r.name,
          dob: r.dateOfBirth,
          nat: r.nationality,
          type: documentType(e),
          num: r.idNumber,
          state: r.issuingState,
          expiry: r.expiryDate,
          expiresAt: expires,
          wallet: session.wallet,
          vid: e.verification_id,
          at: verifiedAt,
        });
      this.db.prepare("UPDATE sessions SET status = 'valid', reason = NULL, verification_id = ?, completed_at = ? WHERE id = ?").run(e.verification_id, this.now(), session.id);
    })();
    return "verified";
  }

  /** A sender's KYC record and payouts, for a request from Paycrest (KYC policy 7.5). Never for a tool. */
  record(userId: string): { identity: Record<string, unknown> | undefined; payouts: unknown[]; flags: unknown[] } {
    return {
      identity: this.db.prepare("SELECT * FROM identities WHERE user_id = ?").get(userId) as Record<string, unknown> | undefined,
      payouts: this.db.prepare("SELECT payout_id, at FROM payouts WHERE user_id = ? ORDER BY at").all(userId),
      flags: this.db.prepare("SELECT kind, detail, at FROM flags WHERE user_id = ? ORDER BY at").all(userId),
    };
  }

  forUser(userId: string): SelfCheckHooks {
    return {
      passed: async () => this.passed(userId),
      state: () => this.state(userId),
      link: (wallet) => this.link(userId, wallet),
      paidOut: (payoutId) => this.paidOut(userId, payoutId),
    };
  }

  /** Self's webhook. Does its work before answering, so a failure gets a 500 and Self delivers again. */
  webhook() {
    const reply = (res: http.ServerResponse, status: number, body: string) => {
      res.writeHead(status, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end(body);
    };
    return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
      if (req.method !== "POST") return reply(res, 405, "POST only");
      if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) return reply(res, 413, "too large");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY) return reply(res, 413, "too large");
        chunks.push(chunk as Buffer);
      }
      const raw = Buffer.concat(chunks);
      // A bad signature won't pass on a retry, so it gets a 4xx.
      // Every delivery is logged, without its contents, so a check that never finished can be told apart from one Bitdrum turned away.
      if (!verifySelfWebhook(raw, req.headers, this.o.webhookSecret, Math.floor(this.now() / 1000))) {
        const stamp = Number(req.headers["webhook-timestamp"] ?? req.headers["svix-timestamp"]);
        const skew = Number.isFinite(stamp) ? Math.round(this.now() / 1000 - stamp) : undefined;
        this.log(`self webhook: refused a delivery with a bad signature (${skew === undefined ? "no timestamp" : `sent ${skew} s ago`}): check SELF_WEBHOOK_SECRET against Self's dashboard`);
        return reply(res, 400, "invalid signature");
      }
      let event: VerificationCompleted;
      try {
        event = JSON.parse(raw.toString("utf8")) as VerificationCompleted;
      } catch {
        this.log("self webhook: refused a signed delivery whose body isn't JSON");
        return reply(res, 400, "invalid body");
      }
      try {
        const outcome = this.apply(event);
        this.log(`self webhook: ${String(event?.type ?? "no type").slice(0, 40)}, ${outcome === "ignored" ? "ignored (not a session Bitdrum opened, or not a result)" : outcome}`);
        return reply(res, 200, outcome);
      } catch (err) {
        this.log(`self webhook: ${errorMessage(err)}`);
        return reply(res, 500, "try again");
      }
    };
  }
}
