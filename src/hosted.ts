import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { AppConfig } from "./config.js";
import { Store, now } from "./db/index.js";
import { UserError, errorMessage } from "./errors.js";
import { PasskeyBridge, type Prompt } from "./passkey/bridge.js";
import { PasskeyKeys, approvalKeyHash, checkApproval, identifyPasskey, olderRecoveryParams, readPasskeyRecord, recoveryParams, recoveryRecord, sameApprovalKey, updatePasskeyRecord, type PasskeyIdentity } from "./passkey/index.js";
import type { RecoverySource } from "./passkey/recovery.js";
import type { BillDesk } from "./bills.js";
import type { CashbackProgram } from "./cashback.js";
import type { SelfChecks } from "./identity/checks.js";
import { createRuntime, log, type Runtime } from "./runtime.js";
import type { WalletSource } from "./totals.js";
import { passkeyDerivation } from "./wallet/index.js";

/** The wallet that existed before multi-user mode: reached with BITDRUM_SECRET, stored in the network data dir. */
export const OWNER_ID = "owner";
const SIGNUP_TIMEOUT_MS = 10 * 60_000;
/** An OAuth code lives ten minutes: the backup step stops offering a redirect a little before that. */
const REDIRECT_VALID_MS = 9 * 60_000;
/**
 * Accounts the recovery page reads for one passkey id. Anyone can file claims
 * on an id, so this bounds the work: the original account sorts first, and a
 * rebuilt one crowded out only falls back to the page's unconfirmed screen.
 */
const RECOVERY_ROWS = 8;

interface UserRow {
  id: string;
  token_hash: string;
  credential_id: string;
  created_at: number;
  last_seen_at: number | null;
}

const hashToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
/** Hex, so a connector link pasted from a chat never loses a trailing "_" or "-". */
const newToken = () => crypto.randomBytes(24).toString("hex");
const newUserId = () => `u_${crypto.randomBytes(9).toString("base64url")}`;

/**
 * Where a rebuilt account is filed: its passkey id together with its approval
 * key. A passkey id isn't secret, so alone it could be claimed first with a
 * made-up answer, locking the real owner out of reconnecting.
 */
const rebuiltKey = (credentialId: string, approvalHash: string) => `${credentialId}.${approvalHash.slice(0, 32)}`;

/**
 * Who exists, and which connector token belongs to whom. Tokens are stored
 * hashed; the plain token is shown to the user once.
 */
export class UserRegistry {
  private readonly db: Database.Database;

  constructor(file: string) {
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`CREATE TABLE IF NOT EXISTS users (
      id            TEXT PRIMARY KEY,
      token_hash    TEXT NOT NULL UNIQUE,
      credential_id TEXT NOT NULL UNIQUE,
      created_at    INTEGER NOT NULL,
      last_seen_at  INTEGER
    )`);
  }

  /** Adds a user and returns their connector token. */
  create(id: string, credentialId: string): string {
    const token = newToken();
    this.db
      .prepare("INSERT INTO users (id, token_hash, credential_id, created_at) VALUES (?, ?, ?, ?)")
      .run(id, hashToken(token), credentialId, now());
    return token;
  }

  findByToken(token: string): UserRow | undefined {
    return this.db.prepare("SELECT * FROM users WHERE token_hash = ?").get(hashToken(token)) as UserRow | undefined;
  }

  findByCredential(credentialId: string): UserRow | undefined {
    return this.db.prepare("SELECT * FROM users WHERE credential_id = ?").get(credentialId) as UserRow | undefined;
  }

  /** The first accounts filed under a passkey id: its own, then any rebuilt after a restore (see `rebuiltKey`). */
  credentialRows(credentialId: string, limit: number): UserRow[] {
    // "." and "/" are adjacent in ASCII, and a base64url id contains neither.
    return this.db
      .prepare("SELECT * FROM users WHERE credential_id = ? OR (credential_id >= ? AND credential_id < ?) ORDER BY credential_id LIMIT ?")
      .all(credentialId, `${credentialId}.`, `${credentialId}/`, limit) as UserRow[];
  }

  /** Issues a new connector token; the old one stops working. */
  rotateToken(id: string): string {
    const token = newToken();
    this.db.prepare("UPDATE users SET token_hash = ? WHERE id = ?").run(hashToken(token), id);
    return token;
  }

  exists(id: string): boolean {
    return this.db.prepare("SELECT 1 FROM users WHERE id = ?").get(id) !== undefined;
  }

  touch(id: string): void {
    this.db.prepare("UPDATE users SET last_seen_at = ? WHERE id = ?").run(now(), id);
  }

  count(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
  }

  /** When each account started and last connected. No tokens or passkey ids. */
  accountDates(): Array<{ id: string; created_at: number; last_seen_at: number | null }> {
    return this.db.prepare("SELECT id, created_at, last_seen_at FROM users").all() as Array<{ id: string; created_at: number; last_seen_at: number | null }>;
  }

  close(): void {
    this.db.close();
  }
}

