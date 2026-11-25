import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { HDNodeWallet, Transaction, Wallet, getAddress } from "ethers";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalCodes } from "../src/approvals.js";
import { CashbackProgram, NotSent, cashbackSetting, scanTokens, type CashbackPayer, type ChainReader, type PayStatus, type TransferLog } from "../src/cashback.js";
import type { CashbackConfig } from "../src/config.js";
import { Store } from "../src/db/index.js";
import { UserError } from "../src/errors.js";
import { PaymentService } from "../src/payments.js";
import { CIP64_TYPE, parseCip64 } from "../src/wallet/celo-tx.js";
import { EvmUsdt, RpcError, keySigner } from "../src/wallet/evm.js";
import { FakeWallet } from "../src/wallet/fake.js";
import type { FundingMethod, FundingRequest, IncomingPayment, WalletProvider } from "../src/wallet/types.js";

const RULES: CashbackConfig = { key: { type: "privateKey", privateKey: `0x${"11".repeat(32)}` }, address: "unused", usd: 0.01, minDepositUsd: 1, dailyUsd: 5, everySecs: 86_400 };
const START = 1_800_000_000;
const ME = Wallet.createRandom().address;
const EXCHANGE = Wallet.createRandom().address;
const CELO_USDT = scanTokens("celo").find((t) => t.symbol === "USDT")!.address;
const CELO_CNGN = scanTokens("celo").find((t) => t.symbol === "cNGN")!.address;
const CELO_GD = scanTokens("celo").find((t) => t.symbol === "G$")!.address;

class FakePayer implements CashbackPayer {
  readonly address = Wallet.createRandom().address;
  paid: Array<{ key: string; to: string; usd: number }> = [];
  next?: Error;
  usdt = 10;
  private readonly statuses = new Map<string, PayStatus>();

  async pay(key: string, to: string, usd: number): Promise<PayStatus> {
    const fail = this.next;
    this.next = undefined;
    if (fail) throw fail;
    this.paid.push({ key, to, usd });
    const s: PayStatus = { status: "pending", txHash: `0x${key.slice(3).replace(/-/g, "").padEnd(64, "0")}` };
    this.statuses.set(key, s);
    return s;
  }

  async status(key: string): Promise<PayStatus> {
    const s = this.statuses.get(key);
    if (!s) throw new Error("No EVM USDT payment under this id.");
    return s;
  }

  has(key: string): boolean {
    return this.statuses.has(key);
  }

  async balance(): Promise<number> {
    return this.usdt;
  }

  close(): void {}

  confirm(key: string): void {
    this.statuses.set(key, { ...this.statuses.get(key)!, status: "completed", feePaid: 1_500_000_000_000_000n });
  }
}

/** One Celo-like chain: a block a second, ending at `head` at time `clock()`. */
class FakeChain {
  head = 1_000_000;
  range = 5_000;
  logs: Array<TransferLog & { to: string }> = [];
  senders = new Map<string, string>();
  searches: Array<[number, number]> = [];

  constructor(private readonly clock: () => number) {}

  async head_() {
    return { number: this.head, timestamp: this.clock() };
  }

  async transfersTo(tokens: string[], to: string, fromBlock: number, toBlock: number): Promise<TransferLog[]> {
    if (toBlock - fromBlock + 1 > this.range) throw new RpcError(`query exceeds range (max block range ${this.range})`);
    this.searches.push([fromBlock, toBlock]);
    const wanted = new Set(tokens.map((t) => t.toLowerCase()));
    return this.logs.filter((l) => l.to === to && wanted.has(l.token.toLowerCase()) && l.block >= fromBlock && l.block <= toBlock);
  }

  async blockTime(block: number): Promise<number> {
    return this.clock() - (this.head - block);
  }

  async sender(tx: string): Promise<string | undefined> {
    return this.senders.get(tx);
  }

