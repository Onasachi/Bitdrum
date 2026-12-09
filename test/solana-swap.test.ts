import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base58, base64 } from "@scure/base";
import { ApprovalCodes } from "../src/approvals.js";
import { Store } from "../src/db/index.js";
import { UserError } from "../src/errors.js";
import type { Prompt } from "../src/passkey/bridge.js";
import { PaymentService } from "../src/payments.js";
import type { GeckoCandidate, GeckoToken, SolanaTokenData } from "../src/solana/coingecko.js";
import type { JupiterQuote } from "../src/solana/jupiter.js";
import { solanaKey } from "../src/solana/keys.js";
import type { LandedTransaction, MintAccount, Simulation, SolanaChain, TokenBalance } from "../src/solana/rpc.js";
import { SolanaSwaps } from "../src/solana/swap.js";
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM, WSOL_MINT, associatedTokenAddress, parseTransaction, signTransaction, transactionId } from "../src/solana/tx.js";
import { WithSolana } from "../src/solana/with-solana.js";
import { FakeWallet } from "../src/wallet/fake.js";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const KEY = solanaKey(sha256(new TextEncoder().encode("bitdrum solana test fixture key")));
const ME = KEY.address;
const RENT = 1_488_440n;
const fixture = JSON.parse(readFileSync(new URL("./fixtures/solana/jupiter-usdc-to-bonk-shared.json", import.meta.url), "utf8")) as {
  owner: string;
  inAmount: string;
  outAmount: string;
  slippageBps: number;
  swapTransaction: string;
  /** The transaction's lookup tables as they were on-chain, up to the last entry it uses. */
  lookupTables: Record<string, string[]>;
};
const QUOTED = BigInt(fixture.outAmount);
// BONK's price that makes the fixture's quote exactly CoinGecko's market rate for 2 USDC.
const BONK_USD = (2 * 1e5) / Number(QUOTED);

const mintAccount = (over: Partial<MintAccount> = {}): MintAccount => ({ program: TOKEN_PROGRAM, decimals: 5, supply: 10n ** 16n, mintAuthority: null, freezeAuthority: null, ...over });

function tokenAccountData(mint: string, owner: string, amount: bigint): Uint8Array {
  const d = new Uint8Array(165);
  d.set(base58.decode(mint), 0);
  d.set(base58.decode(owner), 32);
  new DataView(d.buffer).setBigUint64(64, amount, true);
  d[108] = 1;
  return d;
}

/** A chain with one wallet: its SOL and token balances, and what the next swap does to them. */
class FakeChain implements SolanaChain {
  lamports = 50_000_000n;
  tokens = new Map<string, bigint>();
  mints = new Map<string, MintAccount>([
    [USDC, mintAccount({ decimals: 6, mintAuthority: "BJE5MMbqXjVwjAF7oxwPYXnTXDyspzZyt4vwenNw5ruG", freezeAuthority: "7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar" })],
    [BONK, mintAccount()],
    [WSOL_MINT, mintAccount({ decimals: 9 })],
    [USDT, mintAccount({ decimals: 6 })],
  ]);
  /** What the swap does: token deltas by mint, SOL delta, its fee. */
  effect = { tokens: new Map<string, bigint>([[USDC, -2_000_000n], [BONK, QUOTED]]), sol: -(5_000n + 20_000n + RENT), fee: 25_000n };
  /** Replaces what simulating shows, to test the check of it. */
  simulated?: (after: Map<string, bigint>) => void;
  simulateErr: unknown = null;
  sent: Uint8Array[] = [];
  height = 100;
  landsAs: "confirmed" | "never" = "confirmed";
  /** Lookup tables, by address, as the chain holds them. */
  tables = new Map(Object.entries(fixture.lookupTables).map(([k, v]) => [k, [...v]]));
  private landedSnapshot?: LandedTransaction;

  private mintOf(address: string): string | undefined {
    for (const m of this.mints.keys()) if (associatedTokenAddress(ME, m) === address) return m;
    return undefined;
  }

