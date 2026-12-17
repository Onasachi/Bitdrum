import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { UserError } from "../errors.js";
import { sendNotice, serveAsset } from "../web/static.js";
import { RecoveryPage, type RecoverySource } from "./recovery.js";
import { serveSignerBundle } from "../signer/serve.js";

/**
 * Runs WebAuthn ceremonies for a Node process.
 *
 * Passkeys only exist in browsers and native apps, so the bridge serves a
 * page on http://localhost (a secure context, rpId "localhost") that loads
 * Breez's own browser `PasskeyProvider` and executes whatever ceremony Node
 * queues. Results come back over the same loopback connection.
 *
 * Every API call needs the per-session token from the page URL. The agent
 * relays that URL to the human, so treat the token as known to the agent: it
 * lets a client see prompts and claim or decline a ceremony, never fake one
 * that matters. Approvals are checked against the enrolled approval key,
 * unlocks against the wallet's commitment (see PasskeyKeys), and a job can
 * only be answered by the page that holds it. A newly opened page takes over
 * a prompt nobody has answered, so the link the human was given always shows it.
 */

/** One labelled field of a prompt. The page keeps label and value apart, so a value can't pass for a label. */
export interface PromptRow {
  label: string;
  value: string;
}

export interface Prompt {
  title: string;
  /** Lines shown under the title, written by Bitdrum (never agent text). */
  detail?: string[];
  /** Labelled fields, e.g. a payment's amount, address and fee. Values may be agent-written. */
  rows?: PromptRow[];
  /** Button label. */
  action: string;
  tone?: "default" | "pay";
  /** Text shown in a copy box (e.g. a connector URL). */
  copy?: string;
  /** A wallet is ready for this browser: it remembers that, so its next "connect" leads with signing in. */
  walletReady?: boolean;
  /**
   * What this prompt approves, e.g. a Naira payout to one bank account. A new
   * prompt with the same key ends an older one still waiting, so a fresh quote
   * never sits behind a stale one. Not part of what the passkey signs.
   */
  replaces?: string;
  /** A clearer name for the passkey that just signed in, where the browser can update it. */
  passkeyName?: string;
  /**
   * Offer the recovery phrase before this job's own screen. The page answers
   * the job first, so nothing on the server waits while the human writes.
   */
  backup?: {
    detail: string[];
    action: string;
    /** The wallet just made: the recovery page asks for this passkey and no other. */
    credentialId?: string;
    /** A redirect carries a one-time code. Server time (ms) after which the page stops following it. */
    validUntil?: number;
  };
}

/**
 * `show` displays a prompt with no ceremony and resolves once the page has rendered it.
 * `redirect` sends the browser to `args[0]` (e.g. back to Claude after OAuth sign-in).
 * `approve` runs an assertion over a challenge from Node and returns it signed, with the PRF output.
 * `passphrase` asks the human to type their wallet passphrase (mnemonic mode) and returns it.
 * `senderDetails` shows the form for a Naira payout's sender. What the human types is never part of a job.
 * `identityCheck` leads to Busha's or Self's ID check. Its link is never part of a job: only a checked answer gets it.
 * `sign` (self-custodial wallets) asks the page that approved a payment to sign one step of it with keys only that page holds.
 */
export type BridgeMethod = "deriveSeeds" | "createPasskey" | "createNative" | "approve" | "passphrase" | "isSupported" | "show" | "redirect" | "senderDetails" | "identityCheck" | "sign";

/** A link only the page that gave a checked answer receives, because anyone with the page link can read a job. */
export interface PageReply {
  open: string;
  /** Plain text for the human, such as why a provider said no. */
  notes: string[];
  /** Whose check the link opens: Busha's (the default) or Self's. */
  via?: "Busha" | "Self";
}

/**
 * Checks an answer while the page waits for the verdict. A returned message
 * goes to that page alone, and the human can correct their answer. Undefined
 * ends the job, and so does a `PageReply`, which goes to that page alone.
 * Throwing also ends it, with that error.
 */
export type AnswerCheck = (value: unknown) => Promise<string | undefined | PageReply>;

interface Job {
  id: string;
  /** Secret handed to the page that claims the job: only that page can answer it. */
  claim?: string;
  /** The page holding it. */
  holder?: string;
  /** Jobs in one group go to whichever page claimed the group's first job. */
  group?: string;
  method: BridgeMethod;
  args: unknown[];
  prompt: Prompt;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  timeoutMs: number;
  expire: () => void;
  review?: AnswerCheck;
  reviewing?: boolean;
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
  /** What the human approves with on this page: their passkey (default) or their wallet passphrase. */
  factor?: "passkey" | "passphrase";
  /** Local mode: serve the recovery phrase page. A hosted server serves it itself. */
  recovery?: Omit<RecoverySource, "origin">;
  log?: (msg: string) => void;
  jobTimeoutMs?: number;
}

