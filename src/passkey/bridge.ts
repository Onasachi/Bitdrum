import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { sendNotice, serveAsset } from "../web/static.js";

/**
 * Runs WebAuthn ceremonies for a Node process.
 *
 * Passkeys only exist in browsers and native apps, so the bridge serves a
 * page on http://localhost (a secure context, rpId "localhost") that loads
 * Breez's own browser `PasskeyProvider` and executes whatever ceremony Node
 * queues. Results come back over the same loopback connection.
 *
 * Every API call needs the per-session token from the page URL. Knowing the
 * token is not enough to fake a result that matters: wallet seeds and
 * approvals come from PRF outputs only the user's authenticator can produce.
 */

export interface Prompt {
  title: string;
  /** Lines shown under the title, e.g. a payment summary. */
  detail?: string[];
  /** Button label. */
  action: string;
  tone?: "default" | "pay";
  /** Text shown in a copy box (e.g. a connector URL). */
  copy?: string;
}

/**
 * `show` displays a prompt with no ceremony and resolves once the page has rendered it.
 * `redirect` sends the browser to `args[0]` (e.g. back to Claude after OAuth sign-in).
 */
export type BridgeMethod = "deriveSeeds" | "createPasskey" | "isSupported" | "show" | "redirect";

interface Job {
  id: string;
  method: BridgeMethod;
  args: unknown[];
  prompt: Prompt;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface BridgeOptions {
  rpName: string;
  userName: string;
  /**
   * Public origin (e.g. https://bitdrum.onrender.com) when the page is served
   * by an external HTTP server that calls `handle`. Unset: the bridge listens
   * on http://localhost itself.
   */
  origin?: string;
  /** Opens the page in the default browser when a ceremony is queued and no page is connected. */
  openBrowser?: boolean;
  log?: (msg: string) => void;
  jobTimeoutMs?: number;
}

const SDK_WEB_DIR = path.join(path.dirname(createRequire(import.meta.url).resolve("@breeztech/breez-sdk-spark")), "..", "web");
const PAGE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "page.html");
const POLL_HOLD_MS = 20_000;
const CONNECTED_GRACE_MS = POLL_HOLD_MS + 5_000;

export class PasskeyBridge {
  private server?: http.Server;
  private port = 0;
  private readonly token = crypto.randomBytes(24).toString("base64url");
  private queue: Job[] = [];
  private active = new Map<string, Job>();
  private waiters: Array<(job: Job | null) => void> = [];
  private lastSeen = 0;

  constructor(private readonly opts: BridgeOptions) {}

  /** Session token: identifies this bridge's page and API calls. */
  get sessionToken(): string {
    return this.token;
  }

  get url(): string {
    return `${this.opts.origin ?? `http://localhost:${this.port}`}/?t=${this.token}`;
  }

  /** WebAuthn relying party id: the page's hostname. */
  get rpId(): string {
    return this.opts.origin ? new URL(this.opts.origin).hostname : "localhost";
  }

  private get remote(): boolean {
    return this.opts.origin !== undefined;
  }

  async start(): Promise<void> {
    if (this.server || this.remote) return;
    const server = http.createServer((req, res) => {
      this.handle(req, res)
        .then((handled) => {
          if (!handled) res.writeHead(404).end();
        })
        .catch((err) => {
          res.writeHead(500).end(String(err));
        });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      // Loopback only. Browsers resolve "localhost" to 127.0.0.1 (or fall back to it).
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.server = server;
    this.port = (server.address() as { port: number }).port;
    this.opts.log?.(`passkey page: ${this.url}`);
  }

  async stop(): Promise<void> {
    for (const job of [...this.queue, ...this.active.values()]) job.reject(new Error("passkey bridge stopped"));
    this.queue = [];
    this.active.clear();
    for (const w of this.waiters) w(null);
    this.waiters = [];
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = undefined;
  }

  /** A ceremony is queued or in progress. */
  get busy(): boolean {
    return this.queue.length > 0 || this.active.size > 0;
  }

  /** True if the page polled recently, so a queued ceremony will be seen without opening a new tab. */
  get pageConnected(): boolean {
    return Date.now() - this.lastSeen < CONNECTED_GRACE_MS;
  }

  /** Queues a ceremony for the browser page and waits for the human to complete it. */
  async call<T>(method: BridgeMethod, args: unknown[], prompt: Prompt): Promise<T> {
    await this.start();
    const timeoutMs = this.opts.jobTimeoutMs ?? 5 * 60_000;
    const result = new Promise<T>((resolve, reject) => {
      const job: Job = {
        id: crypto.randomUUID(),
        method,
        args,
        prompt,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer: setTimeout(() => {
          this.queue = this.queue.filter((j) => j !== job);
          this.active.delete(job.id);
          reject(new Error(`Timed out waiting for the passkey prompt at ${this.url}`));
        }, timeoutMs),
      };
      const waiter = this.waiters.shift();
      if (waiter) {
        this.active.set(job.id, job);
        waiter(job);
      } else {
        this.queue.push(job);
      }
    });
    if (!this.remote && !this.pageConnected && this.opts.openBrowser !== false) openInBrowser(this.url);
    return result;
  }

  private nextJob(): Promise<Job | null> {
    const job = this.queue.shift();
    if (job) {
      this.active.set(job.id, job);
      return Promise.resolve(job);
    }
    return new Promise((resolve) => {
      const waiter = (j: Job | null) => {
        clearTimeout(timer);
        resolve(j);
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        resolve(null);
      }, POLL_HOLD_MS);
      this.waiters.push(waiter);
    });
  }

  /** Serves the passkey page and its API. Returns false for paths it doesn't own. */
  async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? "/", "http://localhost");
    // WebAuthn rpId "localhost" only works when the page origin is localhost, not 127.0.0.1.
    if (!this.remote && req.headers.host && !req.headers.host.startsWith("localhost:")) {
      res.writeHead(302, { Location: `http://localhost:${this.port}${url.pathname}${url.search}` }).end();
      return true;
    }

