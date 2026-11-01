import dns from "node:dns/promises";
import net from "node:net";
import { Agent, buildConnector, type Dispatcher } from "undici";
import { UserError } from "./errors.js";

/**
 * Outbound HTTP guard. Lightning addresses and LNURLs come from the agent,
 * and resolving them makes this server fetch URLs the agent chose (and then a
 * callback URL the far side chose). Without a guard that's a request forgery
 * path into loopback, the private network and cloud metadata.
 *
 * The Breez SDK makes its requests through the global `fetch`, so
 * `installEgressGuard` wraps it: every request, and every redirect hop, must
 * go to a host whose addresses are all public. The connector resolves and
 * validates every address, then connects to a validated IP directly while
 * retaining the original hostname for TLS certificate verification.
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
  // No ::ffff:0:0/96, 64:ff9b::/96 or 2002::/16 rules: BlockList also matches
  // plain IPv4 against IPv4-mapped rules, and NAT64/6to4 addresses are judged
  // by the IPv4 address inside them (see isPublicAddress).
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23], // IETF assignments, Teredo
  ["2001:db8::", 32],
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10],
  ["ff00::", 8], // multicast
] as const) {
  BLOCKED.addSubnet(addr, prefix, "ipv6");
}

/** The 16 bytes of an IPv6 address. */
function ipv6Bytes(ip: string): number[] {
  let text = ip;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted[1]!.split(".").map(Number) as [number, number, number, number];
    text = `${text.slice(0, -dotted[1]!.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split("::") as [string, string | undefined];
  const groups = (part: string | undefined) => (part ? part.split(":").map((g) => parseInt(g, 16)) : []);
  const left = groups(head);
  const right = groups(tail);
  const all = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
  return all.flatMap((g) => [g >> 8, g & 0xff]);
}

/** IPv4 carried inside an IPv6 address: IPv4-mapped (::ffff:0:0/96), NAT64 (64:ff9b::/96) or 6to4 (2002::/16). */
function embeddedIpv4(ip: string): string | undefined {
  const b = ipv6Bytes(ip);
  const zeros = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) return b.slice(12).join(".");
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeros(4, 12)) return b.slice(12).join(".");
  if (b[0] === 0x20 && b[1] === 0x02) return b.slice(2, 6).join(".");
  return undefined;
}

/** True for an address on the public internet. */
export function isPublicAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 0) return false;
  if (family === 6) {
    const v4 = embeddedIpv4(ip);
    if (v4 !== undefined) return isPublicAddress(v4);
  }
  return !BLOCKED.check(ip, family === 4 ? "ipv4" : "ipv6");
}

export class BlockedHostError extends Error {
  constructor(readonly host: string) {
    super(`${host} is on a private or local network, so Bitdrum won't connect to it.`);
    this.name = "BlockedHostError";
  }
}

/** Throws `BlockedHostError` unless every address `hostname` resolves to is public. */
export async function assertPublicHost(hostname: string): Promise<void> {
  await publicAddresses(hostname);
}

async function publicAddresses(hostname: string): Promise<Array<{ address: string; family: number }>> {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (net.isIP(host)) {
    if (!isPublicAddress(host)) throw new BlockedHostError(host);
    return [{ address: host, family: net.isIP(host) }];
  }
  if (!host || host === "localhost" || /\.(localhost|local|internal|home\.arpa)$/.test(host)) throw new BlockedHostError(host || hostname);
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    // Fail closed: a name that won't resolve now could resolve somewhere private a moment later.
    throw new Error(`Couldn't resolve ${host}.`, { cause: err });
  }
  if (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a.address))) throw new BlockedHostError(host);
  return addresses;
}

/** The transport never resolves a hostname a second time after validation. */
export function createPublicConnector(connect: buildConnector.connector = buildConnector({ timeout: 10_000 })): buildConnector.connector {
  return (options, callback) => {
    if (options.protocol !== "https:") return callback(new Error("Outbound requests require https."), null);
    void publicAddresses(options.hostname).then((addresses) => {
      const ip = addresses.find((a) => a.family === 4) ?? addresses[0]!;
      const host = options.hostname.replace(/^\[|\]$/g, "");
      connect({ ...options, hostname: ip.address, servername: net.isIP(host) ? undefined : host }, callback);
    }, (err: unknown) => callback(err instanceof Error ? err : new Error(String(err)), null));
  };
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
    throw new UserError(`Can't pay this destination: ${err instanceof Error ? err.message : String(err)}`);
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
  const dispatcher = new Agent({ connect: createPublicConnector(), maxOrigins: 1_000 });
  globalThis.fetch = Object.assign(guardFetch(original.bind(globalThis), assertPublicHost, dispatcher), { egressGuarded: true as const });
}

/** `fetch` that checks the host of every request and redirect hop with `check`, following redirects itself. */
export function guardFetch(original: typeof fetch, check: (hostname: string) => Promise<void>, dispatcher?: Dispatcher): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let request = new Request(input, init);
    const mode = request.redirect;
    for (let hop = 0; ; hop++) {
      const url = new URL(request.url);
      if (url.protocol !== "https:") throw new TypeError(`fetch failed: outbound requests require https (${url.protocol})`);
      try {
        await check(url.hostname);
      } catch (err) {
        throw new TypeError("fetch failed", { cause: err });
      }
      const res = await original(request, { redirect: "manual", ...(dispatcher ? { dispatcher } : {}) } as RequestInit);
      const location = res.headers.get("location");
      if (!REDIRECTS.has(res.status) || !location || mode === "manual") return res;
      if (mode === "error") throw new TypeError("fetch failed: unexpected redirect");
      if (hop >= MAX_REDIRECTS) throw new TypeError("fetch failed: too many redirects");
      const next = new URL(location, url);
      const asGet = res.status === 303 || ((res.status === 301 || res.status === 302) && request.method === "POST");
      // A body can only be sent once; leave redirects that must repeat it unfollowed.
      if (!asGet && request.method !== "GET" && request.method !== "HEAD") return res;
      await res.body?.cancel();
      const headers = new Headers(request.headers);
      if (asGet) {
        headers.delete("content-length");
        headers.delete("content-type");
      }
      if (next.origin !== url.origin) {
        headers.delete("authorization");
        headers.delete("cookie");
      }
      request = new Request(next, { method: asGet ? "GET" : request.method, headers, signal: request.signal, redirect: "manual" });
    }
  };
}
