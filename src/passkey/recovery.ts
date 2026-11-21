import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { pageHeaders } from "../web/static.js";
import { ES256, checkCeremony, verifySignature } from "./webauthn.js";

/**
 * The recovery phrase page. A passkey wallet is an ordinary BIP39 phrase, so
 * the human can keep a copy that outlives the passkey and this domain.
 *
 * The page works the words out in the browser and sends them nowhere. That's
 * why it isn't a job on the passkey bridge: the agent knows the bridge's
 * session token and can read its jobs. To refuse words that aren't this
 * wallet's, the page compares them with the wallet's commitment, which the
 * server gives only to a fresh signature from that wallet's passkey: the hash
 * would otherwise let someone who glimpsed most of a phrase test the rest.
 */

const PAGE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "recovery.html");
/** base64url of WebAuthn's longest credential id, 1023 bytes. */
const CREDENTIAL = /^[A-Za-z0-9_-]{16,1364}$/;
const CHALLENGE_TTL_MS = 5 * 60_000;
/** Spent challenges remembered, oldest forgotten first. Past this only an extreme flood could matter, and it still can't forge a signature. */
const MAX_SPENT = 20_000;
const MAX_BODY = 16 * 1024;

export interface RecoveryParams {
  /** PRF salt the wallet derives from. */
  salt: string;
  /** Bytes of the PRF output used as BIP39 entropy: 16 is 12 words, 32 is 24. */
  bytes: 16 | 32;
}

/** What a passkey's own signature may read about its wallet. */
export interface RecoveryRecord extends RecoveryParams {
  /** Null on a wallet whose record can't prove the signature yet: it needs one unlock first. */
  walletCheck: string | null;
  createdAt?: string;
  /** Rebuilt from the passkey after its record was lost: matching it doesn't confirm this was the wallet used. */
  rebuilt?: boolean;
}

/** A wallet's record as stored, with the keys that may read it. */
export interface StoredRecovery extends RecoveryRecord {
  publicKeys?: string[];
  publicKeyAlg?: number;
}

export interface RecoverySource {
  rpId: string;
  origin: () => string;
  /** For a passkey with no record: how this server's wallets derive today. */
  fallback: RecoveryParams;
  /** And how the earliest wallets did, which a passkey with no record might be. */
  older: RecoveryParams[];
  records(credentialId: string): StoredRecovery[];
}

/** The page with its settings and BIP39 word list filled in, and the hash its CSP allows for its one script. */
export function recoveryPage(src: Pick<RecoverySource, "rpId" | "fallback" | "older">): { html: string; hash: string } {
  const json = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
  const html = fs
    .readFileSync(PAGE_FILE, "utf8")
    .replace("__CONFIG__", () => json({ rpId: src.rpId, fallback: src.fallback, older: src.older }))
    .replace("__WORDS__", () => json(wordlist));
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
  return { html, hash: crypto.createHash("sha256").update(script).digest("base64") };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): true {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }).end(JSON.stringify(body));
  return true;
}

async function readSmall(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Serves /recovery, and the two lookups behind it. They aren't rate limited on
 * purpose: this is how someone gets back into their wallet, so a flood from
 * elsewhere must not be able to spend a shared allowance and lock them out.
 */
export class RecoveryPage {
  private built?: { html: string; hash: string };
  /**
   * Challenges are signed rather than stored, so nobody can use them up and
   * lock people out of their words. Only spent ones are remembered.
   */
  private readonly key = crypto.randomBytes(32);
  private readonly spent = new Map<string, number>();

  constructor(private readonly src: RecoverySource) {}

  /** Returns false for paths it doesn't own. */
  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    if (pathname === "/recovery" && (req.method === "GET" || req.method === "HEAD")) {
      const page = (this.built ??= recoveryPage(this.src));
      const headers = pageHeaders([page.hash]);
      res
        .writeHead(200, {
          ...headers,
          // Nothing on this page submits a form, and no copy of it should stay in a cache.
          "Content-Security-Policy": headers["Content-Security-Policy"]!.replace("form-action 'self'", "form-action 'none'"),
          "Cache-Control": "no-store",
        })
        .end(req.method === "HEAD" ? undefined : page.html);
      return true;
    }
    if (req.method !== "POST" || (pathname !== "/recovery/challenge" && pathname !== "/recovery/record")) return false;
    if (pathname === "/recovery/challenge") return sendJson(res, 200, { challenge: this.issue() });
    return this.answer(req, res);
  }

  private mac(body: Buffer): Buffer {
    return crypto.createHmac("sha256", this.key).update(body).digest().subarray(0, 24);
  }

  /** Expiry and randomness, signed with this process's key. */
  private issue(): string {
    const body = crypto.randomBytes(24);
    body.writeBigUInt64BE(BigInt(Date.now() + CHALLENGE_TTL_MS));
    return Buffer.concat([body, this.mac(body)]).toString("base64url");
  }

  /** True once per challenge this server issued, until it expires. */
  private take(challenge: string): boolean {
    const raw = Buffer.from(challenge, "base64url");
    if (raw.length !== 48 || raw.toString("base64url") !== challenge) return false;
    const body = raw.subarray(0, 24);
    if (!crypto.timingSafeEqual(raw.subarray(24), this.mac(body))) return false;
    const until = Number(body.readBigUInt64BE());
    const now = Date.now();
    if (until <= now || this.spent.has(challenge)) return false;
    for (const [c, expires] of this.spent) {
      if (expires > now && this.spent.size < MAX_SPENT) break;
      this.spent.delete(c);
    }
    this.spent.set(challenge, until);
    return true;
  }

  /** The records this passkey's fresh signature proves. An unproven claim on its id is simply not returned. */
  private async answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<true> {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(await readSmall(req)) as Record<string, unknown>;
    } catch {
      return sendJson(res, 400, { error: "Body must be JSON." });
    }
    const text = (k: string) => (typeof body?.[k] === "string" ? (body[k] as string) : "");
    const bytes = (k: string) => new Uint8Array(Buffer.from(text(k), "base64url"));
    const id = text("credentialId");
    if (!this.take(text("challenge"))) return sendJson(res, 409, { error: "This check expired. Try again." });
    if (!CREDENTIAL.test(id)) return sendJson(res, 400, { error: "Not a passkey id." });
    const signature = bytes("signature");
    let signed: Uint8Array;
    try {
      signed = checkCeremony(
        { prf: new Uint8Array(0), credentialId: bytes("credentialId"), authenticatorData: bytes("authenticatorData"), clientDataJSON: bytes("clientDataJSON"), signature },
        { challenge: new Uint8Array(Buffer.from(text("challenge"), "base64url")), origin: this.src.origin(), rpId: this.src.rpId },
      );
    } catch {
      return sendJson(res, 403, { error: "That passkey answer doesn't check out." });
    }
    const records = this.src.records(id).flatMap(({ salt, bytes: size, walletCheck, createdAt, rebuilt, publicKeys, publicKeyAlg }): RecoveryRecord[] => {
      if (!publicKeys?.length) return [{ salt, bytes: size, walletCheck: null }];
      const proven = publicKeys.some((key) => verifySignature(key, publicKeyAlg ?? ES256, signed, signature));
      return proven ? [{ salt, bytes: size, walletCheck, ...(createdAt ? { createdAt } : {}), ...(rebuilt ? { rebuilt } : {}) }] : [];
    });
    return sendJson(res, 200, { records });
  }
}
