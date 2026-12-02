import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { HDNodeWallet, computeAddress, getAddress } from "ethers";
import type { AppConfig, CashbackConfig, Network } from "./config.js";
import { errorMessage } from "./errors.js";
import { fmtSats, fmtUsd } from "./units.js";
import { EVM_CHAINS } from "./wallet/evm-chains.js";
import { EvmUsdt, RpcError, keySigner, unitsToNumber } from "./wallet/evm.js";
import { marketPrices } from "./wallet/market.js";
import { SWAP_VENUES, swapToken } from "./wallet/swap-pairs.js";
import type { IncomingPayment, WalletProvider } from "./wallet/types.js";

/**
 * Cashback on deposits. A wallet's deposit of $1 or more earns 1 cent of USDT
 * on Celo, at most once every 24 hours per wallet and $5 a day across every
 * wallet (BITDRUM_CASHBACK_*). It's paid from Bitdrum's own cashback wallet,
 * which the server spends from without asking anyone. So that wallet should
 * hold little, and every payment is capped here, in amount and in number.
 *
 * Deposits are found while a wallet is open: Lightning, Spark and on-chain
 * Bitcoin through the wallet itself, and tokens on Celo and BNB Smart Chain by
 * searching their transfer logs. A deposit earns cashback when Bitdrum sees it
 * within a day of it arriving. These aren't deposits: conversions between the
 * wallet's own balances, anything arriving in the wallet's own transactions
 * (swap proceeds), refunds from senders Bitdrum knows (bill refunds among
 * them), and cashback itself.
 *
 * One SQLite ledger serves the whole server, because the daily limit spans
 * every wallet. It keeps amounts and transaction hashes, never addresses.
 */

/** A wallet is checked at most this often. */
const CHECK_EVERY_SECS = 60;
/** A deposit must be seen within this long of arriving. */
const LOOKBACK_SECS = 86_400;
/** The most one cashback's network fee may cost, in USDT. A USDT transfer on Celo cost about 0.0015 when measured. */
const MAX_FEE_USDT = 0.005;
/** After the cashback wallet runs out, paying is tried again this much later. */
const PAUSE_SECS = 30 * 60;
const SETTLE_EVERY_MS = 60_000;
/** A reservation with nothing signed for it this long after is dropped: the process stopped before paying. */
const UNSIGNED_AFTER_SECS = 600;
/** The narrowest search, in blocks, before a node's refusal is given up on. */
const MIN_RANGE = 50;
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
/** Worth a dollar each. Other tokens are valued at the independent market price. */
const DOLLARS = new Set(["USDT", "USDC", "USAT"]);
/** Refunds from these aren't deposits. Paycrest's Gateway on BNB Smart Chain, per its docs (read 2026-11-23). */
const NOT_DEPOSITS: Readonly<Record<string, readonly string[]>> = { bsc: ["0x1FA0EE7F9410F6fa49B7AD5Da72Cf01647090028"] };

/**
 * Cashback from the server's settings, or undefined (with a warning when
 * something was set wrong). On when BITDRUM_CASHBACK_KEY holds the cashback
 * wallet's private key, or BITDRUM_CASHBACK_SEED its recovery phrase. With
 * BITDRUM_CASHBACK_ADDRESS, that key must open exactly that address. A bad
 * setting leaves cashback off and the server running, and no key is ever
 * repeated in a message. The defaults are the user's choice of 2026-11-25:
 * 1 cent per deposit of $1 or more, once a day per wallet, $5 a day in all.
 */
