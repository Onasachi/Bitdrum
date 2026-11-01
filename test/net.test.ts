import dns from "node:dns/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { buildConnector } from "undici";
import { lnurlToUrl } from "../src/destinations.js";
import { BlockedHostError, assertPaymentServer, assertPublicHost, guardFetch, isPublicAddress, createPublicConnector } from "../src/net.js";

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

/** LUD-01 encoding, so tests can build the LNURLs an attacker would. */
function toLnurl(url: string): string {
  const words: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const byte of Buffer.from(url)) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  const polymod = (values: number[]) => {
    const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let chk = 1;
    for (const v of values) {
      const top = chk >>> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ v;
      for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i]!;
    }
    return chk >>> 0;
  };
  const hrp = [..."lnurl"].map((c) => c.charCodeAt(0));
  const mod = polymod([...hrp.map((c) => c >> 5), 0, ...hrp.map((c) => c & 31), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return `lnurl1${[...words, ...checksum].map((w) => BECH32[w]).join("")}`;
}

describe("addresses", () => {
  it("knows private and local addresses from public ones", () => {
    const private_ = ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd12::1"];
    // IPv4 inside IPv6: mapped, NAT64 and 6to4 are judged by the IPv4 address they carry.
    const wrapped = ["::ffff:10.0.0.1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b::127.0.0.1", "2002:7f00:1::1", "2002:c0a8:101::"];
    for (const ip of [...private_, ...wrapped]) expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ["8.8.8.8", "1.1.1.1", "104.18.0.1", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1"]) {
      expect(isPublicAddress(ip), ip).toBe(true);
    }
  });

  it("fails closed when a name won't resolve", async () => {
    await expect(assertPublicHost("no-such-host.invalid")).rejects.toThrow(/Couldn't resolve/);
  });

  it("refuses local names and literals without asking DNS", async () => {
    for (const host of ["localhost", "wallet.local", "metadata.internal", "127.0.0.1", "[::1]", "169.254.169.254"]) {
      await expect(assertPublicHost(host), host).rejects.toThrow(BlockedHostError);
    }
  });
});

describe("LNURL and Lightning address resolution (audit H4)", () => {
  it("decodes LNURLs", () => {
    expect(lnurlToUrl(toLnurl("https://service.com/api?q=3fc3")).href).toBe("https://service.com/api?q=3fc3");
    expect(() => lnurlToUrl(`${toLnurl("https://service.com/api").slice(0, -1)}q`)).toThrow(/checksum/);
  });

  it("refuses LNURLs that point at plain http, loopback or cloud metadata", async () => {
    await expect(assertPaymentServer(lnurlToUrl(toLnurl("http://127.0.0.1:8080/internal-metadata")))).rejects.toThrow(/only contacts payment servers over https/);
    await expect(assertPaymentServer(lnurlToUrl(toLnurl("https://127.0.0.1/internal-metadata")))).rejects.toThrow(/private or local network/);
    await expect(assertPaymentServer(lnurlToUrl(toLnurl("https://169.254.169.254/latest/meta-data")))).rejects.toThrow(/private or local network/);
    await expect(assertPaymentServer(new URL("https://localhost/.well-known/lnurlp/alice"))).rejects.toThrow(/private or local network/);
  });
});

describe("egress guard", () => {
  afterEach(() => vi.restoreAllMocks());

  function transport() {
    const hits: Array<{ url: string; method: string; headers: Headers }> = [];
    const original = (async (input: RequestInfo | URL) => {
      const req = input as Request;
      const url = new URL(req.url);
      hits.push({ url: req.url, method: req.method, headers: req.headers });
      if (url.pathname === "/to-internal") return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/internal" } });
      if (url.pathname === "/to-public") return new Response(null, { status: 302, headers: { location: "https://other.example/ok" } });
      if (url.pathname === "/post-303") return new Response(null, { status: 303, headers: { location: "/ok" } });
      return new Response(`hello ${req.method} ${url.pathname}`);
    }) as typeof fetch;
    const guarded = guardFetch(original, async (host) => {
      if (!host.endsWith(".example")) throw new BlockedHostError(host);
    });
    return { hits, guarded };
  }

  it("blocks private hosts on the first request and on redirect hops", async () => {
    const { hits, guarded } = transport();
    await expect(guarded("https://127.0.0.1/internal")).rejects.toThrow(/fetch failed/);
    await expect(guarded("https://public.example/to-internal")).rejects.toThrow(/fetch failed/);
    expect(hits.map((h) => h.url)).toEqual(["https://public.example/to-internal"]);
  });

  it("follows allowed redirects, strips cross-origin credentials and honors redirect modes", async () => {
    const { hits, guarded } = transport();
    const res = await guarded("https://public.example/to-public", { headers: { authorization: "Bearer synthetic", cookie: "synthetic=1" } });
    expect(await res.text()).toBe("hello GET /ok");
    expect(hits[1]!.headers.has("authorization")).toBe(false);
    expect(hits[1]!.headers.has("cookie")).toBe(false);
    const after303 = await guarded("https://public.example/post-303", { method: "POST", body: "test" });
    expect(await after303.text()).toBe("hello GET /ok");
    expect((await guarded("https://public.example/to-public", { redirect: "manual" })).status).toBe(302);
    await expect(guarded("https://public.example/to-public", { redirect: "error" })).rejects.toThrow(/unexpected redirect/);
  });

  it("does not cache DNS verdicts across requests", async () => {
    const lookup = vi.spyOn(dns, "lookup");
    lookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }] as never);
    lookup.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }] as never);
    await assertPublicHost("rebind.example");
    await expect(assertPublicHost("rebind.example")).rejects.toThrow(BlockedHostError);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("connects directly to the validated IP while retaining TLS hostname verification", async () => {
    vi.spyOn(dns, "lookup").mockResolvedValue([{ address: "8.8.8.8", family: 4 }] as never);
    const connected: buildConnector.Options[] = [];
    const connect = createPublicConnector((opts, done) => { connected.push(opts); done(null, {} as never); });
    await new Promise<void>((resolve, reject) => connect({ hostname: "public.example", protocol: "https:", port: "443" }, (...args) => args[0] ? reject(args[0]) : resolve()));
    expect(connected).toMatchObject([{ hostname: "8.8.8.8", servername: "public.example" }]);
    expect(dns.lookup).toHaveBeenCalledTimes(1);
  });

  it("rejects rebinding at connection time and mixed public/private DNS answers", async () => {
    const lookup = vi.spyOn(dns, "lookup");
    lookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }] as never);
    await assertPublicHost("rebind.example");
    const socket = vi.fn<buildConnector.connector>();
    const connect = createPublicConnector(socket);
    lookup.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }] as never);
    const dial = () => new Promise<void>((resolve, reject) => connect({ hostname: "rebind.example", protocol: "https:", port: "443" }, (...args) => args[0] ? reject(args[0]) : resolve()));
    await expect(dial()).rejects.toThrow(BlockedHostError);
    lookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }, { address: "::1", family: 6 }] as never);
    await expect(dial()).rejects.toThrow(BlockedHostError);
    expect(socket).not.toHaveBeenCalled();
  });
});
