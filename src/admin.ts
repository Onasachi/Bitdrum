import crypto from "node:crypto";
import type http from "node:http";
import { addUpWallets, type WalletSource } from "./totals.js";
import type { BnbGasStatus } from "./wallet/gas-sponsor.js";
import { renderTotals, type CashbackTotals } from "./web/admin-page.js";
import { pageHeaders, sendNotice } from "./web/static.js";

/** Long enough that it can't be guessed, in characters a password box and a settings page both keep intact. */
const KEY_FORMAT = /^[A-Za-z0-9_-]{32,256}$/;
/** Keeps repeated reloads from re-reading every wallet, while a fresh payout shows up quickly. */
const FRESH_MS = 15_000;

/**
 * The key for the totals page. A bad value turns the page off and logs why,
 * rather than stopping the server: this page must never take wallets down.
 */
export function adminKeySetting(value: string | undefined, warn: (message: string) => void): string | undefined {
  const key = value?.trim();
  if (!key) return undefined;
  if (KEY_FORMAT.test(key) && new Set(key).size >= 8) return key;
  warn("BITDRUM_ADMIN_KEY was ignored, so the totals page stays off. Use at least 32 random letters, digits, - or _.");
  return undefined;
}

/** The password from a Basic Authorization header. The name is ignored: only the key matters. */
function presentedKey(header: string | undefined): string | undefined {
  const encoded = /^Basic +([A-Za-z0-9+/]+={0,2})$/i.exec(header ?? "")?.[1];
  if (!encoded) return undefined;
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return colon < 0 ? undefined : decoded.slice(colon + 1);
}

const digest = (value: string) => crypto.createHash("sha256").update(value).digest();

/**
 * The private totals page at /admin/. The key travels in the Authorization
 * header, never the address, so it stays out of logs and browser history.
 */
export function adminPage(opts: { key: string; wallets: () => Iterable<WalletSource>; cashback?: () => Promise<CashbackTotals>; bnbGas?: () => Promise<BnbGasStatus> }): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  const expected = digest(opts.key);
  let latest: { html: string; until: number } | undefined;
  let building: Promise<string> | undefined;

  const page = (): Promise<string> => {
    if (latest && Date.now() < latest.until) return Promise.resolve(latest.html);
    building ??= Promise.all([addUpWallets(opts.wallets()), opts.cashback?.().catch(() => undefined), opts.bnbGas?.().catch(() => undefined)])
      .then(([totals, cashback, bnbGas]) => renderTotals(totals, cashback, bnbGas))
      .then((html) => {
        const entry = { html, until: Date.now() + FRESH_MS };
        latest = entry;
        // Totals aren't kept: the copy is dropped as soon as it stops being served.
        setTimeout(() => { if (latest === entry) latest = undefined; }, FRESH_MS).unref();
        return html;
      })
      .finally(() => { building = undefined; });
    return building;
  };

  return async (req, res) => {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    if (!crypto.timingSafeEqual(digest(presentedKey(req.headers.authorization) ?? ""), expected)) {
      res.setHeader("WWW-Authenticate", 'Basic realm="Bitdrum totals", charset="UTF-8"');
      sendNotice(res, 401, "This page is private", "It's for the people who run Bitdrum.");
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      sendNotice(res, 405, "Not allowed", "This page can only be viewed.");
      return;
    }
    const html = await page();
    res.writeHead(200, { ...pageHeaders(), "Cache-Control": "no-store" }).end(req.method === "HEAD" ? undefined : html);
  };
}
