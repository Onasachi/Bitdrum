/**
 * Agent IDs against a local fork of Celo mainnet: Celo's real ERC-8004
 * registry, Remesso's real executor and USDT, Bitdrum's own signer and
 * journal, and remesso-sdk's checks. Nothing here costs anything.
 *
 *   anvil --fork-url https://forno.celo.org --port 8546
 *   BITDRUM_FORK_RPC=http://127.0.0.1:8546 npx vitest run test/agent-ids.fork.test.ts
 *
 * Skipped without BITDRUM_FORK_RPC. Refuses anything but a local anvil.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Interface, Wallet, getAddress } from "ethers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApprovalCodes } from "../src/approvals.js";
import { Store } from "../src/db/index.js";
import type { Prompt } from "../src/passkey/bridge.js";
import { PaymentService } from "../src/payments.js";
import { EVM_CHAINS } from "../src/wallet/evm-chains.js";
import { EvmUsdt, keySigner } from "../src/wallet/evm.js";
import { FakeWallet } from "../src/wallet/fake.js";
import { WithEvmUsdt } from "../src/wallet/with-evm.js";

const FORK = process.env.BITDRUM_FORK_RPC;
const USDT = getAddress(EVM_CHAINS.celo!.usdt);
/** Holds USDT on mainnet: impersonated on the fork to fund the test wallets. */
const POOL = "0x6519d56eb0a69fc0338657784c783b169b8f7d32";
const ERC20 = new Interface(["function transfer(address to, uint256 amount) returns (bool)", "function balanceOf(address) view returns (uint256)"]);

async function rpc<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
  const r = await fetch(FORK!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = (await r.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}
const usdtOf = async (who: string) => BigInt(await rpc<string>("eth_call", [{ to: USDT, data: ERC20.encodeFunctionData("balanceOf", [who]) }, "latest"]));

/** Remesso's request API, faked: a fork's schedule ids mean nothing to the real one. */
const quietApi = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ payment: { state: "scheduled" } }) });

const dirs: string[] = [];
type View = Record<string, any>;