const SDK_WEB_DIR = path.join(path.dirname(createRequire(import.meta.url).resolve("@breeztech/breez-sdk-spark")), "..", "web");
const PAGE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "page.html");
const POLL_HOLD_MS = 20_000;
const CONNECTED_GRACE_MS = POLL_HOLD_MS + 5_000;
/** Open long polls at once: enough for a few tabs, too few to crowd the human's page out (audit M8). */
const MAX_WAITERS = 8;
/** Opening the browser for every queued ceremony would let a busy agent spam tabs (audit L9). */
const OPEN_BROWSER_EVERY_MS = 15_000;
/** Page loads remembered, so a tab still polling isn't mistaken for a new one. */
const MAX_SEEN_PAGES = 256;
/** Prompts a newly opened page may take over. Never a passkey being created: that would leave an orphan on the device. */
const MOVABLE: ReadonlySet<BridgeMethod> = new Set<BridgeMethod>(["deriveSeeds", "approve", "passphrase", "senderDetails", "identityCheck"]);

export class PasskeyBridge {
  private server?: http.Server;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private stopped = false;
  private port = 0;
  // Hex, not base64url: chat apps drop a trailing "_" or "-" from a link, which left people with "This link has expired".
  private readonly token = crypto.randomBytes(24).toString("hex");
  private queue: Job[] = [];
  private active = new Map<string, Job>();
  private waiters: Array<{ page: string; alive: () => boolean; give: (job: Job | null) => void }> = [];
  /** Group -> the page that claimed its first job. */
  private pins = new Map<string, string>();
  /** A sign-in in progress that only the browser that started it may use. */
  private boundTo?: { group: string; browser: string };
  private seenPages = new Set<string>();
  /** Groups with an answer: the rest of that ceremony has to come from the same page. */
  private answeredGroups = new Set<string>();
  /** Called when someone opens this page. */
  onPageOpen?: () => void;
  private lastSeen = 0;
  private lastOpened = 0;
  private readonly recovery?: RecoveryPage;

  constructor(private readonly opts: BridgeOptions) {
    if (opts.recovery) this.recovery = new RecoveryPage({ ...opts.recovery, origin: () => this.origin });
  }

  /** Session token: identifies this bridge's page and API calls. */
  get sessionToken(): string {
    return this.token;
  }

  get url(): string {
    return `${this.opts.origin ?? `http://localhost:${this.port}`}/?t=${this.token}`;
  }

  /** The page's origin, as the browser reports it in WebAuthn client data. */
  get origin(): string {
    return this.opts.origin ?? `http://localhost:${this.port}`;
  }

  /** WebAuthn relying party id: the page's hostname. */
  get rpId(): string {
    return this.opts.origin ? new URL(this.opts.origin).hostname : "localhost";
  }

  private get remote(): boolean {
    return this.opts.origin !== undefined;
  }