export function cashbackSetting(env: NodeJS.ProcessEnv, network: Network, chains: readonly string[], warn: (msg: string) => void): CashbackConfig | undefined {
  const rawKey = env.BITDRUM_CASHBACK_KEY?.trim();
  const phrase = env.BITDRUM_CASHBACK_SEED?.trim();
  if (!rawKey && !phrase) return undefined;
  const off = (why: string): undefined => {
    warn(`Cashback is off: ${why}`);
    return undefined;
  };
  if (rawKey && phrase) return off("set BITDRUM_CASHBACK_KEY or BITDRUM_CASHBACK_SEED, not both.");
  if (network !== "mainnet") return off("it pays real USDT, so it runs on mainnet only.");
  if (!chains.includes("celo")) return off("it's paid in USDT on Celo: add celo to BITDRUM_EVM_CHAINS.");

  let key: CashbackConfig["key"];
  let address: string;
  if (rawKey) {
    const hex = rawKey.replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) return off("BITDRUM_CASHBACK_KEY isn't a private key: it should be 64 hexadecimal characters, with or without 0x.");
    key = { type: "privateKey", privateKey: `0x${hex.toLowerCase()}` };
    try {
      address = computeAddress(key.privateKey);
    } catch {
      return off("BITDRUM_CASHBACK_KEY isn't a valid private key.");
    }
  } else {
    const words = phrase!.toLowerCase().split(/\s+/);
    if (![12, 15, 18, 21, 24].includes(words.length) || !validateMnemonic(words.join(" "), wordlist)) {
      return off("BITDRUM_CASHBACK_SEED isn't a valid 12 to 24 word recovery phrase.");
    }
    key = { type: "mnemonic", mnemonic: words.join(" ") };
    // The first account, m/44'/60'/0'/0/0, as the server's WDK signer derives it.
    address = HDNodeWallet.fromPhrase(key.mnemonic).address;
  }
  const expected = env.BITDRUM_CASHBACK_ADDRESS?.trim();
  if (expected) {
    let want: string;
    try {
      want = getAddress(expected.toLowerCase());
    } catch {
      return off("BITDRUM_CASHBACK_ADDRESS isn't an EVM address.");
    }
    if (want !== address) return off(`the cashback key opens ${address}, not ${want} (BITDRUM_CASHBACK_ADDRESS).`);
  }
  const amount = (name: string, fallback: number, min: number, max: number): number | undefined => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const v = Number(raw);
    return Number.isFinite(v) && v >= min && v <= max ? v : undefined;
  };
  const usd = amount("BITDRUM_CASHBACK_USD", 0.01, 0.01, 1);
  const minDepositUsd = amount("BITDRUM_CASHBACK_MIN_DEPOSIT_USD", 1, 0.01, 100_000);
  const dailyUsd = amount("BITDRUM_CASHBACK_DAILY_USD", 5, 0.01, 10_000);
  const hours = amount("BITDRUM_CASHBACK_EVERY_HOURS", 24, 1, 720);
  if (usd === undefined) return off("BITDRUM_CASHBACK_USD must be a number from 0.01 to 1.");
  if (minDepositUsd === undefined) return off("BITDRUM_CASHBACK_MIN_DEPOSIT_USD must be a number from 0.01 to 100000.");
  if (dailyUsd === undefined) return off("BITDRUM_CASHBACK_DAILY_USD must be a number from 0.01 to 10000.");
  if (hours === undefined) return off("BITDRUM_CASHBACK_EVERY_HOURS must be a number from 1 to 720.");
  return { key, address, usd, minDepositUsd, dailyUsd, everySecs: Math.round(hours * 3600) };
}

/** Where and how a chain's transfers are searched. */
export interface ScanChain {
  rpc: string;
  /** Seconds per block, to find where a time window starts. */
  blockSecs: number;
  /** Blocks one search may cover on `rpc`. */
  range: number;
}

/**
 * Measured 2026-11-25. Forno answers transfer searches over at most 5,000
 * blocks, and Celo makes a block a second. BNB Smart Chain's default node
 * (bsc-dataseed) refuses them, publicnode answered 50,000 blocks, and the
 * chain makes a block every 0.45 s.
 */
export const SCAN_CHAINS: Readonly<Record<string, ScanChain>> = {
  celo: { rpc: "https://forno.celo.org", blockSecs: 1, range: 5_000 },
  bsc: { rpc: "https://bsc-rpc.publicnode.com", blockSecs: 0.45, range: 40_000 },
};

interface Token {
  symbol: string;
  address: string;
  decimals: number;
}

/** The tokens a chain's deposits are looked for in: its swap tokens (USDT among them), and its bridged USDT. */
export function scanTokens(chain: string): Token[] {
  const venue = SWAP_VENUES[chain];
  const main = EVM_CHAINS[chain];
  // A chain's own coin (BNB) moves without a token log: what it lists is its wrapped token, which isn't a deposit.
  const tokens: Token[] = venue ? venue.tokens.filter((t) => !t.native).map((t) => ({ symbol: t.symbol, address: t.address, decimals: t.decimals })) : main ? [{ symbol: "USDT", address: main.usdt, decimals: main.decimals }] : [];
  const bridged = EVM_CHAINS[`${chain}-bridged`];
  if (bridged) tokens.push({ symbol: "USDT", address: bridged.usdt, decimals: bridged.decimals });
  return tokens;
}

