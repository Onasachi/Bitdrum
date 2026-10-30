import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lnurlToUrl } from "../src/destinations.js";
import { BlockedHostError, assertPaymentServer, assertPublicHost, guardFetch, isPublicAddress } from "../src/net.js";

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
  let server: http.Server;
  let port = 0;
  const hits: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      if (req.url === "/to-internal") res.writeHead(302, { Location: `http://127.0.0.1:${port}/internal-action?amount=5000000` }).end();
      else if (req.url === "/to-public") res.writeHead(302, { Location: `http://localhost:${port}/ok` }).end();
      else if (req.url === "/post-303") res.writeHead(303, { Location: "/ok" }).end();
      else res.writeHead(200).end(`hello ${req.method} ${req.url}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  // Pretend "localhost" is a public host and 127.0.0.1 a private one: same server, two verdicts.
  const guarded = guardFetch(fetch, async (host) => {
    if (host !== "localhost") throw new BlockedHostError(host);
  });

  it("blocks private hosts, on the first request and on any redirect hop", async () => {
    hits.length = 0;
    await expect(guarded(`http://127.0.0.1:${port}/internal-metadata`)).rejects.toThrow(/fetch failed/);
    await expect(guarded(`http://localhost:${port}/to-internal`)).rejects.toThrow(/fetch failed/);
    expect(hits).toEqual(["GET /to-internal"]); // the private target was never contacted
  });

  it("follows redirects between allowed hosts, as fetch would", async () => {
    const res = await guarded(`http://localhost:${port}/to-public`);
    expect(await res.text()).toBe("hello GET /ok");
    const after303 = await guarded(new Request(`http://localhost:${port}/post-303`, { method: "POST", body: new Uint8Array([1, 2, 3]) }));
    expect(await after303.text()).toBe("hello GET /ok");
    const manual = await guarded(`http://localhost:${port}/to-public`, { redirect: "manual" });
    expect(manual.status).toBe(302);
  });
});
