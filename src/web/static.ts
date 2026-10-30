import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The brand stylesheet, its fonts and the Bitdrum mark, shared by the landing
 * page, the OAuth consent pages and the passkey page. Served at /assets/ on
 * every origin Bitdrum answers on, before any session-token check: a stylesheet
 * or font request carries no token.
 */
const ASSET_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "assets");

const TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

/** Serves one file from src/web/assets, or 404s. `rel` is the path after /assets/. */
export function serveAsset(rel: string, res: http.ServerResponse): void {
  const file = path.normalize(path.join(ASSET_DIR, rel));
  const type = TYPES[path.extname(file)];
  if (!type || !file.startsWith(ASSET_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
    return;
  }
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" });
  fs.createReadStream(file).pipe(res);
}

/** Headers for Bitdrum's own HTML pages: no framing, no sniffing, no third-party anything. */
export function pageHeaders(scriptHashes: string[] = []): Record<string, string> {
  const scripts = scriptHashes.length ? scriptHashes.map((h) => `'sha256-${h}'`).join(" ") : "'none'";
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; script-src ${scripts}; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/**
 * A branded page for the short messages the server has to show on its own —
 * an expired link, a rate limit, a wrong address — so no route drops the user
 * onto bare browser-default text.
 */
export function noticePage(title: string, message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#17140f"><link rel="icon" href="/assets/favicon.png" type="image/png">
<link rel="stylesheet" href="/assets/brand.css">
<style>
  body { min-height:100vh; display:grid; place-items:center; padding:20px; }
  main { width:100%; max-width:440px; padding:30px; border:1px solid var(--line); border-radius:var(--radius-lg); background:var(--surface); }
  .lockup { font-size:19px; margin-bottom:24px; }
  h1 { font-size:24px; line-height:1.2; margin:0 0 10px; }
  p { color:var(--body); margin:0 0 22px; }
</style>
<title>Bitdrum</title></head><body><main>
<div class="lockup"><img class="mark" src="/assets/favicon.png" alt="" width="24" height="24"><span class="wordmark">bitdrum</span></div>
<h1>${esc(title)}</h1><p>${esc(message)}</p>
<a class="btn btn-secondary" href="/">Go to the Bitdrum home page</a>
</main></body></html>`;
}

/** Sends `noticePage` with the right headers. */
export function sendNotice(res: http.ServerResponse, status: number, title: string, message: string): void {
  res.writeHead(status, { ...pageHeaders(), "Cache-Control": "no-store" }).end(noticePage(title, message));
}
