import dns from "node:dns/promises";
import net from "node:net";
import { UserError } from "./errors.js";

/**
 * Outbound HTTP guard. Lightning addresses and LNURLs come from the agent,
 * and resolving them makes this server fetch URLs the agent chose (and then a
 * callback URL the far side chose). Without a guard that's a request forgery
 * path into loopback, the private network and cloud metadata.
 *
 * The Breez SDK makes its requests through the global `fetch`, so
 * `installEgressGuard` wraps it: every request, and every redirect hop, must
 * go to a host whose addresses are all public. DNS is resolved here and
 * again when connecting, so a rebinding name with a very short TTL could
 * still slip between the two; an egress proxy closes that last gap.
 */

const BLOCKED = new net.BlockList();
for (const [addr, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
] as const) {
  BLOCKED.addSubnet(addr, prefix, "ipv4");
}
for (const [addr, prefix] of [
  ["::", 128],
  ["::1", 128],
  // No ::ffff:0:0/96 rule: BlockList also matches plain IPv4 against it, which
  // would block everything. isPublicAddress unwraps mapped addresses itself.
  ["64:ff9b::", 96], // NAT64
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23], // IETF assignments, Teredo
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10],
  ["ff00::", 8], // multicast
] as const) {
  BLOCKED.addSubnet(addr, prefix, "ipv6");
}

/** True for an address on the public internet. */
export function isPublicAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 0) return false;
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) return isPublicAddress(mapped[1]!);
  }
  return !BLOCKED.check(ip, family === 4 ? "ipv4" : "ipv6");
}

export class BlockedHostError extends Error {
  constructor(readonly host: string) {
    super(`${host} is on a private or local network, so Bitdrum won't connect to it.`);
    this.name = "BlockedHostError";
  }
}

const verdicts = new Map<string, number>();
const VERDICT_TTL_MS = 60_000;

/** Throws `BlockedHostError` unless every address `hostname` resolves to is public. */
export async function assertPublicHost(hostname: string): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (net.isIP(host)) {
    if (!isPublicAddress(host)) throw new BlockedHostError(host);
    return;
  }
  if (!host || host === "localhost" || /\.(localhost|local|internal|home\.arpa)$/.test(host)) throw new BlockedHostError(host || hostname);
  if ((verdicts.get(host) ?? 0) > Date.now()) return;
  let addresses: Array<{ address: string }>;
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    // Unresolvable: let the request fail on its own, with its own error.
    return;
  }
  if (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a.address))) throw new BlockedHostError(host);
  if (verdicts.size > 1_000) verdicts.clear();
  verdicts.set(host, Date.now() + VERDICT_TTL_MS);
}

/**
 * An LNURL endpoint the server is about to fetch: https only (LUD-01 allows
 * plain http just for onion services, which we can't reach) on a public host.
 */
export async function assertPaymentServer(url: URL): Promise<void> {
  if (url.protocol !== "https:") throw new UserError(`Bitdrum only contacts payment servers over https, and this one uses ${url.protocol.replace(":", "")}.`);
  try {
    await assertPublicHost(url.hostname);
  } catch (err) {
    if (err instanceof BlockedHostError) throw new UserError(`Can't pay this destination: ${err.message}`);
    throw err;
  }
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/**
 * Wraps the global `fetch` so no request, and no redirect hop, reaches a
 * private or local address. Call once at startup.
 */
export function installEgressGuard(): void {
  const original = globalThis.fetch as typeof fetch & { egressGuarded?: true };
  if (original.egressGuarded) return;
  globalThis.fetch = Object.assign(guardFetch(original.bind(globalThis), assertPublicHost), { egressGuarded: true as const });
}

/** `fetch` that checks the host of every request and redirect hop with `check`, following redirects itself. */
export function guardFetch(original: typeof fetch, check: (hostname: string) => Promise<void>): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let request = new Request(input, init);
    const mode = request.redirect;
    for (let hop = 0; ; hop++) {
      const url = new URL(request.url);
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError(`fetch failed: unsupported protocol ${url.protocol}`);
      try {
        await check(url.hostname);
      } catch (err) {
        throw new TypeError("fetch failed", { cause: err });
      }
      const res = await original(request, { redirect: "manual" });
      const location = res.headers.get("location");
      if (!REDIRECTS.has(res.status) || !location || mode === "manual") return res;
      if (mode === "error") throw new TypeError("fetch failed: unexpected redirect");
      if (hop >= MAX_REDIRECTS) throw new TypeError("fetch failed: too many redirects");
      const next = new URL(location, url);
      const asGet = res.status === 303 || ((res.status === 301 || res.status === 302) && request.method === "POST");
      // A body can only be sent once; leave redirects that must repeat it unfollowed.
      if (!asGet && request.method !== "GET" && request.method !== "HEAD") return res;
      const headers = new Headers(request.headers);
      if (next.origin !== url.origin) {
        headers.delete("authorization");
        headers.delete("cookie");
      }
      request = new Request(next, { method: asGet ? "GET" : request.method, headers, signal: request.signal, redirect: "manual" });
    }
  };
}
