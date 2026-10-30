import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { UserError } from "./errors.js";

const MAX_ATTEMPTS = 3;

interface Pending {
  codeHash: Buffer;
  attempts: number;
  expiresAt: number;
}

/**
 * One-time confirmation codes, kept in memory only so they never touch disk.
 * In Claude Code the agent can read files on this machine, so a code in the
 * DB or a log file would defeat the point. A restart drops pending approvals;
 * the agent then quotes and pays again.
 */
export class ApprovalCodes {
  private pending = new Map<string, Pending>();

  constructor(private readonly ttlSecs: number) {}

  issue(ref: string): string {
    for (const [k, v] of this.pending) if (Date.now() > v.expiresAt) this.pending.delete(k);
    const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
    this.pending.set(ref, { codeHash: hash(ref, code), attempts: 0, expiresAt: Date.now() + this.ttlSecs * 1000 });
    return code;
  }

  /** A code is pending for `ref` and hasn't expired. */
  has(ref: string): boolean {
    const entry = this.pending.get(ref);
    return entry !== undefined && Date.now() <= entry.expiresAt;
  }

  /** Throws a UserError describing why the code was rejected. Consumes the code on success. */
  verify(ref: string, code: string): void {
    const entry = this.pending.get(ref);
    if (!entry) {
      throw new UserError("No confirmation is pending for this id (it may have expired or the server restarted). Quote and pay again.");
    }
    if (Date.now() > entry.expiresAt) {
      this.pending.delete(ref);
      throw new UserError("The confirmation code expired. Quote and pay again to get a new code.");
    }
    const given = hash(ref, code.trim());
    if (!crypto.timingSafeEqual(given, entry.codeHash)) {
      entry.attempts += 1;
      const left = MAX_ATTEMPTS - entry.attempts;
      if (left <= 0) {
        this.pending.delete(ref);
        throw new UserError("Wrong confirmation code. Too many attempts, so this request was cancelled.");
      }
      throw new UserError(`Wrong confirmation code. ${left} attempt${left === 1 ? "" : "s"} left. Ask the human to read the code again.`);
    }
    this.pending.delete(ref);
  }

  cancel(ref: string): void {
    this.pending.delete(ref);
  }
}

function hash(ref: string, code: string): Buffer {
  return crypto.createHash("sha256").update(`${ref}:${code}`).digest();
}

/** Somewhere the human (not the agent) will see a confirmation code. */
export interface CodeChannel {
  readonly name: string;
  /** Only used when no other channel delivered: somewhere an agent might also read. */
  readonly lastResort?: boolean;
  send(title: string, body: string): Promise<void>;
}

/** The server log. Client log files may be readable by an agent on the same machine, hence last resort. */
export class StderrChannel implements CodeChannel {
  readonly name = "server log (stderr)";
  readonly lastResort = true;
  async send(title: string, body: string): Promise<void> {
    process.stderr.write(`\n[bitdrum] ===== ${title} =====\n${body}\n[bitdrum] ${"=".repeat(title.length + 12)}\n\n`);
  }
}

export class MacNotificationChannel implements CodeChannel {
  readonly name = "macOS notification";
  async send(title: string, body: string): Promise<void> {
    const script = `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)} sound name "Glass"`;
    await new Promise<void>((resolve, reject) => execFile("osascript", ["-e", script], (err) => (err ? reject(err) : resolve())));
  }
}

export class NtfyChannel implements CodeChannel {
  readonly name = "ntfy push";
  constructor(private readonly topic: string) {}
  async send(title: string, body: string): Promise<void> {
    const res = await fetch(`https://ntfy.sh/${encodeURIComponent(this.topic)}`, {
      method: "POST",
      headers: { Title: title, Priority: "high", Tags: "zap" },
      body,
    });
    if (!res.ok) throw new Error(`ntfy returned ${res.status}`);
  }
}

/**
 * Sends to every channel, falling back to last-resort channels only if none
 * delivered. Returns the names of the channels that worked.
 */
export async function deliverCode(channels: CodeChannel[], title: string, body: string): Promise<string[]> {
  const send = async (list: CodeChannel[]) => {
    const results = await Promise.allSettled(list.map((c) => c.send(title, body)));
    return list.filter((_, i) => results[i]!.status === "fulfilled").map((c) => c.name);
  };
  const delivered = await send(channels.filter((c) => !c.lastResort));
  return delivered.length > 0 ? delivered : send(channels.filter((c) => c.lastResort));
}
