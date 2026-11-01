import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import type { Hub } from "../src/hosted.js";
import { serveHttp } from "../src/http.js";

const SECRET = "synthetic-reaudit-owner-secret-012345";
const HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const apps: Array<{ server: http.Server; hub: Hub; home: string }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const { server, hub, home } of apps.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await hub.shutdown();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

async function app() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-reaudit-http-"));
  const { server, hub } = await serveHttp(loadConfig({ BITDRUM_HOME: home, BITDRUM_WALLET: "fake" }), {
    port: 0, host: "127.0.0.1", origin: "https://bitdrum.example", ownerSecret: SECRET, maxActive: 1, idleMs: 60_000,
  });
  apps.push({ server, hub, home });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const initialize = async (id: number) => {
    const res = await fetch(`${base}/mcp/${SECRET}`, { method: "POST", headers: HEADERS, body: JSON.stringify({
      jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "reaudit", version: "1" } },
    }) });
    await res.text();
    return { status: res.status, session: res.headers.get("mcp-session-id") };
  };
  const ping = async (session: string) => {
    const res = await fetch(`${base}/mcp/${SECRET}`, { method: "POST", headers: { ...HEADERS, "mcp-session-id": session },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
    await res.text();
    return res.status;
  };
  return { hub, base, initialize, ping };
}

describe("re-audit: HTTP resource bounds", () => {
  it("reserves opening sessions while wallet eviction waits on a network disconnect", async () => {
    const { hub, initialize, ping } = await app();
    const occupied = await hub.runtime("synthetic-occupied-slot");
    const wallet = await occupied.session.get();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const close = wallet.close.bind(wallet);
    wallet.close = async () => { await gate; await close(); };
    let blocked = 0;
    const initializing = Array.from({ length: 25 }, (_, i) => initialize(i + 1).then((result) => {
      if (result.status === 429) blocked++;
      return result;
    }));
    try {
      await vi.waitFor(() => expect(blocked).toBe(15));
    } finally {
      release();
    }
    const results = await Promise.all(initializing);
    const sessions = results.filter((result) => result.status === 200).map((result) => result.session!);
    expect(sessions).toHaveLength(10);
    expect(await Promise.all(sessions.map(ping))).toEqual(Array(10).fill(200));
    const next = await initialize(26);
    expect(next.status).toBe(200);
    expect(await ping(sessions[0]!)).toBe(404);
    expect(await ping(next.session!)).toBe(200);
  });

  it("releases every reservation when runtime initialization fails", async () => {
    const { hub, initialize, ping } = await app();
    const runtime = vi.spyOn(hub, "runtime").mockRejectedValue(new Error("synthetic opening failure"));
    const failures = await Promise.all(Array.from({ length: 10 }, (_, i) => initialize(i + 1)));
    expect(failures.every((result) => result.status === 500)).toBe(true);
    runtime.mockRestore();
    const result = await initialize(11);
    expect(result.status).toBe(200);
    expect(await ping(result.session!)).toBe(200);
  });

  it("ends initialization and frees its slot if the runtime is evicted before transport setup", async () => {
    const { hub, initialize, ping } = await app();
    const runtime = hub.runtime.bind(hub);
    vi.spyOn(hub, "runtime").mockImplementationOnce(async (...args) => {
      const rt = await runtime(...args);
      // A competing user's request gets capacity before this continuation.
      await runtime("synthetic-competing-user");
      return rt;
    });
    expect((await initialize(1)).status).toBe(503);
    const next = await initialize(2);
    expect(next.status).toBe(200);
    expect(await ping(next.session!)).toBe(200);
  });

  it("does not let a direct client bypass registration limits by changing forwarded headers", async () => {
    const { base } = await app();
    const register = async (i: number) => {
      const res = await fetch(`${base}/register`, { method: "POST", headers: {
        "Content-Type": "application/json", "CF-Connecting-IP": `198.51.100.${i + 1}`, "X-Forwarded-For": `203.0.113.${i + 1}`,
      }, body: JSON.stringify({ client_name: `synthetic-${i}`, redirect_uris: [`https://client.example/callback/${i}`] }) });
      await res.text();
      return res.status;
    };
    for (let i = 0; i < 60; i++) expect(await register(i)).toBe(201);
    expect(await register(60)).toBe(429);
    expect(await register(61)).toBe(429);
  });
});