  /** A transfer to `to`, `ago` seconds (blocks) back, in a transaction `sender` sent. */
  transfer(o: { token: string; from: string; to: string; units: bigint; ago: number; sender?: string }): string {
    const tx = `0x${(this.logs.length + 1).toString(16).padStart(64, "0")}`;
    this.logs.push({ token: o.token, from: o.from, to: o.to, amount: o.units, block: this.head - o.ago, tx, index: 3 });
    this.senders.set(tx, o.sender ?? o.from);
    return tx;
  }
}

function deposit(over: Partial<IncomingPayment> & { at: number }): IncomingPayment {
  return { key: `spark:${Math.random().toString(16).slice(2)}`, via: "lightning", asset: "sats", amount: 2_000, usd: 2, ...over };
}

/** The wallet calls cashback makes: its EVM address and its own deposits. */
function wallet(address: string | undefined, received: IncomingPayment[] = []) {
  const w = {
    reads: 0,
    received,
    async receive(method: FundingMethod): Promise<FundingRequest> {
      if (method !== "evm_usdt" || !address) throw new UserError("The EVM USDT balance isn't enabled on this server.");
      return { method, paymentRequest: address, feeSats: 0 };
    },
    async receivedSince(since: number): Promise<IncomingPayment[]> {
      w.reads++;
      return w.received.filter((p) => p.at >= since).sort((a, b) => a.at - b.at);
    },
  };
  return w as typeof w & WalletProvider;
}

const programs: CashbackProgram[] = [];
afterEach(() => {
  for (const p of programs.splice(0)) p.stop();
});

function setup(o: { rules?: Partial<CashbackConfig>; chain?: boolean; price?: (chain: string, symbol: string) => Promise<number> } = {}) {
  const clock = { now: START };
  const payer = new FakePayer();
  const chain = new FakeChain(() => clock.now);
  const reader: ChainReader = { head: () => chain.head_(), transfersTo: (...a) => chain.transfersTo(...a), blockTime: (b) => chain.blockTime(b), sender: (t) => chain.sender(t) };
  const log: string[] = [];
  const program = new CashbackProgram({
    rules: { ...RULES, ...o.rules },
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-cashback-")),
    payer,
    chains: o.chain ? { celo: { scan: { rpc: "http://unused", blockSecs: 1, range: 5_000 }, reader } } : {},
    ...(o.price ? { price: o.price } : {}),
    now: () => clock.now,
    log: (m) => log.push(m),
    settleEveryMs: 3_600_000,
  });
  programs.push(program);
  return { program, payer, chain, clock, log };
}

