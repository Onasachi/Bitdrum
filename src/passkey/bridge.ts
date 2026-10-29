import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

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
}

export type BridgeMethod = "deriveSeeds" | "createPasskey" | "isSupported";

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

  get url(): string {
    return `http://localhost:${this.port}/?t=${this.token}`;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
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
    if (!this.pageConnected && this.opts.openBrowser !== false) openInBrowser(this.url);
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

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    // WebAuthn rpId "localhost" only works when the page origin is localhost, not 127.0.0.1.
    if (req.headers.host && !req.headers.host.startsWith("localhost:")) {
      res.writeHead(302, { Location: `http://localhost:${this.port}${url.pathname}${url.search}` }).end();
      return;
    }

    if (url.pathname.startsWith("/sdk/")) return this.serveSdkFile(url.pathname.slice("/sdk/".length), res);

    const authed = url.searchParams.get("t") === this.token || req.headers["x-lightpay-token"] === this.token;
    if (!authed) {
      res.writeHead(403, { "Content-Type": "text/plain" }).end("Missing or invalid session token. Use the link printed by LightPay.");
      return;
    }

    if (url.pathname === "/" && req.method === "GET") {
      const html = fs
        .readFileSync(PAGE_FILE, "utf8")
        .replace("__CONFIG__", JSON.stringify({ token: this.token, rpName: this.opts.rpName, userName: this.opts.userName }));
      res
        .writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; frame-ancestors 'none'",
          "Referrer-Policy": "no-referrer",
        })
        .end(html);
      return;
    }

    if (url.pathname === "/api/next" && req.method === "GET") {
      this.lastSeen = Date.now();
      const job = await this.nextJob();
      this.lastSeen = Date.now();
      sendJson(res, job ? { id: job.id, method: job.method, args: job.args, prompt: job.prompt } : { id: null });
      return;
    }

    if (url.pathname === "/api/result" && req.method === "POST") {
      const body = JSON.parse(await readBody(req)) as { id: string; ok: boolean; value?: unknown; error?: { name: string; message: string } };
      const job = this.active.get(body.id);
      if (!job) return sendJson(res, { ok: false, error: "unknown or expired job" }, 404);
      this.active.delete(body.id);
      clearTimeout(job.timer);
      if (body.ok) job.resolve(body.value);
      else {
        const err = new Error(body.error?.message ?? "passkey ceremony failed");
        err.name = body.error?.name ?? "Error";
        job.reject(err);
      }
      sendJson(res, { ok: true });
      return;
    }

    res.writeHead(404).end();
  }

  private serveSdkFile(rel: string, res: http.ServerResponse): void {
    const file = path.normalize(path.join(SDK_WEB_DIR, rel));
    if (!file.startsWith(SDK_WEB_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    const type = file.endsWith(".wasm") ? "application/wasm" : file.endsWith(".js") ? "text/javascript" : "application/octet-stream";
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "max-age=3600" });
    fs.createReadStream(file).pipe(res);
  }
}

function sendJson(res: http.ServerResponse, value: unknown, status = 200): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(value));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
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