export interface TransferLog {
  token: string;
  from: string;
  amount: bigint;
  block: number;
  tx: string;
  index: number;
  /** When the node says. */
  at?: number;
}

/** The chain reads deposit search needs. `rpcReader` in production; a fake chain in tests. */
export interface ChainReader {
  head(): Promise<{ number: number; timestamp: number }>;
  /** Transfers of `tokens` to `to` in blocks `fromBlock` to `toBlock`, both included. */
  transfersTo(tokens: string[], to: string, fromBlock: number, toBlock: number): Promise<TransferLog[]>;
  blockTime(block: number): Promise<number>;
  /** Who sent a transaction, or undefined if the node doesn't know it. */
  sender(tx: string): Promise<string | undefined>;
}

export function rpcReader(url: string, timeoutMs = 20_000): ChainReader {
  const host = new URL(url).host;
  let id = 0;
  const call = async (method: string, params: unknown[]): Promise<unknown> => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await res.json().catch(() => undefined)) as { result?: unknown; error?: { message?: string; code?: number } } | undefined;
    if (body?.error) throw new RpcError(body.error.message ?? `error ${body.error.code}`, body.error.code);
    if (!res.ok || !body || !("result" in body)) throw new Error(`${host} answered ${res.status} to ${method}`);
    return body.result;
  };
  const num = (v: unknown): number => {
    if (typeof v !== "string" || !/^0x[0-9a-f]+$/i.test(v)) throw new Error(`${host}: unexpected value ${JSON.stringify(v)}`);
    return Number(BigInt(v));
  };
  const hex = (n: number) => `0x${n.toString(16)}`;
  const block = async (tag: string) => {
    const b = (await call("eth_getBlockByNumber", [tag, false])) as { number?: string; timestamp?: string } | null;
    if (!b?.number || !b.timestamp) throw new Error(`${host}: no block ${tag}`);
    return { number: num(b.number), timestamp: num(b.timestamp) };
  };
  return {
    head: () => block("latest"),
    async transfersTo(tokens, to, fromBlock, toBlock) {
      const logs = (await call("eth_getLogs", [{ address: tokens, topics: [TRANSFER, null, `0x${"0".repeat(24)}${to.slice(2).toLowerCase()}`], fromBlock: hex(fromBlock), toBlock: hex(toBlock) }])) as Array<{
        address: string; topics: string[]; data: string; blockNumber: string; transactionHash: string; logIndex: string; removed?: boolean; blockTimestamp?: string;
      }>;
      if (!Array.isArray(logs)) throw new Error(`${host}: unexpected logs`);
      // A token's Transfer has three topics and its amount as data; anything else isn't one.
      return logs
        .filter((l) => !l.removed && l.topics?.length === 3 && /^0x[0-9a-f]{64}$/i.test(l.data))
        .map((l) => ({
          token: getAddress(l.address),
          from: getAddress(`0x${l.topics[1]!.slice(26)}`),
          amount: BigInt(l.data),
          block: num(l.blockNumber),
          tx: l.transactionHash,
          index: num(l.logIndex),
          ...(l.blockTimestamp ? { at: num(l.blockTimestamp) } : {}),
        }));
    },
    blockTime: async (n) => (await block(hex(n))).timestamp,
    async sender(tx) {
      const t = (await call("eth_getTransactionByHash", [tx])) as { from?: string } | null;
      return t?.from ? getAddress(t.from) : undefined;
    },
  };
}

export interface PayStatus {
  status: "pending" | "completed" | "failed";
  txHash?: string;
  /** In 18-decimal units of USDT, which pays the fee. */
  feePaid?: bigint;
}

/** Nothing left the cashback wallet. `empty`: because it holds too little USDT. */
export class NotSent extends Error {
  constructor(message: string, readonly empty = false) {
    super(message);
  }
}

/** Bitdrum's cashback wallet. `evmPayer` in production; a fake in tests. */
export interface CashbackPayer {
  readonly address: string;
  /** Pays `usd` of USDT on Celo to `to`, at most once per `key`. Throws NotSent when nothing was sent. */
  pay(key: string, to: string, usd: number): Promise<PayStatus>;
  /** Throws when it can't be told yet. */
  status(key: string): Promise<PayStatus>;
  /** Whether anything was signed under `key`. */
  has(key: string): boolean;
  /** USDT the cashback wallet holds on Celo. */
  balance(): Promise<number>;
  close(): void;
}