/** What the passkey page does once sign-up or sign-in succeeds. `to` names where a redirect goes. */
export type Finish = { show: Prompt } | { redirect: string; to: string };

export interface HubOptions {
  origin: string;
  /** Wallets kept open at once; the least recently used idle one is closed first. */
  maxActive: number;
  /** Close a wallet after this long without use. */
  idleMs: number;
  /** Cashback on users' deposits. The operator's own wallet doesn't earn it. */
  cashback?: CashbackProgram;
  /** Bills that Cracked Studios pays for USDT, for every wallet it allows. */
  bills?: BillDesk;
  /** Self's ID check, which every Paycrest payout needs. */
  selfChecks?: SelfChecks;
}

interface Active {
  rt: Runtime;
  lastUsed: number;
  onEvict: Set<() => void>;
}

/**
 * Hosted mode: one Bitdrum runtime (wallet, passkey page, database) per user,
 * opened on demand and closed when idle so memory stays bounded.
 */
export class Hub {
  readonly registry: UserRegistry;
  private active = new Map<string, Active>();
  private opening = new Map<string, Promise<Runtime>>();
  private closing = new Set<Promise<void>>();
  /** Session token -> bridge, for routing passkey page requests. */
  private bridges = new Map<string, PasskeyBridge>();
  private pendingSignups = 0;
  /** Includes runtimes still opening or closing; reserved before any await. */
  private slots = 0;
  private stopping = false;
  private shutdownWork?: Promise<void>;
  private timer: NodeJS.Timeout;

  constructor(
    private readonly config: AppConfig,
    private readonly opts: HubOptions,
  ) {
    fs.mkdirSync(this.usersDir, { recursive: true, mode: 0o700 });
    this.registry = new UserRegistry(path.join(config.dataDir, "users.db"));
    this.timer = setInterval(() => void this.evictIdle(), 60_000);
    this.timer.unref();
  }

  private get usersDir(): string {
    return path.join(this.config.dataDir, "users");
  }

  private userDir(id: string): string {
    return id === OWNER_ID ? this.config.dataDir : path.join(this.usersDir, id);
  }

  get stats() {
    return { users: this.registry.count(), active_wallets: this.active.size, pending_signups: this.pendingSignups };
  }

  /**
   * The user's runtime, opening it if needed. `onEvict` runs if it's closed
   * later. Only sign-up opens one that may create a wallet.
   */
  async runtime(id: string, onEvict?: () => void, opts: { signup?: { client?: string; group?: string } } = {}): Promise<Runtime> {
    if (this.stopping) throw new Error("Bitdrum is shutting down.");
    const entry = this.active.get(id);
    if (entry) {
      entry.lastUsed = Date.now();
      if (onEvict) entry.onEvict.add(onEvict);
      return entry.rt;
    }
    let opening = this.opening.get(id);
    if (!opening) {
      opening = this.open(id, opts.signup).finally(() => this.opening.delete(id));
      this.opening.set(id, opening);
    }
    const rt = await opening;
    if (onEvict) this.active.get(id)?.onEvict.add(onEvict);
    return rt;
  }

