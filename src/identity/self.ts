/**
 * Self (self.xyz) identity checks: a small client for Self's hosted sessions.
 *
 * Two authenticated HTTP calls and a webhook signature check, written against
 * `@selfxyz/enterprise-sdk`'s own source (same base URL, paths and field
 * names), as Remesso's client is. The SDK isn't used: it loads Self's proof
 * verifier and its ZK dependencies at import, for a verifier Bitdrum never calls.
 */
import crypto from "node:crypto";

export const SELF_API_BASE = "https://edge.dashboard.self.xyz";

export type SessionStatus = "pending" | "valid" | "invalid" | "error" | "expired";

export interface SelfSession {
  id: string;
  verificationUrl: string;
  expiresAt: string;
}

export interface SelfSessionDetail {
  id: string;
  status: SessionStatus;
  completedAt: string | null;
  expiresAt: string;
  externalUuid: string;
}

/** Self's only event, and the only place the document's nullifier appears. */
export interface VerificationCompleted {
  type: "verification.completed";
  verification_id: string;
  external_uuid: string;
  environment: "test" | "live";
  status: Exclude<SessionStatus, "pending">;
  reason?: string;
  proof_attributes: Record<string, unknown>;
  proof?: unknown;
  nullifier?: string | null;
  verified_at: string;
}

export class SelfError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export interface SelfClientOptions {
  apiKey: string;
  flowId: string;
  base?: string;
  fetch?: typeof fetch;
}

/** The environment a key works in: Self decides it by the key alone. */
export const keyEnvironment = (apiKey: string): "test" | "live" => (apiKey.startsWith("sk_live_") ? "live" : "test");

export class SelfClient {
  private readonly base: string;
  private readonly fetch: typeof fetch;

  constructor(private readonly o: SelfClientOptions) {
    this.base = (o.base ?? SELF_API_BASE).replace(/\/+$/, "");
    this.fetch = o.fetch ?? fetch;
  }

  get environment(): "test" | "live" {
    return keyEnvironment(this.o.apiKey);
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetch(`${this.base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.o.apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const err = (json as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new SelfError(res.status, err?.message ?? `Self answered ${res.status}`, err?.code);
    }
    return json as T;
  }

  /**
   * A new verification session. `externalUuid` comes back in the webhook, so
   * Bitdrum passes its own session row's id and trusts nothing else there.
   */
  async createSession(externalUuid: string, expiresInSeconds = 3600): Promise<SelfSession> {
    const s = await this.request<Partial<SelfSession>>("POST", "/v1/sessions", { flowId: this.o.flowId, externalUuid, expiresInSeconds });
    if (typeof s?.id !== "string" || typeof s.verificationUrl !== "string" || typeof s.expiresAt !== "string") throw new SelfError(502, "Self's answer had no verification link");
    const url = selfLink(s.verificationUrl);
    if (!url) throw new SelfError(502, "Self's verification link isn't on Self's own site");
    return { id: s.id, verificationUrl: url, expiresAt: s.expiresAt };
  }

  async getSession(id: string): Promise<SelfSessionDetail> {
    return this.request<SelfSessionDetail>("GET", `/v1/sessions/${encodeURIComponent(id)}`);
  }
}

/** A verification link, only if it's https on self.xyz: the page opens nothing else. */
export function selfLink(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  return url.hostname === "self.xyz" || url.hostname.endsWith(".self.xyz") ? url.href : null;
}

const TOLERANCE_SECONDS = 5 * 60;

/**
 * Standard Webhooks (the scheme Svix speaks), which Self signs with:
 * base64(HMAC-SHA256(secret, `${id}.${timestamp}.${body}`)) as `v1,<sig>`,
 * within five minutes. Reads the `webhook-*` headers or Svix's `svix-*` names.
 * False, never a throw, for anything malformed.
 */
export function verifySelfWebhook(
  raw: Buffer | string,
  headers: Record<string, string | string[] | undefined>,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  const get = (name: string) => {
    const v = headers[name];
    return typeof v === "string" ? v : undefined;
  };
  const id = get("webhook-id") ?? get("svix-id");
  const ts = get("webhook-timestamp") ?? get("svix-timestamp");
  const sigs = get("webhook-signature") ?? get("svix-signature");
  if (!id || !ts || !sigs || !secret) return false;
  const sent = Number(ts);
  if (!Number.isInteger(sent) || Math.abs(nowSeconds - sent) > TOLERANCE_SECONDS) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  if (!key.length) return false;
  const body = typeof raw === "string" ? raw : raw.toString("utf8");
  const expected = crypto.createHmac("sha256", key).update(`${id}.${sent}.${body}`).digest();
  return sigs.split(" ").some((part) => {
    const [version, sig] = part.split(",", 2);
    if (version !== "v1" || !sig) return false;
    const given = Buffer.from(sig, "base64");
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}

/** Signs as Self does, for tests. */
export function signSelfWebhook(secret: string, id: string, timestampSeconds: number, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return `v1,${crypto.createHmac("sha256", key).update(`${id}.${timestampSeconds}.${body}`).digest("base64")}`;
}