/** Pays through the same journaled sender as the wallets' own USDT payments: signed once, recorded, then broadcast. */
export function evmPayer(evm: EvmUsdt): CashbackPayer {
  const celo = evm.chain("celo");
  const maxFee = BigInt(Math.round(MAX_FEE_USDT * 1e6)) * 10n ** 12n;
  return {
    address: evm.address,
    async pay(key, to, usd) {
      let quote;
      try {
        // The fee comes out of the USDT, and may cost at most MAX_FEE_USDT.
        quote = await evm.quote("celo", to, usd, maxFee, "usdt");
      } catch (err) {
        throw new NotSent(errorMessage(err), /Not enough USDT/i.test(errorMessage(err)));
      }
      try {
        const s = await evm.sendOrKeep(key, quote);
        return s ? { status: s.status, ...(s.txHash ? { txHash: s.txHash } : {}) } : { status: "pending" };
      } catch (err) {
        // Refused on its first broadcast, or never signed: it can't execute.
        throw new NotSent(errorMessage(err), /insufficient/i.test(errorMessage(err)));
      }
    },
    async status(key) {
      const s = await evm.status(key);
      return { status: s.status, ...(s.txHash ? { txHash: s.txHash } : {}), ...(s.feePaid !== undefined ? { feePaid: s.feePaid } : {}) };
    },
    has: (key) => evm.has(key),
    balance: async () => unitsToNumber(await evm.rpcFor(celo).tokenBalance(celo.usdt, evm.address), celo.decimals),
    close: () => evm.close(),
  };
}

/** The independent market price of a swap token, in USDT. */
async function marketUsd(chain: string, symbol: string): Promise<number> {
  const venue = SWAP_VENUES[chain];
  const token = venue && swapToken(venue, symbol);
  const usdt = venue && swapToken(venue, "USDT");
  if (!venue || !token || !usdt) throw new Error(`no market for ${symbol} on ${chain}`);
  return (await marketPrices.rate(venue, token, usdt)).rate;
}

/** What one wallet's payment service uses. */
export interface CashbackHooks {
  /** Looks for a deposit that earns cashback, and pays it. Never throws. */
  check(wallet: WalletProvider): Promise<void>;
  view(): CashbackView;
  /** The offer, in one sentence. */
  offer(): string;
}

export interface CashbackView {
  offer: string;
  latest: { amount: string; status: "sending" | "sent" | "failed"; for_deposit: string; at: string; tx_hash: string | null } | null;
  next: string;
}