  private async open(id: string, signup?: { client?: string; group?: string }): Promise<Runtime> {
    if (this.slots >= this.opts.maxActive) await this.evictOne();
    if (this.slots >= this.opts.maxActive) throw new Error("Bitdrum is at capacity right now. Try again in a few minutes.");
    this.slots++;
    try {
      const cashback = id === OWNER_ID ? undefined : this.opts.cashback;
      const { bills, selfChecks } = this.opts;
      const rt = await createRuntime({ ...this.config, dataDir: this.userDir(id), hostedUser: id }, { origin: this.opts.origin, signup, ...(cashback ? { cashback } : {}), ...(bills ? { bills } : {}), ...(selfChecks ? { selfChecks } : {}) });
      if (rt.passkeys) this.bridges.set(rt.passkeys.bridge.sessionToken, rt.passkeys.bridge);
      this.active.set(id, { rt, lastUsed: Date.now(), onEvict: new Set() });
      return rt;
    } catch (err) {
      this.slots--;
      throw err;
    }
  }

  /**
   * Runs `work` on a user's records without opening their wallet, so a
   * provider's event needs no passkey and can't evict someone else's wallet.
   */
  withStore<T>(id: string, work: (store: Store) => T): T | undefined {
    const open = this.active.get(id);
    if (open) return work(open.rt.store);
    if (id !== OWNER_ID && !this.registry.exists(id)) return undefined;
    const file = path.join(this.userDir(id), "lightpay.db");
    if (!fs.existsSync(file)) return undefined;
    const store = new Store(file);
    try {
      return work(store);
    } finally {
      store.close();
    }
  }

  /** Where every wallet keeps its records, for the totals page. Opens no wallet and needs no passkey. */
  walletRecords(): WalletSource[] {
    const file = (id: string) => path.join(this.userDir(id), "lightpay.db");
    const users = this.registry.accountDates().map((u) => ({ file: file(u.id), createdAt: u.created_at, lastSeenAt: u.last_seen_at }));
    return fs.existsSync(file(OWNER_ID)) ? [{ file: file(OWNER_ID), createdAt: null, lastSeenAt: null }, ...users] : users;
  }

  /** Every wallet's user id and records file, for the Paycrest and bills checks. Opens no wallet. */
  walletFiles(): Array<{ id: string; file: string }> {
    const file = (id: string) => path.join(this.userDir(id), "lightpay.db");
    const ids = this.registry.accountDates().map((u) => u.id);
    return [...(fs.existsSync(file(OWNER_ID)) ? [OWNER_ID] : []), ...ids].map((id) => ({ id, file: file(id) }));
  }

  bridgeFor(token: string): PasskeyBridge | undefined {
    return this.bridges.get(token);
  }

  /** A connector that closed normally no longer needs an eviction callback. */
  removeEvictionListener(id: string, listener: () => void): void {
    this.active.get(id)?.onEvict.delete(listener);
  }

  private async close(id: string): Promise<void> {
    const entry = this.active.get(id);
    if (!entry) return;
    this.active.delete(id);
    if (entry.rt.passkeys) this.bridges.delete(entry.rt.passkeys.bridge.sessionToken);
    for (const fn of entry.onEvict) {
      try { fn(); } catch (err) { log(`closing connector for ${id}: ${errorMessage(err)}`); }
    }
    const closing = entry.rt.close().catch((err) => log(`closing wallet ${id}: ${errorMessage(err)}`));
    this.closing.add(closing);
    try {
      await closing;
    } finally {
      this.closing.delete(closing);
      this.slots--;
    }
  }

