import { describe, expect, it } from "vitest";
import { Jupiter, JupiterError } from "../src/solana/jupiter.js";
import { SolanaRpc } from "../src/solana/rpc.js";

/** A response whose body fails while it's read, as one does when the request's timeout fires mid-body. */
const stalled = (status = 200) =>
  new Response(
    new ReadableStream({
      start(c) {
        c.error(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      },
    }),
    { status },
  );
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("Jupiter's client", () => {
  it("words a body that stalls as no answer, like a request that does", async () => {
    const jupiter = new Jupiter({}, (async () => stalled()) as unknown as typeof fetch);
    const ask = jupiter.quote({ inputMint: "a", outputMint: "b", amount: 1n, slippageBps: 50 });
    await expect(ask).rejects.toBeInstanceOf(JupiterError);
    await expect(ask).rejects.toThrow("Jupiter didn't answer: The operation was aborted due to timeout");
  });
});

describe("Solana's RPC client", () => {
  it("retries a body that stalls, then says the network didn't answer", async () => {
    let calls = 0;
    const rpc = new SolanaRpc("https://rpc.test", (async () => (calls++, stalled())) as unknown as typeof fetch);
    await expect(rpc.balance("wallet")).rejects.toThrow("Solana's network didn't answer getBalance: The operation was aborted due to timeout");
    expect(calls).toBe(3);
  });

  it("backs off and retries when the public endpoint answers 413 under load", async () => {
    const answers = [new Response("", { status: 413 }), json({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: 8_316_112 } })];
    const rpc = new SolanaRpc("https://rpc.test", (async () => answers.shift()!) as unknown as typeof fetch);
    await expect(rpc.balance("wallet")).resolves.toBe(8_316_112n);
    expect(answers).toHaveLength(0);
  });

  it("still gives up on a status that isn't about load", async () => {
    let calls = 0;
    const rpc = new SolanaRpc("https://rpc.test", (async () => (calls++, new Response("", { status: 403 }))) as unknown as typeof fetch);
    await expect(rpc.balance("wallet")).rejects.toThrow("Solana's network answered 403 to getBalance.");
    expect(calls).toBe(1);
  });
});
