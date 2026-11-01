import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { Hub } from "../src/hosted.js";
import { Store } from "../src/db/index.js";
import { createServer } from "../src/server.js";
import type { Runtime } from "../src/runtime.js";

const homes: string[] = [];
const hubs: Hub[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const hub of hubs.splice(0)) await hub.shutdown();
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

async function connect(rt: Runtime) {
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await createServer(rt).connect(serverTransport);
  const client = new Client({ name: "synthetic-rate-regression", version: "1" });
  await client.connect(clientTransport);
  clients.push(client);
  return client;
}

describe("persistent per-wallet tool limits", () => {
  it("shares an atomic rolling allowance across connections and preserves it after a restart", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-rate-db-"));
    homes.push(home);
    const file = path.join(home, "wallet.sqlite");
    const first = new Store(file);
    const second = new Store(file);
    const at = Date.now();
    try {
      expect(first.admitToolCall(true, 4, 2, at)).toBe(true);
      expect(second.admitToolCall(true, 4, 2, at)).toBe(true);
      expect(first.admitToolCall(true, 4, 2, at)).toBe(false);
      expect(second.admitToolCall(false, 4, 2, at)).toBe(true);
      expect(first.admitToolCall(false, 4, 2, at)).toBe(true);
      for (let i = 0; i < 100; i++) expect(second.admitToolCall(false, 4, 2, at)).toBe(false);
      expect((first.db.prepare("SELECT COUNT(*) AS n FROM tool_calls").get() as { n: number }).n).toBe(4);
    } finally {
      first.close();
      second.close();
    }
    const reopened = new Store(file);
    try {
      expect(reopened.admitToolCall(false, 4, 2, at + 59_999)).toBe(false);
      expect(reopened.admitToolCall(true, 4, 2, at + 60_000)).toBe(true);
      expect((reopened.db.prepare("SELECT COUNT(*) AS n FROM tool_calls").get() as { n: number }).n).toBe(1);
    } finally { reopened.close(); }
  });

  it("charges status lookups that may reconcile payments to the network allowance", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-status-rate-"));
    homes.push(home);
    const hub = new Hub(loadConfig({ BITDRUM_HOME: home, BITDRUM_WALLET: "fake" }), {
      origin: "https://bitdrum.example", maxActive: 1, idleMs: 60_000,
    });
    hubs.push(hub);
    const client = await connect(await hub.runtime("synthetic-wallet"));
    for (let i = 0; i < 30; i++) {
      const result = await client.callTool({ name: "payment_status", arguments: { payment_id: "nonexistent" } });
      expect(JSON.stringify(result.content)).not.toContain("Too many requests");
    }
    expect(JSON.stringify((await client.callTool({ name: "wallet_status" })).content)).toContain("Too many requests");
    expect((await client.callTool({ name: "get_limits" })).isError).toBeFalsy();
  });

  it("does not reset a wallet's allowance when capacity eviction replaces its runtime", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-persistent-rate-"));
    homes.push(home);
    const config = loadConfig({ BITDRUM_HOME: home, BITDRUM_WALLET: "fake", BITDRUM_DESKTOP_NOTIFY: "0" });
    const hub = new Hub(config, { origin: "https://bitdrum.example", maxActive: 1, idleMs: 60_000 });
    hubs.push(hub);
    const first = await hub.runtime("synthetic-wallet");
    const client = await connect(first);
    for (let i = 0; i < 30; i++) expect((await client.callTool({ name: "wallet_status" })).isError).toBeFalsy();
    expect((await client.callTool({ name: "wallet_status" })).isError).toBe(true);
    await hub.runtime("synthetic-other-wallet");
    expect(first.store.db.open).toBe(false);
    const reopened = await connect(await hub.runtime("synthetic-wallet"));
    const limited = await reopened.callTool({ name: "wallet_status" });
    expect(limited.isError).toBe(true);
    expect(JSON.stringify(limited.content)).toContain("Too many requests");
  });
});