  /** Approval, send, reconciliation and tool bookkeeping must finish before eviction. */
  private busy(entry: Active): boolean {
    return entry.rt.activity.busy || entry.rt.session.status().unlocking || !!entry.rt.passkeys?.bridge.busy || !!entry.rt.passphrases?.bridge.busy;
  }

  private async evictOne(): Promise<void> {
    const candidates = [...this.active.entries()].filter(([, e]) => !this.busy(e)).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    const oldest = candidates[0];
    if (!oldest) throw new Error("Bitdrum is at capacity right now. Try again in a few minutes.");
    await this.close(oldest[0]);
  }

  private async evictIdle(): Promise<void> {
    const cutoff = Date.now() - this.opts.idleMs;
    for (const [id, entry] of this.active) {
      if (entry.lastUsed < cutoff && !this.busy(entry)) await this.close(id);
    }
  }

  /**
   * Starts a sign-up: a fresh wallet directory whose passkey page creates the
   * passkey and wallet, then shows the new user their connector URL (or
   * returns them to `client`, the app being connected, named in the prompt).
   * With `browser`, only that browser can finish it. Returns the page URL to
   * send the browser to.
   */
  async signup(finish: (userId: string, connectorToken: string) => Finish | Promise<Finish>, client?: string, browser?: string): Promise<string> {
    if (this.pendingSignups >= 20) throw new Error("Too many sign-ups in progress. Try again in a minute.");
    this.pendingSignups += 1;
    const group = crypto.randomUUID();
    const id = newUserId();
    let rt: Runtime;
    try {
      rt = await this.runtime(id, undefined, { signup: { client, group } });
    } catch (err) {
      this.pendingSignups -= 1;
      throw err;
    }
    const bridge = rt.passkeys!.bridge;
    if (browser) bridge.bind(group, browser);

    void (async () => {
      let token: string;
      try {
        // First wallet use on an empty directory registers the passkey and opens the wallet.
        await rt.session.get(SIGNUP_TIMEOUT_MS);
        token = this.registry.create(id, rt.passkeys!.credentialId);
        log(`new user ${id}`);
      } catch (err) {
        log(`sign-up ${id} not completed: ${errorMessage(err)}`);
        await this.close(id);
        fs.rmSync(this.userDir(id), { recursive: true, force: true });
        return;
      } finally {
        this.pendingSignups -= 1;
      }
      // The account exists now. If they close the tab before this, signing in again picks it up.
      try {
        await present(bridge, await finish(id, token), group, { backup: backupStep(rt.passkeys!.credentialId, rt.passkeys!.synced, client) });
      } catch {
        // Signing in again recovers an account whose page closed early.
      } finally {
        bridge.release(group);
      }
    })();
    return bridge.url;
  }