  async balance(address: string) {
    return address === ME ? this.lamports : 0n;
  }
  async tokenBalances(owner: string): Promise<TokenBalance[]> {
    if (owner !== ME) return [];
    return [...this.tokens].map(([mint, amount]) => ({ account: associatedTokenAddress(ME, mint), mint, amount, decimals: this.mints.get(mint)?.decimals ?? 0, program: TOKEN_PROGRAM }));
  }
  async account(address: string) {
    const table = this.tables.get(address);
    if (table) {
      const data = new Uint8Array(56 + 32 * table.length);
      table.forEach((a, i) => data.set(base58.decode(a), 56 + 32 * i));
      return { owner: "AddressLookupTab1e1111111111111111111111111", lamports: RENT, data };
    }
    const mint = this.mintOf(address);
    if (!mint || !this.tokens.has(mint)) return undefined;
    return { owner: TOKEN_PROGRAM, lamports: RENT, data: tokenAccountData(mint, ME, this.tokens.get(mint)!) };
  }
  async exist(addresses: string[]) {
    return addresses.map((a) => {
      const mint = this.mintOf(a);
      return mint !== undefined && this.tokens.has(mint);
    });
  }
  async mint(address: string) {
    return this.mints.get(address);
  }
  async rentExempt(size: number) {
    return size === 0 ? 650_240n : RENT;
  }
  async blockHeight() {
    return this.height;
  }
  async latestBlockhash() {
    return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: this.height + 150 };
  }
  async send(tx: Uint8Array) {
    this.sent.push(tx);
    if (this.landsAs === "confirmed" && !this.landedSnapshot) {
      const before = new Map(this.tokens);
      const solBefore = this.lamports;
      for (const [m, d] of this.effect.tokens) this.tokens.set(m, (this.tokens.get(m) ?? 0n) + d);
      this.lamports += this.effect.sol;
      this.landedSnapshot = { err: null, fee: this.effect.fee, solBefore, solAfter: this.lamports, tokensBefore: before, tokensAfter: new Map(this.tokens) };
    }
    return transactionId(tx);
  }
  async statuses(signatures: string[]) {
    return signatures.map(() => (this.landedSnapshot ? { confirmationStatus: "confirmed" as const, err: null, slot: 1 } : null));
  }
  async simulate(tx: Uint8Array, addresses: string[]): Promise<Simulation> {
    const after = new Map(this.tokens);
    for (const [m, d] of this.effect.tokens) after.set(m, (after.get(m) ?? 0n) + d);
    this.simulated?.(after);
    return {
      err: this.simulateErr,
      logs: [],
      accounts: addresses.map((a, i) => {
        if (i === 0) return { lamports: this.lamports + this.effect.sol, owner: "11111111111111111111111111111111", data: new Uint8Array() };
        const mint = this.mintOf(a)!;
        return after.has(mint) ? { lamports: RENT, owner: TOKEN_PROGRAM, data: tokenAccountData(mint, ME, after.get(mint)!) } : null;
      }),
    };
  }
  async landed(): Promise<LandedTransaction | undefined> {
    return this.landedSnapshot;
  }
}

const bonkMarket = (over: Partial<GeckoToken> = {}): GeckoToken => ({
  mint: BONK,
  name: "Bonk",
  symbol: "Bonk",
  decimals: 5,
  coinId: "bonk",
  priceUsd: BONK_USD,
  liquidityUsd: 1_320_000,
  volume24hUsd: 820_000,
  topPools: [{ address: "5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9", name: "Bonk / SOL", dex: "orca", liquidityUsd: 197_000 }],
  mintAuthority: "no",
  freezeAuthority: "no",
  honeypot: "unknown",
  gtScore: 60,
  holders: { count: 1_021_000, top10Pct: 40.6 },
  ...over,
});