  async start(): Promise<void> {
    if (this.stopped) throw new Error("passkey bridge stopped");
    if (this.server || this.remote) return;
    if (this.starting) return this.starting;
    const server = http.createServer((req, res) => {
      this.handle(req, res)
        .then((handled) => {
          if (!handled) res.writeHead(404).end();
        })
        .catch((err) => {
          this.opts.log?.(`passkey page request failed: ${err instanceof Error ? err.message : String(err)}`);
          if (!res.headersSent) res.writeHead(500).end("Something went wrong.");
        });
    });
    const starting = new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      // Loopback only. Browsers resolve "localhost" to 127.0.0.1 (or fall back to it).
      server.listen(0, "127.0.0.1", () => resolve());
    }).then(() => {
      this.server = server;
      this.port = (server.address() as { port: number }).port;
      if (!this.stopped) this.opts.log?.(`passkey page: ${this.url}`);
    });
    this.starting = starting;
    try {
      await starting;
    } finally {
      if (this.starting === starting) this.starting = undefined;
    }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    // Closing is terminal. A call may still be awaiting start(), or waiting
    // behind another ceremony, and must never admit new work after this point.
    this.stopped = true;
    for (const job of [...this.queue, ...this.active.values()]) {
      clearTimeout(job.timer);
      job.reject(new Error("passkey bridge stopped"));
    }
    this.queue = [];
    this.active.clear();
    for (const w of this.waiters) w.give(null);
    this.waiters = [];
    this.pins.clear();
    return (this.stopping = (async () => {
      // A concurrently opening listener also belongs to this bridge.
      await this.starting?.catch(() => {});
      // An open tab keeps a long poll alive: close connections too, or shutdown waits on the browser.
      await new Promise<void>((resolve) => {
        if (!this.server) return resolve();
        this.server.close(() => resolve());
        this.server.closeAllConnections();
      });
      this.server = undefined;
    })());
  }

  /** A ceremony is queued or in progress. */
  get busy(): boolean {
    return this.queue.length > 0 || this.active.size > 0;
  }

  /** True if the page polled recently, so a queued ceremony will be seen without opening a new tab. */
  get pageConnected(): boolean {
    return Date.now() - this.lastSeen < CONNECTED_GRACE_MS;
  }

  /**
   * Queues a ceremony for the browser page and waits for the human to
   * complete it. Pass `group` to keep several ceremonies on one page: once a
   * page claims the first, the others go only to that page.
   */
  async call<T>(method: BridgeMethod, args: unknown[], prompt: Prompt, opts: { group?: string; timeoutMs?: number; review?: AnswerCheck } = {}): Promise<T> {
    await this.start();
    if (this.stopped) throw new Error("passkey bridge stopped");
    if (prompt.replaces) this.replace(prompt.replaces);
    const timeoutMs = this.opts.jobTimeoutMs ?? opts.timeoutMs ?? 5 * 60_000;
    const result = new Promise<T>((resolve, reject) => {
      const expire = () => {
        this.queue = this.queue.filter((j) => j !== job);
        this.active.delete(job.id);
        reject(new Error("Timed out waiting for the passkey prompt."));
      };
      const job: Job = {
        id: crypto.randomUUID(),
        group: opts.group,
        method,
        args,
        prompt,
        resolve: resolve as (v: unknown) => void,
        reject,
        timeoutMs,
        expire,
        review: opts.review,
        timer: setTimeout(expire, timeoutMs),
      };
      const waiter = this.waiters.find((w) => w.alive() && this.mayTake(job, w.page));
      if (waiter) {
        waiter.give(this.claim(job, waiter.page));
      } else {
        this.queue.push(job);
      }
    });
    if (!this.remote && !this.pageConnected && this.opts.openBrowser !== false && Date.now() - this.lastOpened > OPEN_BROWSER_EVERY_MS) {
      this.lastOpened = Date.now();
      openInBrowser(this.url);
    }
    return result;
  }

  /**
   * Ends every ceremony still waiting for the human whose prompt has
   * `replaces === key`: queued, or on a page but not yet answered. Its caller
   * gets a PasskeyReplacedError, and its page learns through /api/alive.
   * Ending a prompt can only stop an approval, never make one.
   */
  replace(key: string): number {
    let ended = 0;
    const end = (job: Job) => {
      clearTimeout(job.timer);
      const err = new Error("A newer request replaced this prompt.");
      err.name = "PasskeyReplacedError";
      job.reject(err);
      ended++;
    };
    this.queue = this.queue.filter((job) => {
      if (job.prompt.replaces !== key) return true;
      end(job);
      return false;
    });
    for (const [id, job] of [...this.active]) {
      if (job.prompt.replaces !== key || job.reviewing) continue;
      this.active.delete(id);
      end(job);
    }
    return ended;
  }

  /**
   * Until `release(group)`, only the browser holding this id (see `markBrowser`)
   * can open this page or use its API. Without it, someone could pass the
   * consent screen themselves and send a victim just the sign-in link. Call it
   * before the page's link is given to anyone.
   */
  bind(group: string, browser: string): void {
    this.boundTo = { group, browser };
  }

  /** Ends a group started with `call(..., { group })`. */
  release(group: string): void {
    this.pins.delete(group);
    this.answeredGroups.delete(group);
    if (this.boundTo?.group === group) this.boundTo = undefined;
  }

  private mayTake(job: Job, page: string): boolean {
    const pin = job.group === undefined ? undefined : this.pins.get(job.group);
    return pin === undefined || pin === page;
  }

  private claim(job: Job, page: string): Job {
    job.claim = crypto.randomBytes(18).toString("base64url");
    job.holder = page;
    if (job.group !== undefined && !this.pins.has(job.group)) this.pins.set(job.group, page);
    this.active.set(job.id, job);
    return job;
  }

  /**
   * Someone just opened this page. A prompt still waiting for a human moves
   * here, because the tab holding it may be hidden, on another device or long
   * gone, which would leave this one saying "Ready". Anyone with the link can
   * do this, but all it can do is block a prompt: answering takes the passkey.
   */
  private pageOpened(page: string): void {
    if (this.seenPages.size >= MAX_SEEN_PAGES) this.seenPages.clear();
    this.seenPages.add(page);
    for (const job of [...this.active.values()]) {
      if (job.holder === page || job.reviewing || !MOVABLE.has(job.method)) continue;
      if (job.group !== undefined && this.answeredGroups.has(job.group)) continue;
      this.active.delete(job.id);
      job.claim = undefined;
      job.holder = undefined;
      if (job.group !== undefined) this.pins.delete(job.group);
      this.queue.unshift(job);
    }
    this.onPageOpen?.();
  }

  /**
   * Long-polls for the next job `page` may take. A poll whose connection
   * closes (tab closed, page reloaded) stops waiting, so it can't swallow a job.
   */
  private nextJob(page: string, res: http.ServerResponse): Promise<Job | null> {
    const i = this.queue.findIndex((j) => this.mayTake(j, page));
    if (i >= 0) return Promise.resolve(this.claim(this.queue.splice(i, 1)[0]!, page));
    return new Promise((resolve) => {
      const done = (j: Job | null) => {
        clearTimeout(timer);
        res.off("close", gone);
        this.waiters = this.waiters.filter((w) => w !== waiter);
        resolve(j);
      };
      const gone = () => done(null);
      const waiter = { page, alive: () => !res.destroyed && !res.writableEnded && !(res.socket?.destroyed ?? true), give: done };
      const timer = setTimeout(gone, POLL_HOLD_MS);
      res.once("close", gone);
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
    // The page's own signer (self-custodial wallets): public code, before the token check like the SDK.
    if (url.pathname === "/signer.js") {
      await serveSignerBundle(res);
      return true;
    }
    // Brand stylesheet, fonts and mark: before the token check, since subresource requests carry none.
    if (url.pathname.startsWith("/assets/")) {
      serveAsset(url.pathname.slice("/assets/".length), res);
      return true;
    }
    // Takes no session token on purpose: the agent knows that token, and this page must not depend on it.
    if (this.recovery && (await this.recovery.handle(req, res))) return true;
    if (url.pathname !== "/" && !url.pathname.startsWith("/api/")) return false;

    const authed = url.searchParams.get("t") === this.token || req.headers["x-bitdrum-token"] === this.token;
    if (!authed || this.stopped) {
      sendNotice(res, 403, "This link has expired", "Use the latest link from Bitdrum.");
      return true;
    }
    if (this.boundTo && !safeEqual(readCookie(req, browserCookie(this.origin)) ?? "", this.boundTo.browser)) {
      if (url.pathname === "/") {
        sendNotice(
          res,
          403,
          "This link only works where it started",
          "It was opened in a different browser from the one that began this sign-in. If someone sent it to you, don't use it. To connect Bitdrum, start from your own app or the home page, with cookies allowed for this site.",
        );
      } else {
        sendJson(res, { ok: false, error: "This sign-in belongs to another browser." }, 403);
      }
      return true;
    }

    if (url.pathname === "/" && req.method === "GET") {
      const html = fs
        .readFileSync(PAGE_FILE, "utf8")
        // JSON inside a <script>: escape "<" so no value can close the tag (audit L4).
        .replace("__CONFIG__", () =>
          JSON.stringify({ token: this.token, rpId: this.rpId, rpName: this.opts.rpName, userName: this.opts.userName, factor: this.opts.factor ?? "passkey" }).replace(
            /</g,
            "\\u003c",
          ),
        );
      res
        .writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
          "Referrer-Policy": "no-referrer",
          "X-Frame-Options": "DENY",
          "X-Content-Type-Options": "nosniff",
        })
        .end(html);
      return true;
    }

    if (url.pathname === "/api/next" && req.method === "GET") {
      if (this.waiters.length >= MAX_WAITERS) {
        sendJson(res, { ok: false, error: "too many open polls" }, 429);
        return true;
      }
      this.lastSeen = Date.now();
      // Random per page load; ties grouped ceremonies to one page.
      const header = req.headers["x-bitdrum-page"];
      const page = typeof header === "string" ? header.slice(0, 64) : "";
      if (page && !this.seenPages.has(page)) this.pageOpened(page);
      const job = await this.nextJob(page, res);
      this.lastSeen = Date.now();
      if (res.destroyed) return true;
      sendJson(res, job ? { id: job.id, claim: job.claim, method: job.method, args: job.args, prompt: job.prompt, now: Date.now() } : { id: null });
      return true;
    }

    // Lets a page showing a prompt notice that it ended (replaced or timed out) without claiming another job.
    if (url.pathname === "/api/alive" && req.method === "POST") {
      let body: { id?: unknown; claim?: unknown };
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        sendJson(res, { ok: false, error: "body must be JSON" }, 400);
        return true;
      }
      const job = typeof body?.id === "string" ? this.active.get(body.id) : undefined;
      sendJson(res, { ok: true, alive: !!job && typeof body.claim === "string" && safeEqual(body.claim, job.claim ?? "") });
      return true;
    }

    if (url.pathname === "/api/result" && req.method === "POST") {
      let body: { id?: unknown; claim?: unknown; ok?: unknown; value?: unknown; release?: unknown; error?: { name?: string; message?: string } };
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        sendJson(res, { ok: false, error: "body must be JSON" }, 400);
        return true;
      }
      const job = typeof body?.id === "string" ? this.active.get(body.id) : undefined;
      if (!job || typeof body.claim !== "string" || !safeEqual(body.claim, job.claim ?? "")) {
        sendJson(res, { ok: false, error: "unknown or expired job" }, 404);
        return true;
      }
      if (job.reviewing) {
        sendJson(res, { ok: false, error: "still checking the last answer" }, 409);
        return true;
      }
      if (body.release === true) {
        if (!job.review) {
          sendJson(res, { ok: false, error: "only a form can be handed back" }, 400);
          return true;
        }
        // The page is going away with its form unfinished. The next page gets it, rather than it hanging until it times out.
        this.active.delete(job.id);
        job.claim = undefined;
        job.holder = undefined;
        const waiter = this.waiters.find((w) => w.alive() && this.mayTake(job, w.page));
        if (waiter) waiter.give(this.claim(job, waiter.page));
        else this.queue.push(job);
        sendJson(res, { ok: true });
        return true;
      }
      let reply: PageReply | undefined;
      if (body.ok === true && job.review) {
        job.reviewing = true;
        clearTimeout(job.timer);
        let verdict: string | undefined | PageReply;
        try {
          verdict = await job.review(body.value);
        } catch (err) {
          this.active.delete(job.id);
          job.reject(err instanceof Error ? err : new Error(String(err)));
          sendJson(res, { ok: false, error: err instanceof UserError ? err.message : "That couldn't be checked. Nothing was saved." });
          return true;
        } finally {
          job.reviewing = false;
        }
        if (this.active.get(job.id) !== job) {
          sendJson(res, { ok: false, error: "unknown or expired job" }, 404);
          return true;
        }
        if (typeof verdict === "string") {
          job.timer = setTimeout(job.expire, job.timeoutMs);
          sendJson(res, { ok: false, retry: true, message: verdict });
          return true;
        }
        reply = verdict;
      }
      this.active.delete(job.id);
      clearTimeout(job.timer);
      if (body.ok === true && job.group !== undefined) this.answeredGroups.add(job.group);
      if (body.ok === true) job.resolve(body.value);
      else {
        const err = new Error(String(body.error?.message ?? "passkey ceremony failed"));
        err.name = String(body.error?.name ?? "Error");
        job.reject(err);
      }
      sendJson(res, { ok: true, ...reply });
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
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "max-age=3600", "X-Content-Type-Options": "nosniff" });
  fs.createReadStream(file).pipe(res);
}

/** `__Host-` means only this exact https origin can set it, so nothing else can plant a value. */
const browserCookie = (origin: string) => (origin.startsWith("https://") ? "__Host-bd_browser" : "bd_browser");

function readCookie(req: http.IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/**
 * Gives this browser a private random id (or keeps the one it has, so two tabs
 * don't cancel each other) and returns it, to `bind` a sign-in to.
 */
export function markBrowser(req: http.IncomingMessage, res: http.ServerResponse, origin: string): string {
  const name = browserCookie(origin);
  const held = readCookie(req, name);
  const id = held && /^[\w-]{43}$/.test(held) ? held : crypto.randomBytes(32).toString("base64url");
  res.setHeader("Set-Cookie", `${name}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600${origin.startsWith("https://") ? "; Secure" : ""}`);
  return id;
}

/** The session token a request carries, from `?t=` or the `x-bitdrum-token` header. */
export function requestToken(req: http.IncomingMessage): string | undefined {
  const url = new URL(req.url ?? "/", "http://localhost");
  const header = req.headers["x-bitdrum-token"];
  return url.searchParams.get("t") ?? (typeof header === "string" ? header : undefined);
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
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