interface Row {
  id: string;
  user_id: string;
  deposit_key: string;
  deposit_via: IncomingPayment["via"];
  deposit_chain: string | null;
  deposit_asset: string;
  deposit_amount: number;
  deposit_usd: number;
  deposit_at: number;
  usd: number;
  status: "sending" | "sent" | "failed";
  tx_hash: string | null;
  fee_paid: string | null;
  error: string | null;
  created_at: number;
  settled_at: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cashbacks (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL,
  deposit_key    TEXT NOT NULL UNIQUE,
  deposit_via    TEXT NOT NULL,
  deposit_chain  TEXT,
  deposit_asset  TEXT NOT NULL,
  deposit_amount REAL NOT NULL,
  deposit_usd    REAL NOT NULL,
  deposit_at     INTEGER NOT NULL,
  usd            REAL NOT NULL,
  status         TEXT NOT NULL,
  tx_hash        TEXT,
  fee_paid       TEXT,
  error          TEXT,
  created_at     INTEGER NOT NULL,
  settled_at     INTEGER
);
CREATE INDEX IF NOT EXISTS cashbacks_user ON cashbacks(user_id, created_at);
CREATE INDEX IF NOT EXISTS cashbacks_created ON cashbacks(created_at);
CREATE TABLE IF NOT EXISTS cursors (user_id TEXT NOT NULL, chain TEXT NOT NULL, block INTEGER NOT NULL, PRIMARY KEY (user_id, chain));
`;

export interface CashbackOptions {
  rules: CashbackConfig;
  /** Holds cashback.db. */
  dataDir: string;
  payer: CashbackPayer;
  /** The chains whose transfers are searched for deposits. */
  chains: Readonly<Record<string, { scan: ScanChain; reader: ChainReader }>>;
  /** USDT per token at the market, for deposits that aren't dollars. */
  price?: (chain: string, symbol: string) => Promise<number>;
  /** Bitdrum's own wallets whose transfers aren't deposits, such as bill refunds. */
  knownSenders?: readonly string[];
  now?: () => number;
  log?: (msg: string) => void;
  settleEveryMs?: number;
}

export class CashbackProgram {
  private readonly db: Database.Database;
  private readonly lastCheck = new Map<string, number>();
  private readonly checking = new Map<string, Promise<void>>();
  private pausedUntil = 0;
  private readonly timer: NodeJS.Timeout;
  /** Deposits before this never earn cashback. */
  readonly startedAt: number;

  constructor(private readonly o: CashbackOptions) {
    fs.mkdirSync(o.dataDir, { recursive: true, mode: 0o700 });
    this.db = new Database(path.join(o.dataDir, "cashback.db"));
    this.db.pragma("journal_mode = WAL");
    this.db.exec(SCHEMA);
    const started = this.db.prepare("SELECT value FROM meta WHERE key = 'started_at'").get() as { value: string } | undefined;
    this.startedAt = started ? Number(started.value) : this.now();
    if (!started) this.db.prepare("INSERT INTO meta (key, value) VALUES ('started_at', ?)").run(String(this.startedAt));
    this.timer = setInterval(() => void this.settle().catch((err) => this.o.log?.(`cashback: ${errorMessage(err)}`)), o.settleEveryMs ?? SETTLE_EVERY_MS);
    this.timer.unref();
  }

  /** The production program: the cashback wallet from its recovery phrase, and public nodes for the chain searches. */
  static async open(config: AppConfig, log: (msg: string) => void): Promise<CashbackProgram> {
    const rules = config.cashback;
    if (!rules) throw new Error("Cashback isn't configured.");
    const dataDir = path.join(config.dataDir, "cashback");
    const evm = await EvmUsdt.connect({
      ...(rules.key.type === "privateKey" ? { signer: keySigner(rules.key.privateKey) } : { seed: { type: "mnemonic" as const, mnemonic: rules.key.mnemonic } }),
      chains: ["celo"],
      rpc: config.evmUsdt?.rpc,
      dataDir,
      log,
    });
    if (evm.address !== rules.address) {
      evm.close();
      throw new Error(`the cashback key opened ${evm.address}, not the expected ${rules.address}`);
    }
    const chains = Object.fromEntries((config.evmUsdt?.chains ?? []).filter((id) => SCAN_CHAINS[id]).map((id) => [id, { scan: SCAN_CHAINS[id]!, reader: rpcReader(SCAN_CHAINS[id]!.rpc) }]));
    const knownSenders = config.bills ? [config.bills.address] : [];
    const program = new CashbackProgram({ rules, dataDir, payer: evmPayer(evm), chains, price: marketUsd, knownSenders, log });
    log(`Cashback on: ${rules.usd} USDT on Celo per deposit of $${rules.minDepositUsd} or more, paid from ${evm.address}`);
    void program.o.payer.balance().then(
      (usdt) => log(`Cashback wallet holds ${usdt} USDT on Celo${usdt < rules.usd * 10 ? ": top it up" : ""}`),
      (err) => log(`Cashback wallet balance unreadable: ${errorMessage(err)}`),
    );
    return program;
  }

  private now(): number {
    return this.o.now ? this.o.now() : Math.floor(Date.now() / 1000);
  }

  forUser(userId: string): CashbackHooks {
    return { check: (wallet) => this.check(userId, wallet), view: () => this.view(userId), offer: () => this.offer() };
  }

  offer(): string {
    const r = this.o.rules;
    const chains = Object.keys(this.o.chains).map((id) => EVM_CHAINS[id]?.name ?? id);
    return (
      `Cashback: a deposit of ${fmtUsd(r.minDepositUsd)} or more earns ${fmtUsd(r.usd)} in USDT on Celo, paid to this wallet's EVM address, once every ${hoursText(r.everySecs)}. ` +
      `Deposits by Lightning, Spark or on-chain Bitcoin count${chains.length ? `, and token deposits on ${chains.join(" and ")}` : ""}. ` +
      "Bitdrum finds a deposit when the wallet is next open or its balance is checked, if that's within a day of it arriving."
    );
  }

  /** One check per wallet at a time, and at most one a minute. */
  check(userId: string, wallet: WalletProvider): Promise<void> {
    const running = this.checking.get(userId);
    if (running) return running;
    const now = this.now();
    if (now - (this.lastCheck.get(userId) ?? -Infinity) < CHECK_EVERY_SECS) return Promise.resolve();
    this.lastCheck.set(userId, now);
    const run = this.run(userId, wallet)
      .catch((err) => this.o.log?.(`cashback check: ${errorMessage(err)}`))
      .finally(() => this.checking.delete(userId));
    this.checking.set(userId, run);
    return run;
  }

  private async run(userId: string, wallet: WalletProvider): Promise<void> {
    if (this.now() < this.pausedUntil) return;
    const since = this.windowStart(userId);
    if (since === undefined) return;
    // Paid to the wallet's own EVM address. A wallet without one can't receive it.
    const to = await wallet.receive("evm_usdt").then((r) => getAddress(r.paymentRequest), () => undefined);
    if (!to) return;
    // The wallet's own records cost nothing to read: try them before searching chains.
    const own = wallet.receivedSince ? await wallet.receivedSince(since).catch((err) => (this.o.log?.(`cashback: reading deposits: ${errorMessage(err)}`), [])) : [];
    let deposit = own.find((d) => this.earns(d, since));
    for (const [chain, c] of Object.entries(this.o.chains)) {
      if (deposit) break;
      deposit = await this.scan(userId, chain, c, to, since).catch((err) => (this.o.log?.(`cashback: searching ${chain}: ${errorMessage(err)}`), undefined));
    }
    if (deposit) await this.pay(userId, to, deposit);
  }

  private earns(d: IncomingPayment, since: number): boolean {
    return d.at >= since && d.usd !== null && d.usd >= this.o.rules.minDepositUsd;
  }

  /**
   * Where this wallet's deposits may start counting, or undefined if it can't
   * earn now: it earned within `everySecs`, or the day's total is spent.
   */
  private windowStart(userId: string): number | undefined {
    const r = this.o.rules;
    const now = this.now();
    const last = this.lastEarned(userId);
    if (last !== undefined && now - last < r.everySecs) return undefined;
    if (this.paidSince(now - 86_400) + r.usd > r.dailyUsd + 1e-9) return undefined;
    return Math.max(this.startedAt, last === undefined ? 0 : last + r.everySecs, now - LOOKBACK_SECS);
  }

  private lastEarned(userId: string): number | undefined {
    const row = this.db.prepare("SELECT MAX(created_at) AS at FROM cashbacks WHERE user_id = ? AND status != 'failed'").get(userId) as { at: number | null };
    return row.at ?? undefined;
  }

  private paidSince(since: number): number {
    return (this.db.prepare("SELECT COALESCE(SUM(usd), 0) AS usd FROM cashbacks WHERE created_at >= ? AND status != 'failed'").get(since) as { usd: number }).usd;
  }

  /**
   * The first deposit that earns cashback on `chain` since `since`, searching
   * on from where this wallet's last search stopped. The search never moves
   * past a deposit that earns: if paying it fails, the next check finds it again.
   */
  private async scan(userId: string, chain: string, c: { scan: ScanChain; reader: ChainReader }, to: string, since: number): Promise<IncomingPayment | undefined> {
    const tokens = scanTokens(chain);
    if (tokens.length === 0) return undefined;
    const byAddress = new Map(tokens.map((t) => [t.address.toLowerCase(), t]));
    const head = await c.reader.head();
    // Where `since` falls, a little early: block times drift.
    const atSince = head.number - Math.ceil(((head.timestamp - since) / c.scan.blockSecs) * 1.1) - 10;
    const cursor = this.cursor(userId, chain);
    let from = Math.max(0, atSince, cursor === undefined ? 0 : cursor + 1);
    let range = c.scan.range;
    while (from <= head.number) {
      const until = Math.min(from + range - 1, head.number);
      let logs: TransferLog[];
      try {
        logs = await c.reader.transfersTo(tokens.map((t) => t.address), to, from, until);
      } catch (err) {
        // A node refusing the span, or the number of results (publicnode stops at 20,000), answers for a smaller one.
        if (err instanceof RpcError && range > MIN_RANGE) {
          range = Math.max(MIN_RANGE, Math.floor(range / 2));
          continue;
        }
        throw err;
      }
      for (const log of logs.sort((a, b) => a.block - b.block || a.index - b.index)) {
        const deposit = await this.evmDeposit(chain, c.reader, log, to, byAddress, since);
        if (deposit) {
          this.setCursor(userId, chain, log.block - 1);
          return deposit;
        }
      }
      this.setCursor(userId, chain, until);
      from = until + 1;
    }
    return undefined;
  }

  /** A transfer as a deposit that earns cashback, or undefined if it isn't one. */
  private async evmDeposit(chain: string, reader: ChainReader, log: TransferLog, to: string, tokens: Map<string, Token>, since: number): Promise<IncomingPayment | undefined> {
    const token = tokens.get(log.token.toLowerCase());
    if (!token || log.amount <= 0n) return undefined;
    if (log.from === this.o.payer.address || NOT_DEPOSITS[chain]?.some((a) => a.toLowerCase() === log.from.toLowerCase())) return undefined;
    if (this.o.knownSenders?.some((a) => a.toLowerCase() === log.from.toLowerCase())) return undefined;
    const amount = unitsToNumber(log.amount, token.decimals);
    const at = log.at ?? (await reader.blockTime(log.block));
    let usd: number | null = DOLLARS.has(token.symbol) ? amount : null;
    if (usd === null && this.o.price) usd = await this.o.price(chain, token.symbol).then((rate) => amount * rate, () => null);
    const deposit: IncomingPayment = { key: `evm:${chain}:${log.tx.toLowerCase()}:${log.index}`, via: "evm", chain, asset: token.symbol, amount, usd, at };
    if (!this.earns(deposit, since)) return undefined;
    // Swap proceeds, and anything else this wallet did itself, arrive in its own transactions.
    const sender = await reader.sender(log.tx);
    if (!sender || sender === to) return undefined;
    return deposit;
  }

  private cursor(userId: string, chain: string): number | undefined {
    return (this.db.prepare("SELECT block FROM cursors WHERE user_id = ? AND chain = ?").get(userId, chain) as { block: number } | undefined)?.block;
  }

  private setCursor(userId: string, chain: string, block: number): void {
    this.db.prepare("INSERT INTO cursors (user_id, chain, block) VALUES (?, ?, ?) ON CONFLICT (user_id, chain) DO UPDATE SET block = excluded.block").run(userId, chain, block);
  }

  private async pay(userId: string, to: string, d: IncomingPayment): Promise<void> {
    const id = `cb_${crypto.randomUUID()}`;
    const r = this.o.rules;
    // The limits are checked again under the write lock, which covers every wallet.
    const reserved = this.db
      .transaction(() => {
        if (this.windowStart(userId) === undefined) return false;
        return (
          this.db
            .prepare(
              `INSERT OR IGNORE INTO cashbacks (id, user_id, deposit_key, deposit_via, deposit_chain, deposit_asset, deposit_amount, deposit_usd, deposit_at, usd, status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sending', ?)`,
            )
            .run(id, userId, d.key, d.via, d.chain ?? null, d.asset, d.amount, d.usd, d.at, r.usd, this.now()).changes === 1
        );
      })
      .immediate();
    if (!reserved) return;
    try {
      this.record(id, await this.o.payer.pay(id, to, r.usd));
      this.o.log?.(`cashback ${id}: ${r.usd} USDT for a deposit by ${d.via}${d.chain ? ` on ${d.chain}` : ""}`);
    } catch (err) {
      if (!(err instanceof NotSent)) {
        // It may be out: it stays "sending" and the next settle asks the chain.
        this.o.log?.(`cashback ${id}: ${errorMessage(err)}`);
        return;
      }
      // Nothing left the cashback wallet: free the place, so the deposit earns once paying works again.
      this.db.prepare("DELETE FROM cashbacks WHERE id = ? AND status = 'sending'").run(id);
      if (err.empty) {
        this.pausedUntil = this.now() + PAUSE_SECS;
        this.o.log?.(`cashback paused: the cashback wallet ${this.o.payer.address} holds too little USDT on Celo. Top it up.`);
      } else {
        this.o.log?.(`cashback ${id} not sent: ${err.message}`);
      }
    }
  }

  private record(id: string, s: PayStatus): void {
    if (s.status === "pending") {
      if (s.txHash) this.db.prepare("UPDATE cashbacks SET tx_hash = ? WHERE id = ? AND status = 'sending'").run(s.txHash, id);
      return;
    }
    this.db
      .prepare("UPDATE cashbacks SET status = ?, tx_hash = COALESCE(?, tx_hash), fee_paid = ?, settled_at = ?, error = ? WHERE id = ? AND status = 'sending'")
      .run(s.status === "completed" ? "sent" : "failed", s.txHash ?? null, s.feePaid?.toString() ?? null, this.now(), s.status === "failed" ? "the transaction failed on Celo" : null, id);
  }

  /** Asks the chain about every cashback still being sent. */
  async settle(): Promise<void> {
    const rows = this.db.prepare("SELECT id, created_at FROM cashbacks WHERE status = 'sending' AND created_at <= ?").all(this.now() - 5) as Array<{ id: string; created_at: number }>;
    for (const row of rows) {
      if (!this.o.payer.has(row.id)) {
        // Reserved, but the process stopped before anything was signed: free the place.
        if (this.now() - row.created_at > UNSIGNED_AFTER_SECS) this.db.prepare("DELETE FROM cashbacks WHERE id = ? AND status = 'sending'").run(row.id);
        continue;
      }
      try {
        this.record(row.id, await this.o.payer.status(row.id));
      } catch (err) {
        this.o.log?.(`cashback ${row.id}: ${errorMessage(err)}`);
      }
    }
  }

  view(userId: string): CashbackView {
    const r = this.o.rules;
    const now = this.now();
    const latest = this.db.prepare("SELECT * FROM cashbacks WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").get(userId) as Row | undefined;
    const last = this.lastEarned(userId);
    const next =
      last !== undefined && now - last < r.everySecs
        ? `The next deposit of ${fmtUsd(r.minDepositUsd)} or more from ${new Date((last + r.everySecs) * 1000).toISOString()} earns another ${fmtUsd(r.usd)}.`
        : now < this.pausedUntil || this.paidSince(now - 86_400) + r.usd > r.dailyUsd + 1e-9
          ? "Cashback is paused for now."
          : `The next deposit of ${fmtUsd(r.minDepositUsd)} or more earns ${fmtUsd(r.usd)}.`;
    return {
      offer: this.offer(),
      latest: latest
        ? { amount: `${latest.usd} USDT on Celo`, status: latest.status, for_deposit: depositText(latest), at: new Date(latest.created_at * 1000).toISOString(), tx_hash: latest.tx_hash }
        : null,
      next,
    };
  }

  /** For the totals page: what was paid, and what the cashback wallet still holds. Counts only. */
  async totals() {
    const now = this.now();
    const paid = (since: number) => this.db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(usd), 0) AS usd FROM cashbacks WHERE status = 'sent' AND created_at >= ?").get(since) as { count: number; usd: number };
    const count = (status: string) => (this.db.prepare("SELECT COUNT(*) AS n FROM cashbacks WHERE status = ?").get(status) as { n: number }).n;
    return {
      wallet: this.o.payer.address,
      wallet_usdt: await this.o.payer.balance().catch(() => null),
      paused: now < this.pausedUntil,
      rules: { usd: this.o.rules.usd, min_deposit_usd: this.o.rules.minDepositUsd, daily_usd: this.o.rules.dailyUsd, every_hours: this.o.rules.everySecs / 3600 },
      paid_24h: paid(now - 86_400),
      paid_7d: paid(now - 7 * 86_400),
      paid_all: paid(0),
      sending: count("sending"),
      failed: count("failed"),
    };
  }

  stop(): void {
    clearInterval(this.timer);
    this.o.payer.close();
    this.db.close();
  }
}

function hoursText(secs: number): string {
  const h = secs / 3600;
  return h === 24 ? "24 hours" : h % 24 === 0 ? `${h / 24} days` : `${h} hours`;
}

function depositText(r: Row): string {
  if (r.deposit_asset === "sats") return `${fmtSats(r.deposit_amount)} by ${r.deposit_via === "bitcoin" ? "on-chain Bitcoin" : r.deposit_via === "lightning" ? "Lightning" : "Spark"}`;
  if (r.deposit_asset === "USDB") return `${fmtUsd(r.deposit_amount)} of Bitcoin USD`;
  return `${Number(r.deposit_amount.toPrecision(6))} ${r.deposit_asset} on ${EVM_CHAINS[r.deposit_chain ?? ""]?.name ?? r.deposit_chain}`;
}