describe("cashback on deposits", () => {
  it("pays 1 cent for a deposit of $1 or more, then not again for 24 hours", async () => {
    const { program, payer, clock } = setup();
    const w = wallet(ME, [deposit({ at: START + 5 })]);
    clock.now += 10;
    await program.check("u1", w);
    expect(payer.paid).toEqual([{ key: expect.stringMatching(/^cb_/), to: ME, usd: 0.01 }]);
    expect(program.view("u1")).toMatchObject({ latest: { amount: "0.01 USDT on Celo", status: "sending", for_deposit: "2,000 sats by Lightning" } });

    payer.confirm(payer.paid[0]!.key);
    clock.now += 10;
    await program.settle();
    expect(program.view("u1").latest).toMatchObject({ status: "sent", tx_hash: expect.stringMatching(/^0x/) });
    const paidAt = START + 10;

    // A bigger deposit an hour later earns nothing: once every 24 hours.
    w.received.push(deposit({ at: clock.now + 3_600, amount: 50_000, usd: 50 }));
    clock.now += 3_700;
    await program.check("u1", w);
    expect(payer.paid).toHaveLength(1);
    expect(program.view("u1").next).toBe(`The next deposit of $1.00 or more from ${new Date((paidAt + 86_400) * 1000).toISOString()} earns another $0.01.`);

    // That deposit came during the wait, so it never earns. A new one after it does.
    clock.now = paidAt + 86_400 + 100;
    await program.check("u1", w);
    expect(payer.paid).toHaveLength(1);
    w.received.push(deposit({ at: clock.now - 50, via: "spark", amount: 3_000, usd: 3 }));
    clock.now += 61;
    await program.check("u1", w);
    expect(payer.paid).toHaveLength(2);
    expect(program.view("u1").latest).toMatchObject({ for_deposit: "3,000 sats by Spark" });
  });

  it("ignores deposits under $1, unpriced ones, ones from before it started and ones seen over a day late", async () => {
    const { program, payer, clock } = setup();
    const w = wallet(ME, [
      deposit({ at: START - 60, usd: 20 }),
      deposit({ at: START + 1, amount: 900, usd: 0.9 }),
      deposit({ at: START + 2, usd: null }),
    ]);
    clock.now += 10;
    await program.check("u1", w);
    expect(payer.paid).toHaveLength(0);

    // Seen two days after it arrived.
    w.received.push(deposit({ at: clock.now + 100, usd: 5 }));
    clock.now += 100 + 2 * 86_400;
    await program.check("u1", w);
    expect(payer.paid).toHaveLength(0);
    expect(program.view("u1")).toMatchObject({ latest: null, next: "The next deposit of $1.00 or more earns $0.01." });
  });

  it("pays at most the daily total across every wallet", async () => {
    const { program, payer, clock } = setup({ rules: { dailyUsd: 0.02 } });
    clock.now += 10;
    for (const user of ["a", "b", "c"]) await program.check(user, wallet(Wallet.createRandom().address, [deposit({ at: START + 1 })]));
    expect(payer.paid).toHaveLength(2);
    expect(program.view("c")).toMatchObject({ latest: null, next: "Cashback is paused for now." });
    // A day later there's room again.
    clock.now = START + 86_400 + 20;
    await program.check("c", wallet(Wallet.createRandom().address, [deposit({ at: clock.now - 5 })]));
    expect(payer.paid).toHaveLength(3);
  });

  it("checks a wallet at most once a minute, and one check at a time", async () => {
    const { program, clock } = setup();
    const w = wallet(ME);
    clock.now += 10;
    await Promise.all([program.check("u1", w), program.check("u1", w)]);
    await program.check("u1", w);
    expect(w.reads).toBe(1);
    clock.now += 61;
    await program.check("u1", w);
    expect(w.reads).toBe(2);
  });

  it("doesn't pay a wallet with no EVM address to pay into", async () => {
    const { program, payer, clock } = setup();
    clock.now += 10;
    await program.check("u1", wallet(undefined, [deposit({ at: START + 1 })]));
    expect(payer.paid).toHaveLength(0);
  });

  it("frees the place when nothing was sent, and pauses while the cashback wallet is empty", async () => {
    const { program, payer, clock, log } = setup();
    const w = wallet(ME, [deposit({ at: START + 1 })]);
    clock.now += 10;
    payer.next = new NotSent("Not enough USDT on Celo for the payment and its network fee", true);
    await program.check("u1", w);
    expect(payer.paid).toHaveLength(0);
    expect(log.join("\n")).toContain(`the cashback wallet ${payer.address} holds too little USDT on Celo`);
    expect(program.view("u1")).toMatchObject({ latest: null, next: "Cashback is paused for now." });

    // Paused: not even tried for half an hour.
    clock.now += 120;
    await program.check("u1", w);
    expect(payer.paid).toHaveLength(0);
    clock.now += 1_800;
    await program.check("u1", w);
    expect(payer.paid).toHaveLength(1);
  });

  it("keeps an unclear send as sending, and drops a reservation nothing was signed for", async () => {
    const { program, payer, clock } = setup();
    const w = wallet(ME, [deposit({ at: START + 1 })]);
    clock.now += 10;
    payer.next = new Error("socket hang up");
    await program.check("u1", w);
    expect(program.view("u1").latest).toMatchObject({ status: "sending" });
    // Counted while it may be out.
    clock.now += 61;
    await program.check("u1", w);
    expect(payer.paid).toHaveLength(0);
    // Nothing was ever signed under it: after ten minutes the place is freed and the deposit earns.
    clock.now += 600;
    await program.settle();
    expect(program.view("u1").latest).toBeNull();
    await program.check("u1", w);
    expect(payer.paid).toHaveLength(1);
  });
});