  /**
   * Sign in with an existing passkey, to get a fresh connector URL (the old
   * one stops working) or to connect `client`, named in the prompt. With
   * `browser`, only that browser can finish it. Returns the page URL to send
   * the browser to.
   */
  async signin(finish: (userId: string) => Finish | Promise<Finish>, client?: string, browser?: string): Promise<string> {
    const bridge = new PasskeyBridge({ rpName: "Bitdrum", userName: "Bitdrum", origin: this.opts.origin });
    const group = crypto.randomUUID();
    if (browser) bridge.bind(group, browser);
    this.bridges.set(bridge.sessionToken, bridge);
    const done = () => setTimeout(() => this.bridges.delete(bridge.sessionToken), 5 * 60_000).unref();

    void (async () => {
      try {
        const who = await identifyPasskey(bridge, {
          title: "Sign in to Bitdrum",
          detail: [
            client
              ? `Use the passkey you created for Bitdrum. Then you go back to ${client}, which can then use your wallet.`
              : "Use the passkey you created for Bitdrum. You'll get a new connector URL; the old one stops working.",
          ],
          action: "Sign in with passkey",
        }, group);
        const known = await this.verifiedUser(who, bridge, group);
        if (known.refused) {
          await bridge.call("show", [], {
            title: "No Bitdrum wallet for that passkey",
            detail: ["Create a wallet first, or pick the passkey you used when you signed up."],
            action: "",
          }, { group });
          return;
        }
        let userId = known.id;
        let backup: Prompt["backup"];
        if (!userId) {
          // The server's own wallet has no account row, and two records must never drive one wallet.
          if (readPasskeyRecord(this.config.dataDir)?.credentialId === who.credentialId) {
            await bridge.call("show", [], { title: "That's the owner wallet", detail: ["This passkey opens this server's owner wallet. Use its connector URL."], action: "" }, { group });
            return;
          }
          userId = await this.rebuild(who, bridge, group);
          if (!userId) return;
          backup = backupStep(who.credentialId, ((who.answer.authenticatorData[32] ?? 0) & 0x10) !== 0, client, true);
        }
        const record = readPasskeyRecord(this.userDir(userId));
        await present(bridge, await finish(userId), group, { passkeyName: record && passkeyLabel(record), backup });
      } catch (err) {
        log(`sign-in not completed: ${errorMessage(err)}`);
      } finally {
        bridge.release(group);
        done();
      }
    })();
    return bridge.url;
  }

  /**
   * The account this passkey's answer proves, if any. `refused`: an account
   * has this approval key but its proof failed, so nothing may be rebuilt.
   */
  private async verifiedUser(who: PasskeyIdentity, bridge: PasskeyBridge, group: string): Promise<{ id?: string; refused?: boolean }> {
    // Looked up exactly, so no number of other claims on this passkey id can get in the way or add work.
    for (const key of [who.credentialId, rebuiltKey(who.credentialId, approvalKeyHash(who.answer))]) {
      const user = this.registry.findByCredential(key);
      if (!user) continue;
      const dir = this.userDir(user.id);
      let record = readPasskeyRecord(dir);
      // Another claim on this passkey id, or a record that's gone: not this answer's account.
      if (!record || !sameApprovalKey(record, who.answer)) continue;
      try {
        if (!record.publicKeys?.length) {
          // Prove the committed wallet seed on this same page before
          // enrolling a legacy ES256 key. The initial assertion alone
          // (which includes only a reusable PRF secret) is insufficient.
          const migration = new PasskeyKeys({ dataDir: dir, apiKey: this.config.breezApiKey, bridge });
          await migration.unlock(group);
          record = readPasskeyRecord(dir)!;
        }
        // The approval key, and once recorded the signature: a leaked approval key alone can't sign in (audit M10).
        const update = checkApproval(record, who.answer, who.expected);
        if (update) updatePasskeyRecord(dir, update);
        return { id: user.id };
      } catch (err) {
        log(`sign-in refused: ${errorMessage(err)}`);
        return { refused: true };
      }
    }
    return {};
  }

  /** Files a new account for a passkey the server has no record of, once the human agrees. Undefined if it didn't happen. */
  private async rebuild(who: PasskeyIdentity, bridge: PasskeyBridge, group: string): Promise<string | undefined> {
    const id = newUserId();
    const dir = this.userDir(id);
    const keys = new PasskeyKeys({ dataDir: dir, apiKey: this.config.breezApiKey, derivation: passkeyDerivation(this.config), bridge });
    try {
      await keys.adopt(who, group);
      this.registry.create(id, rebuiltKey(who.credentialId, approvalKeyHash(who.answer)));
      log(`reconnected a wallet as ${id}`);
      return id;
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      // A second tab may have finished the same reconnect first.
      const raced = await this.verifiedUser(who, bridge, group);
      if (raced.id) return raced.id;
      log(`reconnect not completed: ${errorMessage(err)}`);
      await bridge.call("show", [], {
        title: "Wallet not reconnected",
        detail: err instanceof UserError ? [err.message] : ["Nothing changed. Try again in a minute.", "If you saved your recovery phrase, it still restores this wallet in any standard wallet."],
        action: "",
      }, { group });
      return undefined;
    }
  }

