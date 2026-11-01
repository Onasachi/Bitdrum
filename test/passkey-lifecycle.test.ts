import http from "node:http";
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { PasskeyBridge } from "../src/passkey/bridge.js";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("clears queued and claimed ceremony deadlines when a bridge stops", async () => {
  vi.useFakeTimers();
  const bridge = new PasskeyBridge({ rpName: "Bitdrum", userName: "Synthetic", origin: "https://bitdrum.example" });
  const first = bridge.call("approve", [], { title: "First", action: "Approve" }).catch((err: Error) => err.message);
  const second = bridge.call("approve", [], { title: "Second", action: "Approve" }).catch((err: Error) => err.message);
  await Promise.resolve();
  expect(vi.getTimerCount()).toBe(2);
  let response = "";
  await bridge.handle({
    url: "/api/next", method: "GET", headers: { "x-bitdrum-token": bridge.sessionToken, "x-bitdrum-page": "synthetic-page" },
  } as unknown as http.IncomingMessage, {
    writeHead() { return this; }, end(value: string) { response = value; return this; },
  } as unknown as http.ServerResponse);
  expect(JSON.parse(response).id).toEqual(expect.any(String));
  expect(bridge.busy).toBe(true);
  await bridge.stop();
  expect(await Promise.all([first, second])).toEqual(["passkey bridge stopped", "passkey bridge stopped"]);
  expect(bridge.busy).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("rejects a remote ceremony stopped before its admission continuation", async () => {
  vi.useFakeTimers();
  const bridge = new PasskeyBridge({ rpName: "Bitdrum", userName: "Synthetic", origin: "https://bitdrum.example" });
  const pending = bridge.call("approve", [], { title: "Synthetic", action: "Approve" }).catch((error: Error) => error.message);
  await bridge.stop();
  expect(await pending).toBe("passkey bridge stopped");
  expect(bridge.busy).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps a stopped bridge terminal and refuses old page polling", async () => {
  vi.useFakeTimers();
  const bridge = new PasskeyBridge({ rpName: "Bitdrum", userName: "Synthetic", origin: "https://bitdrum.example" });
  await bridge.stop();
  await expect(bridge.start()).rejects.toThrow("passkey bridge stopped");
  await expect(bridge.call("approve", [], { title: "Synthetic", action: "Approve" })).rejects.toThrow("passkey bridge stopped");
  let status = 0;
  await bridge.handle({
    url: "/api/next", method: "GET", headers: { "x-bitdrum-token": bridge.sessionToken, "x-bitdrum-page": "synthetic-page" },
  } as unknown as http.IncomingMessage, {
    writeHead(code: number) { status = code; return this; }, end() { return this; },
  } as unknown as http.ServerResponse);
  expect(status).toBe(403);
  expect(bridge.busy).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("shares a pending local listener and closes it if shutdown wins startup", async () => {
  vi.useFakeTimers();
  let finishListening!: () => void;
  const listener = Object.assign(new EventEmitter(), {
    listen: vi.fn((_port: number, _host: string, done: () => void) => { finishListening = done; }),
    address: () => ({ port: 4123 }),
    close: vi.fn((done: () => void) => done()),
    closeAllConnections: vi.fn(),
  });
  const createServer = vi.spyOn(http, "createServer").mockReturnValue(listener as unknown as http.Server);
  const bridge = new PasskeyBridge({ rpName: "Bitdrum", userName: "Synthetic", openBrowser: false });
  const first = bridge.start();
  const second = bridge.start();
  const pending = bridge.call("approve", [], { title: "Synthetic", action: "Approve" }).catch((error: Error) => error.message);
  let stopped = false;
  const shutdown = bridge.stop().then(() => { stopped = true; });
  await Promise.resolve();
  expect(stopped).toBe(false);
  expect(createServer).toHaveBeenCalledTimes(1);
  finishListening();
  await Promise.all([first, second, shutdown]);
  expect(await pending).toBe("passkey bridge stopped");
  expect(listener.close).toHaveBeenCalledTimes(1);
  expect(listener.closeAllConnections).toHaveBeenCalledTimes(1);
  expect(bridge.busy).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  await bridge.stop();
  expect(listener.close).toHaveBeenCalledTimes(1);
});