describe("cashback on token deposits", () => {
  it("finds a USDT deposit on Celo, but not swap proceeds or cashback itself", async () => {
    const { program, payer, chain, clock } = setup({ chain: true });
    clock.now += 3_600;
    chain.head += 3_600;
    // Swap proceeds arrive in the wallet's own transaction.
    chain.transfer({ token: CELO_USDT, from: EXCHANGE, to: ME, units: 9_000_000n, ago: 500, sender: ME });
    chain.transfer({ token: CELO_USDT, from: payer.address, to: ME, units: 5_000_000n, ago: 400 });
    chain.transfer({ token: CELO_USDT, from: EXCHANGE, to: ME, units: 500_000n, ago: 300 });
    const tx = chain.transfer({ token: CELO_USDT, from: EXCHANGE, to: ME, units: 5_000_000n, ago: 200 });
    await program.check("u1", wallet(ME));
    expect(payer.paid).toHaveLength(1);
    expect(program.view("u1").latest).toMatchObject({ for_deposit: "5 USDT on Celo" });
    // Every search kept within what the node answers.
    expect(chain.searches.every(([a, b]) => b - a + 1 <= 5_000)).toBe(true);
    expect(tx).toMatch(/^0x/);
  });

  it("searches on from where the last search stopped", async () => {
    const { program, chain, clock } = setup({ chain: true });
    clock.now += 600;
    chain.head += 600;
    const w = wallet(ME);
    await program.check("u1", w);
    const first = chain.searches.length;
    expect(chain.searches[0]![1]).toBe(chain.head);
    clock.now += 120;
    chain.head += 120;
    await program.check("u1", w);
    expect(chain.searches.slice(first)).toEqual([[chain.head - 119, chain.head]]);
  });

  it("splits a long search into ranges the node answers, and stops at a deposit that earns", async () => {
    const { program, payer, chain, clock } = setup({ chain: true });
    clock.now += 20_000;
    chain.head += 20_000;
    chain.transfer({ token: CELO_USDT, from: EXCHANGE, to: ME, units: 2_000_000n, ago: 15_000 });
    await program.check("u1", wallet(ME));
    expect(payer.paid).toHaveLength(1);
    expect(chain.searches.length).toBeGreaterThan(1);
    expect(chain.searches.every(([a, b]) => b - a + 1 <= 5_000)).toBe(true);
  });

  it("searches smaller ranges when the node refuses one, and gives up on other errors", async () => {
    const { program, payer, chain, clock, log } = setup({ chain: true });
    clock.now += 8_000;
    chain.head += 8_000;
    // This node answers 1,000 blocks at most, not the 5,000 configured.
    chain.range = 1_000;
    chain.transfer({ token: CELO_USDT, from: EXCHANGE, to: ME, units: 3_000_000n, ago: 2_000 });
    await program.check("u1", wallet(ME));
    expect(payer.paid).toHaveLength(1);
    expect(chain.searches.every(([a, b]) => b - a + 1 <= 1_000)).toBe(true);

    const other = setup({ chain: true });
    other.clock.now += 600;
    other.chain.head += 600;
    other.chain.transfersTo = async () => {
      throw new Error("fetch failed");
    };
    await other.program.check("u1", wallet(ME));
    expect(other.payer.paid).toHaveLength(0);
    expect(other.log.join("\n")).toContain("cashback: searching celo: fetch failed");
    expect(log.join("\n")).not.toContain("searching celo");
  });

  it("values other tokens at the market price", async () => {
    const prices: Record<string, number> = { cNGN: 1 / 1_430, G$: 0.000114 };
    const { program, payer, chain, clock } = setup({ chain: true, price: async (_c, symbol) => prices[symbol]! });
    clock.now += 600;
    chain.head += 600;
    // 1,000 G$ is about 11 cents: too small.
    chain.transfer({ token: CELO_GD, from: EXCHANGE, to: ME, units: 1_000n * 10n ** 18n, ago: 300 });
    chain.transfer({ token: CELO_CNGN, from: EXCHANGE, to: ME, units: 2_000_000_000n, ago: 200 });
    await program.check("u1", wallet(ME));
    expect(payer.paid).toHaveLength(1);
    expect(program.view("u1").latest).toMatchObject({ for_deposit: "2000 cNGN on Celo" });
  });

  it("tells the operator what was paid, and what the cashback wallet holds", async () => {
    const { program, payer, clock } = setup();
    clock.now += 10;
    await program.check("u1", wallet(ME, [deposit({ at: START + 1 })]));
    payer.confirm(payer.paid[0]!.key);
    clock.now += 10;
    await program.settle();
    expect(await program.totals()).toMatchObject({
      wallet: payer.address,
      wallet_usdt: 10,
      paused: false,
      paid_24h: { count: 1, usd: 0.01 },
      paid_all: { count: 1, usd: 0.01 },
      sending: 0,
      failed: 0,
    });
  });
});