  /** What the recovery page may look up, for every wallet on this server. No secret is in it. */
  recoverySource(): RecoverySource {
    const derivation = passkeyDerivation(this.config);
    return {
      rpId: new URL(this.opts.origin).hostname,
      origin: () => this.opts.origin,
      fallback: recoveryParams(derivation),
      older: olderRecoveryParams(derivation),
      records: (credentialId) =>
        [this.config.dataDir, ...this.registry.credentialRows(credentialId, RECOVERY_ROWS).map((row) => this.userDir(row.id))].flatMap((dir) => recoveryRecord(dir, credentialId) ?? []),
    };
  }

  shutdown(): Promise<void> {
    if (this.shutdownWork) return this.shutdownWork;
    this.stopping = true;
    clearInterval(this.timer);
    return (this.shutdownWork = (async () => {
      await Promise.allSettled(this.opening.values());
      await Promise.all([...this.active.keys()].map((id) => this.close(id)));
      await Promise.allSettled(this.closing);
      await Promise.allSettled([...this.bridges.values()].map((bridge) => bridge.stop()));
      this.bridges.clear();
      this.registry.close();
    })());
  }
}

function present(bridge: PasskeyBridge, f: Finish, group: string, extra: { passkeyName?: string; backup?: Prompt["backup"] } = {}): Promise<unknown> {
  const ready = {
    walletReady: true,
    ...(extra.passkeyName ? { passkeyName: extra.passkeyName } : {}),
    ...(extra.backup ? { backup: { ...extra.backup, ...("redirect" in f ? { validUntil: Date.now() + REDIRECT_VALID_MS } : {}) } } : {}),
  };
  if ("redirect" in f) return bridge.call("redirect", [f.redirect], { title: "Connected", detail: [`Returning you to ${f.to}…`], action: "", ...ready }, { group });
  return bridge.call("show", [], { ...f.show, ...ready }, { group });
}

/** The step that sends the human to their recovery phrase. The words are never in it. */
function backupStep(credentialId: string, synced: boolean | undefined, client?: string, reconnected = false): NonNullable<Prompt["backup"]> {
  return {
    credentialId,
    detail: [
      "If you lose this passkey, your recovery phrase is the only way back into this wallet.",
      ...(synced === false ? ["This passkey isn't synced to a cloud account, so losing this device would lose the wallet."] : []),
      "The next page works the words out on your device and doesn't send them anywhere, including to your agent.",
      ...(reconnected ? ["If your balance is still empty after a minute, your wallet may be one of Bitdrum's earliest: that page can show its words too."] : []),
    ],
    action: client ? `Continue to ${client}` : "Continue",
  };
}

/** A name that tells this passkey from the human's other Bitdrum passkeys. */
function passkeyLabel(record: { label?: string; createdAt?: string }): string | undefined {
  const created = record.createdAt ? new Date(record.createdAt) : undefined;
  if (!created || Number.isNaN(created.getTime())) return undefined;
  return `${record.label ?? "Bitdrum"} wallet · ${created.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })} UTC`;
}

export function connectorPrompt(title: string, url: string, signedOut = false): Prompt {
  return {
    title,
    copy: url,
    detail: [
      "This is your personal connector URL. Keep it private, like a password.",
      ...(signedOut ? ["Your old connector URL stopped working, and every app connected to your wallet was signed out. Connect again where you use Bitdrum."] : []),
      "On claude.ai (web or desktop): Settings → Connectors → Add custom connector → paste it.",
      "Then ask Claude in any chat, including the iPhone app: \"What's my Bitdrum balance?\"",
      "Payments follow your approved limits and trusted-payee settings. Other payments need your Face ID / passkey.",
    ],
    action: "",
  };
}