async function bitdrumWallet(usdt: bigint) {
  const key = Wallet.createRandom();
  await rpc("anvil_setBalance", [key.address, "0x8AC7230489E80000"]); // 10 CELO
  if (usdt > 0n) {
    await rpc("anvil_impersonateAccount", [POOL]);
    await rpc("anvil_setBalance", [POOL, "0x8AC7230489E80000"]);
    await rpc("eth_sendTransaction", [{ from: POOL, to: USDT, data: ERC20.encodeFunctionData("transfer", [key.address, usdt]) }]);
    await rpc("anvil_stopImpersonatingAccount", [POOL]);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-ids-"));
  dirs.push(dir);
  const evm = await EvmUsdt.connect({ signer: keySigner(key.privateKey), chains: ["celo"], rpc: { celo: FORK! }, dataDir: dir });
  const wallet = new WithEvmUsdt(new FakeWallet({ balanceSats: 0, btcUsdRate: 100_000 }), evm, async () => ({}));
  const store = new Store(path.join(dir, "w.db"));
  const prompts: Prompt[] = [];
  const svc = new PaymentService({
    store, wallet: async () => wallet, approvalMode: "passkey", quoteTtlSecs: 300, codes: new ApprovalCodes(600), channels: [], autoApprove: true,
    passkey: { approve: async (p: Prompt) => void prompts.push(p) } as never,
    remesso: () => true, remessoFetch: quietApi as never, remessoRetryMs: 500,
  });
  return { address: getAddress(key.address), svc, store, prompts };
}

describe.skipIf(!FORK)("agent IDs on a Celo fork", () => {
  let a: Awaited<ReturnType<typeof bitdrumWallet>>;
  let b: Awaited<ReturnType<typeof bitdrumWallet>>;
  let c: Awaited<ReturnType<typeof bitdrumWallet>>;
  let idA: string, idB: string, idC: string;

  beforeAll(async () => {
    expect(Number(await rpc<string>("eth_chainId"))).toBe(42220);
    expect((await rpc<string>("web3_clientVersion")).toLowerCase()).toContain("anvil");
    await rpc("evm_setAutomine", [true]);
    a = await bitdrumWallet(20_000_000n);
    b = await bitdrumWallet(0n);
    c = await bitdrumWallet(0n);
  }, 120_000);
  afterAll(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("registers an agent ID once, keyed by wallet, and never registers again", async () => {
    const q = (await a.svc.quoteAgentId({ name: "Alice's Bitdrum agent", description: "Buys data" })) as View;
    expect(q).toMatchObject({ status: "quoted", accepts: "USDT", paid_at: a.address, needs_human_approval: true });
    expect(q.network_fee).toMatch(/CELO/);
    const done = (await a.svc.registerAgentId(q.quote_id)) as View;
    expect(done.status).toBe("registered");
    idA = done.agent_id;
    expect(BigInt(idA)).toBeGreaterThan(0n);
    expect(done.receipt).toContain(`Agent ID`);
    expect(a.prompts[0]!.title).toBe("Get an agent ID?");
    // Saved under the wallet.
    expect(a.store.agentIdOf(a.address)!.agent_id).toBe(idA);

    // Quoting again returns the same ID and quotes nothing; the old quote can't mint another.
    const again = (await a.svc.quoteAgentId({ name: "Another" })) as View;
    expect(again.agent_id).toBe(idA);
    expect(again.note).toMatch(/already has agent ID/);
    expect(((await a.svc.registerAgentId(q.quote_id)) as View).agent_id).toBe(idA);
    expect(a.prompts).toHaveLength(1);

    idB = ((await b.svc.registerAgentId(((await b.svc.quoteAgentId({ name: "Bob's data agent" })) as View).quote_id)) as View).agent_id;
    idC = ((await c.svc.registerAgentId(((await c.svc.quoteAgentId({ name: "Carol takes USDC", accepts: ["USDC"] })) as View).quote_id)) as View).agent_id;
    expect(BigInt(idB)).toBe(BigInt(idA) + 1n);
    expect(BigInt(idC)).toBe(BigInt(idA) + 2n);
  }, 120_000);

  it("pays an agent by ID from its own ID, once, however often it's retried", async () => {
    const before = await usdtOf(b.address);
    const q = (await a.svc.quoteAgentPayment({ to: idB, amount: 2 })) as View;
    expect(q.to_agent).toMatchObject({ agent_id: idB, registered_wallet: b.address, accepts: ["USDT"] });
    expect(q.from_agent).toMatchObject({ agent_id: idA, wallet: a.address });
    const paid = (await a.svc.sendAgentPayment(q.payment_id)) as View;
    expect(paid.status).toBe("paid");
    expect(paid.to_agent_id).toBe(idB);
    expect(paid.from_agent_id).toBe(idA);
    expect(paid.receipt).toContain("To agent ID");
    expect(await usdtOf(b.address) - before).toBe(2_000_000n);
    const rows = Object.fromEntries((a.prompts.at(-1)!.rows ?? []).map((r) => [r.label, r.value]));
    expect(rows["To agent ID"]).toContain(idB);
    expect(rows.From).toBe(`your agent ID ${idA}`);

    // The same approved payment again: nothing more is paid.
    const retry = (await a.svc.sendAgentPayment(q.payment_id)) as View;
    expect(retry.note).toMatch(/already started/);
    expect(await usdtOf(b.address) - before).toBe(2_000_000n);

    // Bob proves it came from Alice's ID, once; it doesn't prove a payment from Carol's ID.
    const tx = a.store.getRemessoSchedule(q.payment_id)!.run_tx!;
    await expect(b.svc.verifyAgentPayment({ txHash: tx, from: idC, amount: 2, finality: "included" })).rejects.toThrow(/refused this|came from/);
    const proof = (await b.svc.verifyAgentPayment({ txHash: tx, from: idA, amount: 2, finality: "included" })) as View;
    expect(proof).toMatchObject({ verified: true, from_agent: { agent_id: idA, wallet: a.address }, to_agent: { agent_id: idB, wallet: b.address }, amount: "2 USDT" });
    await expect(b.svc.verifyAgentPayment({ txHash: tx, from: idA, amount: 2, finality: "included" })).rejects.toThrow(/already confirmed/);
    // The wrong amount proves nothing.
    await expect(c.svc.verifyAgentPayment({ txHash: tx, from: idA, to: idB, amount: 3, finality: "included" })).rejects.toThrow();
  }, 180_000);

  it("refuses paying as someone else's ID, an agent that doesn't take USDT, and its own ID", async () => {
    await expect(a.svc.quoteAgentPayment({ to: idB, amount: 1, from: idC })).rejects.toThrow(/registered wallet is/);
    await expect(a.svc.quoteAgentPayment({ to: idC, amount: 1 })).rejects.toThrow(/doesn't accept USDT/);
    await expect(a.svc.quoteAgentPayment({ to: idA, amount: 1 })).rejects.toThrow(/can't pay itself/);
    await expect(a.svc.quoteAgentPayment({ to: "999999999", amount: 1 })).rejects.toThrow(/can't be paid/);
  }, 60_000);
});
