import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/db/index.js";
import { Hub } from "../src/hosted.js";
import type { ServiceDeps } from "../src/payments.js";
import { createRuntime } from "../src/runtime.js";
import { createServer } from "../src/server.js";
import { FakeWallet } from "../src/wallet/fake.js";

const SPARK = "sparkrt1pgss9uc9lnepkk4e";
const homes: string[] = [];
const hubs: Hub[] = [];
const releases: Array<() => void> = [];

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  vi.restoreAllMocks();
  for (const hub of hubs.splice(0)) await hub.shutdown();
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  releases.push(resolve);
  return { promise, resolve };
}

async function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-runtime-leases-"));
  homes.push(home);
  const config = loadConfig({ BITDRUM_HOME: home, BITDRUM_WALLET: "fake", BITDRUM_DESKTOP_NOTIFY: "0" });
  const hub = new Hub(config, { origin: "https://bitdrum.example", maxActive: 1, idleMs: 60_000 });
  hubs.push(hub);
  const rt = await hub.runtime("sender");
  // The real service and wallet execute; only the human prompt is synthetic.
  const deps = (rt.service as unknown as { deps: ServiceDeps }).deps;
  deps.passkey = { approve: async () => {} };
  deps.passkeyInlineWaitMs = 1;
  const wallet = await rt.session.get() as FakeWallet;
  const entered = gate();
  const release = gate();
  const send = wallet.send.bind(wallet);
  wallet.send = async (...args) => {
    entered.resolve();
    await release.promise;
    return send(...args);
  };
  const quote = await rt.service.quote({ destination: SPARK, amount: 1000, currency: "sats" });
  return { hub, rt, wallet, deps, quote, entered, release, dataDir: config.dataDir };
}

async function expireIdle(hub: Hub) {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
  try {
    await (hub as unknown as { evictIdle(): Promise<void> }).evictIdle();
  } finally {
    clock.mockRestore();
  }
}

describe("runtime operation leases", () => {
  it("refuses capacity eviction during a send and records its result before later eviction", async () => {
    const { hub, rt, wallet, quote, entered, release, dataDir } = await setup();
    const paying = rt.service.pay(quote.quote_id);
    await entered.promise;
    await expect(hub.runtime("other")).rejects.toThrow(/capacity/);
    expect(rt.store.db.open).toBe(true);
    release.resolve();
    const result = await paying;
    // The short inline approval wait may return before the send settles.
    await vi.waitFor(() => expect(rt.store.getPayment(result.payment_id)?.status).toBe("sent"));
    expect(wallet.sent).toHaveLength(1);
    await hub.runtime("other");
    expect(rt.store.db.open).toBe(false);
    const persisted = new Store(path.join(dataDir, "users", "sender", "lightpay.db"));
    try {
      expect(persisted.getPayment(result.payment_id)).toMatchObject({ status: "sent", wallet_payment_id: expect.any(String) });
    } finally { persisted.close(); }
  });

  it("skips idle eviction throughout an active SDK send", async () => {
    const { hub, rt, quote, entered, release } = await setup();
    const paying = rt.service.pay(quote.quote_id);
    await entered.promise;
    await expireIdle(hub);
    expect(rt.store.db.open).toBe(true);
    release.resolve();
    const result = await paying;
    await vi.waitFor(() => expect(rt.store.getPayment(result.payment_id)?.status).toBe("sent"));
    await expireIdle(hub);
    expect(rt.store.db.open).toBe(false);
  });

  it("drains an admitted send before shutdown disconnects its wallet and closes SQLite", async () => {
    const { hub, rt, wallet, quote, entered, release, dataDir } = await setup();
    const closeWallet = vi.spyOn(wallet, "close");
    const paying = rt.service.pay(quote.quote_id);
    await entered.promise;
    let stopped = false;
    const shutdown = hub.shutdown().then(() => { stopped = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    expect(closeWallet).not.toHaveBeenCalled();
    expect(rt.store.db.open).toBe(true);
    await expect(rt.service.quote({ destination: SPARK, amount: 1000, currency: "sats" })).rejects.toThrow(/closed/);
    release.resolve();
    const result = await paying;
    await shutdown;
    hubs.splice(hubs.indexOf(hub), 1);
    expect(closeWallet).toHaveBeenCalledOnce();
    expect(rt.store.db.open).toBe(false);
    const persisted = new Store(path.join(dataDir, "users", "sender", "lightpay.db"));
    try { expect(persisted.getPayment(result.payment_id)?.status).toBe("sent"); }
    finally { persisted.close(); }
  });

  it("protects deferred approval and its later send after the tool has returned", async () => {
    const { hub, rt, deps, quote, entered, release } = await setup();
    const approve = gate();
    deps.passkey = { approve: () => approve.promise };
    const result = await rt.service.pay(quote.quote_id);
    expect(result.status).toBe("awaiting_confirmation");
    await expect(hub.runtime("other")).rejects.toThrow(/capacity/);
    await expireIdle(hub);
    expect(rt.store.db.open).toBe(true);
    approve.resolve();
    await entered.promise;
    await expect(hub.runtime("other")).rejects.toThrow(/capacity/);
    release.resolve();
    await vi.waitFor(() => expect(rt.store.getPayment(result.payment_id)?.status).toBe("sent"));
    await hub.runtime("other");
    expect(rt.store.db.open).toBe(false);
  });

  it("returns a tool error for a closed runtime without writing to its closed audit database", async () => {
    const { rt } = await setup();
    const server = createServer(rt);
    const client = new Client({ name: "runtime-lease-regression", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      await rt.close();
      const audit = vi.spyOn(rt.store, "audit");
      expect(await client.callTool({ name: "list_payees", arguments: {} })).toMatchObject({
        isError: true,
        content: [{ type: "text", text: expect.stringContaining("closed") }],
      });
      expect(audit).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("cancels a pending human prompt before draining shutdown", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-runtime-prompt-"));
    homes.push(home);
    const rt = await createRuntime(loadConfig({ BITDRUM_HOME: home }), { origin: "https://bitdrum.example" });
    try {
      // The real remote bridge queues a prompt without a browser or SDK connection.
      const pending = rt.activity.run(() => rt.passkeys!.bridge.call("approve", [], { title: "Approve", action: "Continue" })).catch((err) => err);
      await vi.waitFor(() => expect(rt.passkeys!.bridge.busy).toBe(true));
      const close = rt.close();
      expect(String(await pending)).toContain("stopped");
      await close;
      expect(rt.store.db.open).toBe(false);
    } finally { await rt.close(); }
  });
});