describe("deposits in the payment service", () => {
  class EvmFake extends FakeWallet {
    override async receive(method: FundingMethod, amountSats?: number): Promise<FundingRequest> {
      if (method === "evm_usdt") return { method, paymentRequest: ME, feeSats: 0 };
      return super.receive(method, amountSats);
    }
  }

  it("shows the offer with deposit details, and looks for a deposit on each balance check", async () => {
    const { program, payer, clock } = setup();
    const w = new EvmFake();
    w.received.push(deposit({ at: START + 1, amount: 5_000, usd: 5 }));
    clock.now += 10;
    const service = new PaymentService({
      store: new Store(":memory:"), wallet: async () => w, approvalMode: "code", quoteTtlSecs: 300, codes: new ApprovalCodes(600), channels: [], cashback: program.forUser("u1"),
    });
    expect((await service.fund("lightning", 1_000)).cashback).toMatch(/^Cashback: a deposit of \$1\.00 or more earns \$0\.01 in USDT on Celo/);
    const bal = await service.balance();
    expect(bal.cashback).toMatchObject({ offer: expect.stringContaining("once every 24 hours") });
    await program.check("u1", w);
    expect(payer.paid).toEqual([{ key: expect.any(String), to: ME, usd: 0.01 }]);
    expect((await service.balance()).cashback?.latest).toMatchObject({ status: "sending", for_deposit: "5,000 sats by Lightning" });
  });

  it("isn't mentioned when the server pays no cashback", async () => {
    const service = new PaymentService({ store: new Store(":memory:"), wallet: async () => new FakeWallet(), approvalMode: "code", quoteTtlSecs: 300, codes: new ApprovalCodes(600), channels: [] });
    expect(await service.balance()).not.toHaveProperty("cashback");
    expect(JSON.parse(JSON.stringify(await service.fund("lightning", 1_000)))).not.toHaveProperty("cashback");
  });
});