class FakeGecko implements SolanaTokenData {
  readonly source = "CoinGecko API";
  usd: Record<string, number> = { [USDC]: 1, [BONK]: BONK_USD, [WSOL_MINT]: 66.9 };
  market = new Map<string, GeckoToken>([
    [BONK, bonkMarket()],
    [USDC, { ...bonkMarket(), mint: USDC, name: "USD Coin", symbol: "USDC", decimals: 6, coinId: "usd-coin", priceUsd: 1, liquidityUsd: 500_000_000, mintAuthority: "yes", freezeAuthority: "yes" }],
  ]);
  async prices(mints: string[]) {
    return Object.fromEntries(mints.filter((m) => this.usd[m] !== undefined).map((m) => [m, this.usd[m]!]));
  }
  async token(mint: string) {
    return this.market.get(mint);
  }
  found: GeckoCandidate[] = [
    { mint: BONK, name: "Bonk", symbol: "Bonk", coinId: "bonk", liquidityUsd: 1_320_000 },
    { mint: "3kEZXGUiFDQf3hpNbAJ3XnqUhB43nL6Js4vCTGn6vQ4N", name: "Bonk copy", symbol: "BONK", liquidityUsd: 2_000 },
  ];
  async search(): Promise<GeckoCandidate[]> {
    return this.found;
  }
}

