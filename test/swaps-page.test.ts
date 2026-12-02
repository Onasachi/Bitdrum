/**
 * The supported swaps list: the page on the hosted site and the tool Claude reads. Both come from the pinned list.
 */
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import type { Hub } from "../src/hosted.js";
import { serveHttp } from "../src/http.js";
import { SWAP_NOTES, SWAP_VENUES, swapCatalog } from "../src/wallet/swap-pairs.js";

const running: Array<{ server: http.Server; hub: Hub; home: string }> = [];
afterEach(async () => {
  for (const r of running.splice(0)) {
    await new Promise<void>((resolve) => r.server.close(() => resolve()));
    await r.hub.shutdown();
    fs.rmSync(r.home, { recursive: true, force: true });
  }
});

async function site(swaps: boolean, naira = false): Promise<string> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-swaps-page-"));
  const config = {
    ...loadConfig({ BITDRUM_HOME: home, BITDRUM_WALLET: "fake" }),
    ...(swaps ? { textile: { apiKey: "textile-key-that-must-never-appear" } } : {}),
    ...(naira ? { nairaPayouts: true } : {}),
  };
  const { server, hub } = await serveHttp(config, { port: 0, origin: "https://bitdrum.example", maxActive: 2, idleMs: 60_000 });
  running.push({ server, hub, home });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

describe("the list of supported swaps", () => {
  it("names every pinned token, and lists exactly the pinned pairs, most first", () => {
    const catalog = swapCatalog();
    expect(catalog.map((c) => c.chain)).toEqual(["celo", "bsc"]);
    for (const c of catalog) {
      const venue = SWAP_VENUES[c.chain]!;
      expect(c.pairs).toEqual([...venue.pairs.map(([a, b]) => `${a} ↔ ${b}`), ...(venue.uniswapOnly ?? []).map(([a, b]) => `${a} → ${b}`)]);
      // A network's own coin has no contract to show: the one it's listed under is its wrapped token.
      expect(c.tokens.map((t) => t.contract)).toEqual(venue.tokens.map((t) => (t.native ? undefined : t.address)));
      for (const t of c.tokens) {
        expect(t.name).not.toBe(t.symbol);
        expect(t.swapsWith.length).toBeGreaterThan(0);
        if (t.contract) expect(t.explorer).toMatch(new RegExp(`^https://(celoscan\\.io|bscscan\\.com)/token/${t.contract}$`));
        else expect(t.explorer).toBeUndefined();
      }
    }
    const bsc = catalog.find((c) => c.chain === "bsc")!;
    expect(bsc.pairs).toEqual(["cNGN ↔ USDT", "USDT → BNB"]);
    expect(bsc.tokens.find((t) => t.symbol === "BNB")).toMatchObject({ swapsWith: ["USDT"], note: "Bought with USDT through Uniswap, not sold. It arrives as BNB itself." });
    const celo = catalog[0]!;
    expect(celo.tokens.find((t) => t.symbol === "cNGN")!.swapsWith).toEqual(["USDT", "G$"]);
    expect(celo.tokens.find((t) => t.symbol === "USDT")!.swapsWith).toHaveLength(14);
  });
});

describe("the supported swaps page", () => {
  it("lists every token with what it is and its contract, and runs no script", async () => {
    const base = await site(true);
    const res = await fetch(`${base}/swaps`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("script-src 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("textile-key-that-must-never-appear");
    for (const c of swapCatalog()) {
      expect(html).toContain(`>${c.name}</h2>`);
      for (const t of c.tokens) {
        expect(html).toContain(`>${t.symbol.replace("$", "$")}</th>`);
        if (t.contract) expect(html).toContain(t.contract);
        expect(html).toContain(t.name.replace("'", "&#39;"));
        if (t.note) expect(html).toContain(t.note.replace(/'/g, "&#39;"));
      }
    }
    for (const note of SWAP_NOTES) expect(html).toContain(note.replace(/'/g, "&#39;"));
    expect(html).toContain("None: it&#39;s the network&#39;s own coin");
    // WBNB's address isn't shown: sending WBNB isn't sending BNB.
    expect(html).not.toContain(SWAP_VENUES.bsc!.tokens.find((t) => t.symbol === "BNB")!.address);
    expect((await fetch(`${base}/swaps`, { method: "HEAD" })).status).toBe(200);
  });

  it("is linked from the home page where swaps are on, and absent where they're off", async () => {
    const on = await site(true);
    const landingOn = await (await fetch(`${on}/`)).text();
    expect(landingOn).toContain('<a href="/swaps">see every supported swap</a>');
    expect(landingOn).toContain('<a href="/swaps">Supported swaps</a>');
    expect(landingOn).not.toContain("<!--swaps-->");

    const off = await site(false);
    expect((await fetch(`${off}/swaps`)).status).toBe(404);
    const landingOff = await (await fetch(`${off}/`)).text();
    expect(landingOff).not.toContain("/swaps");
    expect(landingOff).not.toContain("<!--swaps-->");
  });

  it("only promises Naira payouts on the home page where they're on", async () => {
    const on = await (await fetch(`${await site(true, true)}/`)).text();
    expect(on).toContain("Naira to a Nigerian bank");
    expect(on).toContain("How does a Naira payout work?");
    expect(on).not.toContain("<!--naira-->");

    // Swaps can run without payouts, so the page must not promise a bank payout then.
    const off = await (await fetch(`${await site(true, false)}/`)).text();
    expect(off).not.toContain("Nigerian");
    expect(off).not.toContain("Naira");
    expect(off).not.toContain("<!--naira-->");
  });

  it("reads cleanly whichever of swaps and payouts are on", async () => {
    for (const [swaps, naira] of [[true, true], [true, false], [false, true], [false, false]] as const) {
      const html = await (await fetch(`${await site(swaps, naira)}/`)).text();
      const text = html.replace(/<(script|style)>[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ");
      expect(text).not.toMatch(/[a-z0-9%)]\.[A-Z]/); // no sentences run together where a block was taken out
      if (!swaps) expect(text).not.toMatch(/\bswaps?\b/i);
    }
  });
});