describe("Bitcoin deposits from the Breez wallet", () => {
  it("counts Lightning, Spark, on-chain and Bitcoin USD deposits, not conversions", async () => {
    const { BreezWallet } = await import("../src/wallet/breez.js");
    const USDB = "btkn1xgrvjwey5ngcagvap2dzzvsy4uk8ua9x69k82dwvt5e7ef9drm9qztux87";
    const payments = [
      { id: "ln", paymentType: "receive", status: "completed", amount: 10_000n, fees: 0n, timestamp: 100, method: "lightning", details: { type: "lightning" }, conversionDetails: { status: "completed" } },
      { id: "conv", paymentType: "receive", status: "completed", amount: 9_000_000n, fees: 0n, timestamp: 101, method: "token", details: { type: "token", metadata: { identifier: USDB, decimals: 6 }, conversionInfo: { type: "amm", status: "completed" } } },
      { id: "usdb", paymentType: "receive", status: "completed", amount: 2_500_000n, fees: 0n, timestamp: 102, method: "token", details: { type: "token", metadata: { identifier: USDB, decimals: 6 } } },
      { id: "other", paymentType: "receive", status: "completed", amount: 5n, fees: 0n, timestamp: 103, method: "token", details: { type: "token", metadata: { identifier: "btkn1other", decimals: 0 } } },
      { id: "chain", paymentType: "receive", status: "completed", amount: 50_000n, fees: 0n, timestamp: 104, method: "deposit", details: { type: "deposit", txId: "ab", vout: 0 } },
      { id: "spark", paymentType: "receive", status: "completed", amount: 3_000n, fees: 0n, timestamp: 105, method: "spark", details: { type: "spark" } },
    ];
    let asked: Record<string, unknown> | undefined;
    const sdk = {
      async listPayments(req: Record<string, unknown>) {
        asked = req;
        return { payments };
      },
      async listFiatRates() {
        return { rates: [{ coin: "USD", value: 100_000 }] };
      },
    };
    // Its constructor is private: production builds it with connect(), which needs the real SDK.
    const Ctor = BreezWallet as unknown as new (sdk: unknown, network: string) => { receivedSince(since: number): Promise<IncomingPayment[]> };
    const got = await new Ctor(sdk, "mainnet").receivedSince(90);
    expect(asked).toMatchObject({ typeFilter: ["receive"], statusFilter: ["completed"], fromTimestamp: 90 });
    expect(got).toEqual([
      { key: "spark:ln", via: "lightning", asset: "sats", amount: 10_000, usd: 10, at: 100 },
      { key: "spark:usdb", via: "spark", asset: "USDB", amount: 2.5, usd: 2.5, at: 102 },
      { key: "spark:chain", via: "bitcoin", asset: "sats", amount: 50_000, usd: 50, at: 104 },
      { key: "spark:spark", via: "spark", asset: "sats", amount: 3_000, usd: 3, at: 105 },
    ]);
  });
});

