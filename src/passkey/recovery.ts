import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { pageHeaders } from "../web/static.js";

/**
 * The recovery phrase page. A passkey wallet is an ordinary BIP39 phrase, so
 * the human can keep a copy that outlives the passkey and this domain.
 *
 * The words are worked out in the browser from the passkey and go nowhere.
 * That's why this is its own page rather than a job on the passkey bridge:
 * the agent knows the bridge's session token and can read its jobs. Nothing
 * here takes a token, and the only thing the server contributes is the public
 * record below, so the page can refuse to show words that aren't this wallet's.
 */

const PAGE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "recovery.html");
const CREDENTIAL = /^[A-Za-z0-9_-]{16,1024}$/;

export interface RecoveryParams {
  /** PRF salt the wallet derives from. */
  salt: string;
  /** Bytes of the PRF output used as BIP39 entropy: 16 is 12 words, 32 is 24. */
  bytes: 16 | 32;
}

/** How one wallet derives, and the commitment its words must match. Nothing here is secret. */
export interface RecoveryRecord extends RecoveryParams {
  /** Null on a wallet from before commitments, until its next unlock. */
  walletCheck: string | null;
}

export interface RecoverySource {
  rpId: string;
  /** For a passkey with no record: how this server's wallets derive. */
  fallback: RecoveryParams;
  records(credentialId: string): RecoveryRecord[];
  /** Rate limit for record lookups. */
  allow?: (req: http.IncomingMessage) => boolean;
}

/** The page with its settings and BIP39 word list filled in, and the hash its CSP allows for its one script. */
export function recoveryPage(src: Pick<RecoverySource, "rpId" | "fallback">): { html: string; hash: string } {
  const json = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
  const html = fs
    .readFileSync(PAGE_FILE, "utf8")
    .replace("__CONFIG__", () => json({ rpId: src.rpId, fallback: src.fallback }))
    .replace("__WORDS__", () => json(wordlist));
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
  return { html, hash: crypto.createHash("sha256").update(script).digest("base64") };
}

/** Serves /recovery and /recovery/record. Returns false for other paths. */
export function handleRecovery(req: http.IncomingMessage, res: http.ServerResponse, src: RecoverySource, built?: { html: string; hash: string }): boolean {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/recovery" && (req.method === "GET" || req.method === "HEAD")) {
    const page = built ?? recoveryPage(src);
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
  if (url.pathname === "/recovery/record" && req.method === "GET") {
    const send = (status: number, body: unknown) =>
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }).end(JSON.stringify(body));
    if (src.allow && !src.allow(req)) {
      send(429, { error: "Too many lookups. Try again later." });
      return true;
    }
    const id = url.searchParams.get("credential") ?? "";
    if (!CREDENTIAL.test(id)) {
      send(400, { error: "Not a passkey id." });
      return true;
    }
    send(200, { records: src.records(id).map(({ salt, bytes, walletCheck }) => ({ salt, bytes, walletCheck })) });
    return true;
  }
  return false;
}