/** Jupiter answering with the fixture's quote and transaction, or a different transaction to test the check. */
class FakeJupiter {
  outAmount = QUOTED;
  tx = base64.decode(fixture.swapTransaction);
  quotes = 0;
  async quote(input: { inputMint: string; outputMint: string; amount: bigint; slippageBps: number }): Promise<JupiterQuote> {
    this.quotes++;
    return { inputMint: input.inputMint, outputMint: input.outputMint, inAmount: input.amount, outAmount: this.outAmount, otherAmountThreshold: (this.outAmount * 9_950n) / 10_000n, slippageBps: input.slippageBps, priceImpactPct: 0, venues: ["Raydium CLMM", "BisonFi"], raw: {} };
  }
  async swapTransaction() {
    return { transaction: this.tx, lastValidBlockHeight: 1_000 };
  }
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(o: { decline?: boolean } = {}) {
  const chain = new FakeChain();
  chain.tokens.set(USDC, 10_000_000n);
  const gecko = new FakeGecko();
  const jupiter = new FakeJupiter();
  const swaps = new SolanaSwaps({ signer: { address: ME, sign: async (tx) => signTransaction(tx, KEY) }, rpc: chain, jupiter, gecko, pollMs: 1 });
  const wallet = new WithSolana(new FakeWallet({ balanceSats: 0, btcUsdRate: 100_000 }), swaps, () => {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-solana-"));
  dirs.push(dir);
  const store = new Store(path.join(dir, "solana.db"));
  const prompts: Prompt[] = [];
  const svc = new PaymentService({
    store,
    wallet: async () => wallet,
    approvalMode: "passkey",
    quoteTtlSecs: 300,
    codes: new ApprovalCodes(600),
    channels: [],
    autoApprove: true,
    passkey: {
      approve: async (p) => {
        prompts.push(p);
        if (o.decline) throw new UserError("The human declined.");
      },
    },
  });
  return { chain, gecko, jupiter, swaps, wallet, store, svc, prompts };
}

type Quoted = { swap_id: string; status: string; market_rate: string; you_get_at_least: string; token_check: { verdict: string } };

describe("swaps on Solana", () => {
  it("quotes against CoinGecko's market price, and swaps only once the human approves", async () => {
    const s = setup();
    const q = (await s.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })) as unknown as Quoted;
    expect(q.status).toBe("quoted");
    expect(q.swap_id).toMatch(/^ss_/);
    expect(q.market_rate).toMatch(/the same as CoinGecko's market price/);
    expect(q.token_check.verdict).toBe("ok");
    expect(s.chain.sent).toHaveLength(0);

    const out = (await s.svc.solanaSwap(q.swap_id)) as { status: string; received: string; transaction: string; receipt: string };
    expect(s.prompts).toHaveLength(1);
    const rows = Object.fromEntries(s.prompts[0]!.rows!.map((r) => [r.label, r.value]));
    expect(rows["You swap"]).toBe("2 USDC");
    expect(rows["Token"]).toBe(`Bonk ${BONK}`);
    expect(rows["Freeze authority"]).toBe("none");
    expect(rows["Liquidity"]).toBe("$1.32M in its pools");
    expect(rows["Top 10 holders"]).toBe("own 40.6%");
    expect(rows["Network"]).toBe("Solana");
    expect(rows["New account"]).toMatch(/0\.00148844 SOL once/);

    expect(out.status).toBe("completed");
    expect(out.received).toBe("1,001,800 Bonk");
    expect(out.transaction).toMatch(/^https:\/\/solscan\.io\/tx\//);
    expect(out.receipt).toMatch(/Bitdrum Solana swap receipt/);
    expect(out.receipt).toMatch(/Market rate .*at CoinGecko's prices/);
    // What went out is Jupiter's transaction with this wallet's signature, and only that.
    expect(s.chain.sent.length).toBeGreaterThan(0);
    const sent = parseTransaction(s.chain.sent[0]!);
    expect(ed25519.verify(sent.signatures[0]!, sent.messageBytes, KEY.publicKey)).toBe(true);
    const receipt = s.svc.receipt(q.swap_id) as { sold: string; bought: string };
    expect(receipt.sold).toBe("2 USDC");
    expect(receipt.bought).toBe("1,001,800 Bonk");
  });

  it("names what a wallet must send first, and quotes nothing to approve", async () => {
    const s = setup();
    s.chain.lamports = 0n;
    s.chain.tokens.clear();
    const q = (await s.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })) as { can_swap_now: boolean; needs: string[]; send_to: string };
    expect(q.can_swap_now).toBe(false);
    expect(q.send_to).toBe(ME);
    expect(q.needs[0]).toBe("2 USDC more");
    // The fee, rent for the new BONK account, and what keeps the wallet open.
    expect(q.needs[1]).toMatch(/^0\.00224368 SOL more for the network fee/);
  });

  it("refuses a price more than 2% under CoinGecko's market price", async () => {
    const s = setup();
    s.jupiter.outAmount = (QUOTED * 97n) / 100n;
    await expect(s.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })).rejects.toThrow(/pays 3\.0% less than CoinGecko's market price.*Nothing was swapped/);
  });

  it("refuses to buy a token whose issuer can freeze it, a honeypot, a thin one or a Token-2022 one", async () => {
    const freeze = setup();
    freeze.chain.mints.set(BONK, mintAccount({ freezeAuthority: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" }));
    await expect(freeze.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })).rejects.toThrow(/won't buy Bonk.*can freeze holders' tokens/);

    const honeypot = setup();
    honeypot.gecko.market.set(BONK, bonkMarket({ honeypot: "yes" }));
    await expect(honeypot.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })).rejects.toThrow(/honeypot/);

    const thin = setup();
    thin.gecko.market.set(BONK, bonkMarket({ liquidityUsd: 4_000 }));
    await expect(thin.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })).rejects.toThrow(/only \$4\.0K, under the \$10\.0K/);

    const t22 = setup();
    t22.chain.mints.set(BONK, mintAccount({ program: TOKEN_2022_PROGRAM }));
    await expect(t22.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })).rejects.toThrow(/Token-2022/);
  });

  it("buys USDC despite Circle's authorities, and warns about a live mint authority on other tokens", async () => {
    const s = setup();
    const check = (await s.svc.checkSolanaToken("USDC")) as { verdict: string; token: { issuer?: string } };
    expect(check.verdict).toBe("ok");
    expect(check.token.issuer).toBe("Circle");
    s.chain.mints.set(BONK, mintAccount({ mintAuthority: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" }));
    const q = (await s.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })) as { token_check: { verdict: string; warnings: string[] }; next: string };
    expect(q.token_check.verdict).toBe("caution");
    expect(q.token_check.warnings[0]).toMatch(/can still create more of it/);
    expect(q.next).toMatch(/Tell the human the token check's warnings/);
    const mixed = setup();
    mixed.gecko.market.set(BONK, bonkMarket({ mintAuthority: "yes" }));
    const c = (await mixed.svc.checkSolanaToken(BONK)) as { warnings: string[] };
    expect(c.warnings).toContain("CoinGecko's record of who controls this token differs from the chain's. Bitdrum goes by the chain.");
  });

  it("lists tokens by name so the human picks one by its mint", async () => {
    const s = setup();
    const r = (await s.svc.checkSolanaToken("bonk")) as { matches: Array<{ mint: string; liquidity_usd: number; source: string }> };
    expect(r.matches.map((m) => m.mint)).toEqual([BONK, "3kEZXGUiFDQf3hpNbAJ3XnqUhB43nL6Js4vCTGn6vQ4N"]);
    expect(r.matches[0]!.source).toBe("https://www.coingecko.com/en/coins/bonk");
  });

  it("ranks names by each token's own liquidity, listed tokens first, and flags lookalikes", async () => {
    const s = setup();
    // As CoinGecko's search answered on 2026-12-06: a fake "Bonk" whose search pools claimed $1.74M, while its own pools hold $16.59.
    const FAKE = "BonkUg9t46HnxF4erZzmnB4Ae6oEcDS4V66zqUoUhwWY";
    const SAVIOUR = "5Htub56zMdrBk5kB6kpbW6UUoiBgPVJ2EwHHt8NvZ8pd";
    s.gecko.found = [
      { mint: FAKE, name: "Bonk", symbol: "Bonk", liquidityUsd: 1_741_410 },
      { mint: BONK, name: "Bonk", symbol: "Bonk", coinId: "bonk", liquidityUsd: 678_602 },
      { mint: SAVIOUR, name: "Bonk Level Saviour", symbol: "SAVIOUR", coinId: "bonk-level-saviour-2", liquidityUsd: 155_057 },
    ];
    s.gecko.market.set(FAKE, bonkMarket({ mint: FAKE, coinId: undefined, liquidityUsd: 16.59, freezeAuthority: "yes" }));
    s.gecko.market.set(SAVIOUR, bonkMarket({ mint: SAVIOUR, name: "Bonk Level Saviour", symbol: "SAVIOUR", coinId: "bonk-level-saviour-2", liquidityUsd: 80_542 }));
    const r = (await s.svc.checkSolanaToken("bonk")) as { matches: Array<{ mint: string; liquidity_usd: number | null; listed_on_coingecko: boolean; warning?: string }> };
    expect(r.matches.map((m) => [m.mint, m.liquidity_usd, m.listed_on_coingecko])).toEqual([
      [BONK, 1_320_000, true],
      [SAVIOUR, 80_542, true],
      [FAKE, 17, false],
    ]);
    expect(r.matches[2]!.warning).toBe(`It shares its name with Bonk (${BONK.slice(0, 4)}…${BONK.slice(-4)}), which CoinGecko lists, but isn't listed itself: likely a lookalike.`);
    expect(r.matches[0]!.warning).toBeUndefined();
    expect(r.matches[1]!.warning).toBeUndefined();
  });

  it("signs nothing when Jupiter's transaction isn't the approved swap", async () => {
    const s = setup();
    // A real Jupiter transaction, but for USDC to SOL: it doesn't pay this wallet's BONK account.
    s.jupiter.tx = base64.decode((JSON.parse(readFileSync(new URL("./fixtures/solana/jupiter-usdc-to-sol.json", import.meta.url), "utf8")) as { swapTransaction: string }).swapTransaction);
    const q = (await s.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })) as unknown as Quoted;
    const out = (await s.svc.solanaSwap(q.swap_id)) as { status: string; error: string };
    expect(out.status).toBe("failed");
    expect(out.error).toMatch(/refused it: .*Nothing was signed or swapped/);
    expect(s.chain.sent).toHaveLength(0);
  });

  it("signs nothing when simulating shows less arriving than the minimum", async () => {
    const s = setup();
    s.chain.simulated = (after) => after.set(BONK, QUOTED / 2n);
    const q = (await s.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })) as unknown as Quoted;
    const out = (await s.svc.solanaSwap(q.swap_id)) as { status: string; error: string };
    expect(out.status).toBe("failed");
    expect(out.error).toMatch(/less arriving than the minimum you approved/);
    expect(s.chain.sent).toHaveLength(0);
  });

  it("signs nothing when simulating shows another token in the wallet changing", async () => {
    const s = setup();
    s.chain.tokens.set(USDT, 50_000_000n);
    // A transaction that may write to this wallet's USDT account, through one of its lookup tables.
    const lookup = parseTransaction(base64.decode(fixture.swapTransaction)).message.lookups.find((l) => l.writable.length > 0)!;
    s.chain.tables.get(lookup.table)![lookup.writable[0]!] = associatedTokenAddress(ME, USDT);
    s.chain.simulated = (after) => after.set(USDT, 0n);
    const q = (await s.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })) as unknown as Quoted;
    const out = (await s.svc.solanaSwap(q.swap_id)) as { status: string; error: string };
    expect(out.status).toBe("failed");
    expect(out.error).toMatch(/touching another token in your wallet/);
    expect(s.chain.sent).toHaveLength(0);
    // Left alone, the same swap goes through.
    const ok = setup();
    ok.chain.tokens.set(USDT, 50_000_000n);
    const q2 = (await ok.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })) as unknown as Quoted;
    expect(((await ok.svc.solanaSwap(q2.swap_id)) as { status: string }).status).toBe("completed");
  });

  it("refuses a token that calls itself USDC but isn't Circle's", async () => {
    const s = setup();
    s.gecko.market.set(BONK, bonkMarket({ symbol: "USDC", name: "USD Coin" }));
    await expect(s.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })).rejects.toThrow(/calls itself USDC but isn't Circle's USDC/);
  });

  it("holds a fresh route to the approved minimum", async () => {
    const s = setup();
    const q = (await s.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })) as unknown as Quoted;
    s.jupiter.outAmount = (QUOTED * 98n) / 100n;
    const out = (await s.svc.solanaSwap(q.swap_id)) as { status: string; error: string };
    expect(out.status).toBe("failed");
    expect(out.error).toMatch(/The price moved since the quote/);
    expect(s.chain.sent).toHaveLength(0);
  });

  it("swaps nothing when the human declines", async () => {
    const s = setup({ decline: true });
    const q = (await s.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })) as unknown as Quoted;
    await expect(s.svc.solanaSwap(q.swap_id)).rejects.toThrow(/declined/);
    expect((await s.svc.solanaSwapStatus(q.swap_id)) as { status: string }).toMatchObject({ status: "failed", error: "It wasn't approved, so your tokens didn't move." });
    expect(s.chain.sent).toHaveLength(0);
  });

  it("records a swap that never landed as failed once its blockhash expires", async () => {
    const s = setup();
    s.chain.landsAs = "never";
    s.chain.height = 2_000;
    const q = (await s.svc.quoteSolanaSwap({ sell: "USDC", buy: BONK, amount: 2 })) as unknown as Quoted;
    const out = (await s.svc.solanaSwap(q.swap_id)) as { status: string; error: string };
    expect(out.status).toBe("failed");
    expect(out.error).toMatch(/expired before it landed/);
  });

  it("shows the Solana balance and address", async () => {
    const s = setup();
    s.chain.tokens.set(BONK, 123_400_000n);
    const bal = (await s.svc.balance()) as { solana: { address: string; sol: number; tokens: Array<{ symbol: string; amount: string; usd?: number }> } };
    expect(bal.solana.address).toBe(ME);
    expect(bal.solana.sol).toBe(0.05);
    expect(bal.solana.tokens.map((t) => t.symbol)).toEqual(["USDC", "Bonk"]);
    expect(bal.solana.tokens[0]).toMatchObject({ amount: "10", usd: 10 });
    const fund = (await s.svc.fund("solana")) as { payment_request: string };
    expect(fund.payment_request).toBe(ME);
  });
});