describe("cashback settings", () => {
  const read = (env: Record<string, string>, network: "mainnet" | "regtest" = "mainnet", chains = ["celo", "bsc"]) => {
    const warnings: string[] = [];
    return { setting: cashbackSetting(env, network, chains, (m) => warnings.push(m)), warnings };
  };

  it("is off, without a word, when no key is set", () => {
    expect(read({})).toEqual({ setting: undefined, warnings: [] });
  });

  it("takes a private key, with or without 0x, and checks the address it should open", () => {
    const wallet = Wallet.createRandom();
    const key = wallet.privateKey;
    expect(read({ BITDRUM_CASHBACK_KEY: key.slice(2).toUpperCase() }).setting).toEqual({
      key: { type: "privateKey", privateKey: key.toLowerCase() }, address: wallet.address, usd: 0.01, minDepositUsd: 1, dailyUsd: 5, everySecs: 86_400,
    });
    expect(read({ BITDRUM_CASHBACK_KEY: ` ${key} `, BITDRUM_CASHBACK_ADDRESS: wallet.address.toLowerCase() }).setting?.address).toBe(wallet.address);

    const other = Wallet.createRandom().address;
    const wrong = read({ BITDRUM_CASHBACK_KEY: key, BITDRUM_CASHBACK_ADDRESS: other });
    expect(wrong.setting).toBeUndefined();
    expect(wrong.warnings).toEqual([`Cashback is off: the cashback key opens ${wallet.address}, not ${other} (BITDRUM_CASHBACK_ADDRESS).`]);
    expect(wrong.warnings.join(" ")).not.toContain(key.slice(2));
  });

  it("takes a recovery phrase's first account instead", () => {
    const seed = generateMnemonic(wordlist);
    const got = read({ BITDRUM_CASHBACK_SEED: `  ${seed.toUpperCase()} `, BITDRUM_CASHBACK_DAILY_USD: "2" }).setting;
    expect(got).toEqual({ key: { type: "mnemonic", mnemonic: seed }, address: HDNodeWallet.fromPhrase(seed).address, usd: 0.01, minDepositUsd: 1, dailyUsd: 2, everySecs: 86_400 });
  });

  it("stays off with a warning for anything set wrong, and never repeats a key", () => {
    const seed = generateMnemonic(wordlist);
    const key = Wallet.createRandom().privateKey;
    const cases: Array<[Record<string, string>, string, ("mainnet" | "regtest")?, string[]?]> = [
      [{ BITDRUM_CASHBACK_KEY: key.slice(0, 40) }, "BITDRUM_CASHBACK_KEY isn't a private key: it should be 64 hexadecimal characters, with or without 0x."],
      [{ BITDRUM_CASHBACK_KEY: `0x${"0".repeat(64)}` }, "BITDRUM_CASHBACK_KEY isn't a valid private key."],
      [{ BITDRUM_CASHBACK_SEED: Array(12).fill("abandon").join(" ") }, "BITDRUM_CASHBACK_SEED isn't a valid 12 to 24 word recovery phrase."],
      [{ BITDRUM_CASHBACK_KEY: key, BITDRUM_CASHBACK_SEED: seed }, "set BITDRUM_CASHBACK_KEY or BITDRUM_CASHBACK_SEED, not both."],
      [{ BITDRUM_CASHBACK_KEY: key }, "it pays real USDT, so it runs on mainnet only.", "regtest"],
      [{ BITDRUM_CASHBACK_KEY: key }, "it's paid in USDT on Celo: add celo to BITDRUM_EVM_CHAINS.", "mainnet", ["bsc"]],
      [{ BITDRUM_CASHBACK_KEY: key, BITDRUM_CASHBACK_ADDRESS: "0x123" }, "BITDRUM_CASHBACK_ADDRESS isn't an EVM address."],
      [{ BITDRUM_CASHBACK_KEY: key, BITDRUM_CASHBACK_USD: "5" }, "BITDRUM_CASHBACK_USD must be a number from 0.01 to 1."],
    ];
    for (const [env, why, network, chains] of cases) {
      const got = read(env, network, chains);
      expect(got.setting).toBeUndefined();
      expect(got.warnings).toEqual([`Cashback is off: ${why}`]);
      for (const secret of [key, key.slice(2), seed]) expect(got.warnings[0]).not.toContain(secret);
    }
  });

  it("signs Celo transactions with a private key, from the address the setting checked", async () => {
    const wallet = Wallet.createRandom();
    const signer = keySigner(wallet.privateKey);
    expect(signer.address).toBe(wallet.address);
    const base = { chainId: 42220, nonce: 7, to: EXCHANGE, value: 0n, data: "0x1234", gasLimit: 90_000n, maxFeePerGas: 30n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n };
    const cip64 = parseCip64(await signer.signTransaction({ ...base, type: CIP64_TYPE, feeCurrency: "0x0E2A3e05bc9A16F5292A6170456A710cb89C6f72" }));
    expect(cip64).toMatchObject({ from: wallet.address, to: EXCHANGE, nonce: 7, data: "0x1234" });
    expect(Transaction.from(await signer.signTransaction({ ...base, type: 2 })).from).toBe(wallet.address);
    const evm = await EvmUsdt.connect({ signer, chains: ["celo"], dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-cashback-key-")) });
    expect(evm.address).toBe(wallet.address);
    evm.close();
  });

  it("lists every token it looks for on Celo and BNB Smart Chain, with Celo's bridged USDT", () => {
    expect(scanTokens("bsc").map((t) => t.symbol)).toEqual(["USDT", "cNGN"]);
    const celo = scanTokens("celo");
    expect(celo.filter((t) => t.symbol === "USDT").map((t) => getAddress(t.address))).toHaveLength(2);
    expect(celo.map((t) => t.symbol)).toContain("G$");
  });
});
