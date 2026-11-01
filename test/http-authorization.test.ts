import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import type { Hub } from "../src/hosted.js";
import { serveHttp } from "../src/http.js";

const HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const USER = "synthetic-revocation-user";
const ACCESS = "synthetic-revocable-access-token";
const apps: Array<{ server: http.Server; hub: Hub; home: string; db: Database.Database }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const { server, hub, home, db } of apps.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await hub.shutdown();
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

async function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-http-authorization-"));
  const config = loadConfig({ BITDRUM_HOME: home, BITDRUM_WALLET: "fake" });
  const { server, hub } = await serveHttp(config, {
    port: 0, host: "127.0.0.1", origin: "https://bitdrum.example", maxActive: 2, idleMs: 60_000,
  });
  const db = new Database(path.join(config.dataDir, "oauth.db"));
  apps.push({ server, hub, home, db });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const connector = hub.registry.create(USER, "synthetic-credential");
  // Model a grant already approved by the human, without any real passkey or funds.
  db.prepare("INSERT INTO tokens (token_hash, kind, client_id, user_id, expires_at, family) VALUES (?, 'access', 'synthetic-client', ?, ?, 'synthetic-family')")
    .run(crypto.createHash("sha256").update(ACCESS).digest("hex"), USER, Math.floor(Date.now() / 1000) + 60);
  const request = async (pathname: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${pathname}`, { method: "POST", headers: { ...HEADERS, ...headers }, body: JSON.stringify(body) });
    await res.text();
    return { status: res.status, session: res.headers.get("mcp-session-id") };
  };
  const initialize = (pathname: string, headers: Record<string, string> = {}) => request(pathname, {
    jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "authorization-test", version: "1" } },
  }, headers);
  const delayed = async (pathname: string, body: unknown, headers: Record<string, string> = {}) => {
    let received: http.IncomingMessage | undefined;
    const observe = (incoming: http.IncomingMessage) => { if (incoming.url === pathname) received = incoming; };
    server.on("request", observe);
    const raw = JSON.stringify(body);
    let finish!: () => void;
    const response = new Promise<number>((resolve, reject) => {
      const req = http.request(`${base}${pathname}`, { method: "POST", headers: { ...HEADERS, ...headers, "Content-Length": Buffer.byteLength(raw) } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode!));
      });
      req.on("error", reject);
      req.write(raw.slice(0, 1));
      finish = () => req.end(raw.slice(1));
    });
    // The real HTTP handler has accepted the header credential and is now
    // waiting in readBody's asynchronous iterator for the remaining bytes.
    await vi.waitFor(() => expect(received?.listenerCount("readable")).toBeGreaterThan(0));
    server.off("request", observe);
    return { finish, response };
  };
  return { server, hub, db, base, connector, initialize, request, delayed };
}

describe("MCP credentials remain valid until dispatch", () => {
  it.each(["revoked", "expired"])("rejects a delayed body when its OAuth access token is %s", async (cause) => {
    const f = await fixture();
    const headers = { Authorization: `Bearer ${ACCESS}` };
    const initialized = await f.initialize("/mcp", headers);
    expect(initialized.status).toBe(200);
    const rt = await f.hub.runtime(USER);
    const balance = vi.spyOn(rt.service, "balance").mockResolvedValue({} as never);
    const pending = await f.delayed("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_balance", arguments: {} } }, {
      ...headers, "mcp-session-id": initialized.session!,
    });
    if (cause === "revoked") {
      expect((await fetch(`${f.base}/revoke`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: ACCESS }) })).status).toBe(200);
    } else {
      const afterExpiry = Date.now() + 61_000;
      vi.spyOn(Date, "now").mockReturnValue(afterExpiry);
    }
    pending.finish();
    expect(await pending.response).toBe(401);
    expect(balance).not.toHaveBeenCalled();
  });

  it("rejects a delayed tool request after its personal connector is rotated", async () => {
    const f = await fixture();
    const pathname = `/mcp/${f.connector}`;
    const initialized = await f.initialize(pathname);
    const rt = await f.hub.runtime(USER);
    const balance = vi.spyOn(rt.service, "balance").mockResolvedValue({} as never);
    const pending = await f.delayed(pathname, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_balance", arguments: {} } }, {
      "mcp-session-id": initialized.session!,
    });
    f.hub.registry.rotateToken(USER);
    pending.finish();
    expect(await pending.response).toBe(404);
    expect(balance).not.toHaveBeenCalled();
  });

  it("rechecks authorization after opening a runtime and releases the rejected initialization", async () => {
    const f = await fixture();
    const runtime = f.hub.runtime.bind(f.hub);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached = false;
    vi.spyOn(f.hub, "runtime").mockImplementationOnce(async (...args) => {
      const rt = await runtime(...args);
      reached = true;
      await gate;
      return rt;
    });
    const pending = f.initialize(`/mcp/${f.connector}`);
    await vi.waitFor(() => expect(reached).toBe(true));
    const replacement = f.hub.registry.rotateToken(USER);
    release();
    expect((await pending).status).toBe(404);
    expect((await f.initialize(`/mcp/${replacement}`)).status).toBe(200);
  });
});