    if (url.pathname.startsWith("/sdk/")) {
      serveSdkFile(url.pathname.slice("/sdk/".length), res);
      return true;
    }
    // Brand stylesheet, fonts and mark: before the token check, since subresource requests carry none.
    if (url.pathname.startsWith("/assets/")) {
      serveAsset(url.pathname.slice("/assets/".length), res);
      return true;
    }
    if (url.pathname !== "/" && !url.pathname.startsWith("/api/")) return false;

    const authed = url.searchParams.get("t") === this.token || req.headers["x-bitdrum-token"] === this.token;
    if (!authed) {
      sendNotice(res, 403, "This link has expired", "Use the latest link from Bitdrum.");
      return true;
    }

    if (url.pathname === "/" && req.method === "GET") {
      const html = fs
        .readFileSync(PAGE_FILE, "utf8")
        .replace("__CONFIG__", JSON.stringify({ token: this.token, rpId: this.rpId, rpName: this.opts.rpName, userName: this.opts.userName }));
      res
        .writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; frame-ancestors 'none'",
          "Referrer-Policy": "no-referrer",
        })
        .end(html);
      return true;
    }

    if (url.pathname === "/api/next" && req.method === "GET") {
      this.lastSeen = Date.now();
      const job = await this.nextJob();
      this.lastSeen = Date.now();
      sendJson(res, job ? { id: job.id, method: job.method, args: job.args, prompt: job.prompt } : { id: null });
      return true;
    }

    if (url.pathname === "/api/result" && req.method === "POST") {
      const body = JSON.parse(await readBody(req)) as { id: string; ok: boolean; value?: unknown; error?: { name: string; message: string } };
      const job = this.active.get(body.id);
      if (!job) {
        sendJson(res, { ok: false, error: "unknown or expired job" }, 404);
        return true;
      }
      this.active.delete(body.id);
      clearTimeout(job.timer);
      if (body.ok) job.resolve(body.value);
      else {
        const err = new Error(body.error?.message ?? "passkey ceremony failed");
        err.name = body.error?.name ?? "Error";
        job.reject(err);
      }
      sendJson(res, { ok: true });
      return true;
    }

    return false;
  }

}

/** Serves the Breez SDK's browser build, which the passkey page imports. */
export function serveSdkFile(rel: string, res: http.ServerResponse): void {
  const file = path.normalize(path.join(SDK_WEB_DIR, rel));
  if (!file.startsWith(SDK_WEB_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404).end();
    return;
  }
  const type = file.endsWith(".wasm") ? "application/wasm" : file.endsWith(".js") ? "text/javascript" : "application/octet-stream";
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "max-age=3600" });
  fs.createReadStream(file).pipe(res);
}

/** The session token a request carries, from `?t=` or the `x-bitdrum-token` header. */
export function requestToken(req: http.IncomingMessage): string | undefined {
  const url = new URL(req.url ?? "/", "http://localhost");
  const header = req.headers["x-bitdrum-token"];
  return url.searchParams.get("t") ?? (typeof header === "string" ? header : undefined);
}

function sendJson(res: http.ServerResponse, value: unknown, status = 200): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(value));
}

export async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 1_000_000) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function openInBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  execFile(cmd, args as string[], () => {});
}
