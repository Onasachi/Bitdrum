import crypto from "node:crypto";
import { UserError } from "./errors.js";

/**
 * Who is sending a Naira payout. Busha needs this once per wallet before it
 * pays a bank. It exists only in memory, for the one request that hands it to
 * Textile: it is never stored or logged, and it never reaches the agent.
 */
export interface NairaSender {
  firstName: string;
  lastName: string;
  email: string;
  /** International format, e.g. +2348012345678. */
  phone: string;
  /** dd-mm-yyyy, the format Textile takes. */
  birthDate: string;
  line1: string;
  /** Empty when there is none. */
  line2: string;
  city: string;
  state: string;
  postalCode: string;
  /** The human ticked the box accepting Busha's terms. */
  acceptedTerms: true;
}

/** Long enough to find a postal code, short enough not to hold up other prompts for long. */
export const SENDER_FORM_MS = 10 * 60_000;

/** The order the human's signature covers. `senderDetails` in page.html hashes the same order. */
const FIELDS = ["firstName", "lastName", "email", "phone", "birthDate", "line1", "line2", "city", "state", "postalCode"] as const;

const NAME = /^[\p{L}\p{M}][\p{L}\p{M} .'’-]{0,59}$/u;
const PLACE = /^[\p{L}\p{M}0-9][\p{L}\p{M}0-9 .,'’#&()/-]{0,119}$/u;
const POSTAL = /^[A-Za-z0-9][A-Za-z0-9 -]{1,11}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/;
const PHONE = /^\+[1-9]\d{7,14}$/;
const BIRTH = /^(\d{2})-(\d{2})-(\d{4})$/;

function realBirthDate(v: string): boolean {
  const m = BIRTH.exec(v);
  if (!m) return false;
  const [day, month, year] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(Date.UTC(year, month - 1, day));
  return year >= 1900 && at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day && at.getTime() < Date.now();
}

const RULES: Record<(typeof FIELDS)[number], { ok: (v: string) => boolean; fix: string }> = {
  firstName: { ok: (v) => NAME.test(v), fix: "Check your first name." },
  lastName: { ok: (v) => NAME.test(v), fix: "Check your last name." },
  email: { ok: (v) => v.length <= 254 && EMAIL.test(v), fix: "Check your email address." },
  phone: { ok: (v) => PHONE.test(v), fix: "Enter a phone number like 0801 234 5678 or +234 801 234 5678." },
  birthDate: { ok: realBirthDate, fix: "Check your date of birth." },
  line1: { ok: (v) => PLACE.test(v), fix: "Check your home address." },
  line2: { ok: (v) => v === "" || PLACE.test(v), fix: "Check the flat or unit." },
  city: { ok: (v) => PLACE.test(v), fix: "Check your city." },
  state: { ok: (v) => PLACE.test(v), fix: "Check your state." },
  postalCode: { ok: (v) => POSTAL.test(v), fix: "Check your postal code." },
};

/**
 * Holds what the page sent to the rules, in a UserError the human can act on.
 * Nothing is cleaned up here: what the human signed is exactly what goes to Busha.
 */
export function checkNairaSender(raw: unknown): NairaSender {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new UserError("Those details couldn't be read. Nothing was saved.");
  const d = raw as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const k of FIELDS) {
    const v = d[k];
    if (typeof v !== "string" || v !== v.normalize("NFC").trim() || v.includes("  ") || !RULES[k].ok(v)) throw new UserError(RULES[k].fix);
    out[k] = v;
  }
  if (d.acceptedTerms !== true) throw new UserError("Accept Busha's terms to continue.");
  return { ...(out as Omit<NairaSender, "acceptedTerms">), acceptedTerms: true };
}

/** The challenge a passkey signs: one form's nonce and exactly these values. */
export function senderChallenge(nonce: Uint8Array, d: NairaSender): Uint8Array {
  const signed = JSON.stringify([...FIELDS.map((k) => d[k]), d.acceptedTerms]);
  return new Uint8Array(crypto.createHash("sha256").update(`bitdrum/naira-sender/v1\n${Buffer.from(nonce).toString("hex")}\n${signed}`).digest());
}
