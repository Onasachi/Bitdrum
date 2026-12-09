import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { base58 } from "@scure/base";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalCodes } from "../src/approvals.js";
import { Store } from "../src/db/index.js";
import { UserError } from "../src/errors.js";
import type { Prompt } from "../src/passkey/bridge.js";
import { PaymentService } from "../src/payments.js";
import { solanaKey } from "../src/solana/keys.js";
import type { LandedTransaction, MintAccount, Simulation, SolanaChain, TokenBalance } from "../src/solana/rpc.js";
import { SolanaSwaps } from "../src/solana/swap.js";
import { ATA_PROGRAM, COMPUTE_BUDGET_PROGRAM, SYSTEM_PROGRAM, TOKEN_PROGRAM, WSOL_MINT, associatedTokenAddress, parseTransaction, signTransaction, transactionId } from "../src/solana/tx.js";
import { WithSolana } from "../src/solana/with-solana.js";
import { FakeWallet } from "../src/wallet/fake.js";

const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const KEY = solanaKey(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const ME = KEY.address;
const FRIEND = base58.encode(ed25519.getPublicKey(Uint8Array.from({ length: 32 }, (_, i) => 200 - i)));
const WALLET_RENT = 890_880n;
const ACCOUNT_RENT = 2_039_280n;
const SOL = 1_000_000_000n;

interface TokenAcct {
  mint: string;
  owner: string;
  amount: bigint;
}
interface State {
  lamports: Map<string, bigint>;
  tokens: Map<string, TokenAcct>;
}

const tokenData = (t: TokenAcct) => {
  const d = new Uint8Array(165);
  d.set(base58.decode(t.mint), 0);
  d.set(base58.decode(t.owner), 32);
  new DataView(d.buffer).setBigUint64(64, t.amount, true);
  d[108] = 1;
  return d;
};
const u64 = (d: Uint8Array, o: number) => new DataView(d.buffer, d.byteOffset + o, 8).getBigUint64(0, true);

/** Solana as far as sends go: it runs the System, Associated Token and Token programs' instructions it's given, as the chain would. */
class Ledger implements SolanaChain {
  state: State = { lamports: new Map([[ME, 1n * SOL]]), tokens: new Map([[associatedTokenAddress(ME, USDT), { mint: USDT, owner: ME, amount: 50_000_000n }]]) };
  mints = new Map<string, MintAccount>([
    [USDT, { program: TOKEN_PROGRAM, decimals: 6, supply: 10n ** 15n, mintAuthority: null, freezeAuthority: null }],
    [WSOL_MINT, { program: TOKEN_PROGRAM, decimals: 9, supply: 0n, mintAuthority: null, freezeAuthority: null }],
  ]);
  /** A token that takes this share of each transfer, in basis points. */
  transferFeeBps = 0n;
  fee = 5_000n;
  sent: Uint8Array[] = [];
  height = 100;
  private landedTx = new Map<string, LandedTransaction>();

  private run(tx: Uint8Array, s: State): void {
    const { message: m } = parseTransaction(tx);
    const key = (i: number) => m.staticKeys[i]!;
    const lam = (a: string) => s.lamports.get(a) ?? 0n;
    s.lamports.set(key(0), lam(key(0)) - this.fee);
    for (const ix of m.instructions) {
      const program = key(ix.programIndex);
      const acc = ix.accounts.map(key);
      if (program === COMPUTE_BUDGET_PROGRAM) continue;
      if (program === SYSTEM_PROGRAM) {
        const amount = u64(ix.data, 4);
        if (lam(acc[0]!) < amount) throw new Error("insufficient lamports");
        s.lamports.set(acc[0]!, lam(acc[0]!) - amount);
        s.lamports.set(acc[1]!, lam(acc[1]!) + amount);
      } else if (program === ATA_PROGRAM) {
        const [payer, ata, owner, mint] = acc as [string, string, string, string];
        if (ata !== associatedTokenAddress(owner, mint)) throw new Error("wrong associated account");
        if (!s.tokens.has(ata)) {
          s.lamports.set(payer, lam(payer) - ACCOUNT_RENT);
          s.tokens.set(ata, { mint, owner, amount: 0n });
        }
      } else if (program === TOKEN_PROGRAM) {
        if (ix.data[0] !== 12) throw new Error("not transferChecked");
        const [src, mint, dst, owner] = acc as [string, string, string, string];
        const amount = u64(ix.data, 1);
        if (ix.data[9] !== this.mints.get(mint)?.decimals) throw new Error("wrong decimals");
        const from = s.tokens.get(src);
        const to = s.tokens.get(dst);
        if (!from || !to || from.owner !== owner || from.mint !== mint || to.mint !== mint || from.amount < amount) throw new Error("bad transfer");
        from.amount -= amount;
        to.amount += amount - (amount * this.transferFeeBps) / 10_000n;
      } else throw new Error(`unexpected program ${program}`);
    }
  }
  private copy(): State {
    return { lamports: new Map(this.state.lamports), tokens: new Map([...this.state.tokens].map(([k, v]) => [k, { ...v }])) };
  }

  async balance(a: string) { return this.state.lamports.get(a) ?? 0n; }
  async tokenBalances(owner: string): Promise<TokenBalance[]> {
    return [...this.state.tokens].filter(([, t]) => t.owner === owner).map(([account, t]) => ({ account, mint: t.mint, amount: t.amount, decimals: this.mints.get(t.mint)!.decimals, program: TOKEN_PROGRAM }));
  }
  async account(a: string) {
    const t = this.state.tokens.get(a);
    if (t) return { owner: TOKEN_PROGRAM, lamports: ACCOUNT_RENT, data: tokenData(t) };
    if (this.state.lamports.has(a)) return { owner: SYSTEM_PROGRAM, lamports: this.state.lamports.get(a)!, data: new Uint8Array(0) };
    return undefined;
  }
  async exist(addresses: string[]) { return addresses.map((a) => this.state.tokens.has(a) || this.state.lamports.has(a)); }
  async mint(a: string) { return this.mints.get(a); }
  async rentExempt(size: number) { return size === 0 ? WALLET_RENT : ACCOUNT_RENT; }
  async blockHeight() { return this.height; }
  async latestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: this.height + 150 }; }
  async send(tx: Uint8Array) {
    const sig = transactionId(tx);
    this.sent.push(tx);
    if (!this.landedTx.has(sig)) {
      const before = this.copy();
      this.run(tx, this.state);
      const tokensOf = (s: State) => new Map([...s.tokens.values()].filter((t) => t.owner === ME).map((t) => [t.mint, t.amount]));
      this.landedTx.set(sig, { err: null, fee: this.fee, solBefore: before.lamports.get(ME) ?? 0n, solAfter: this.state.lamports.get(ME) ?? 0n, tokensBefore: tokensOf(before), tokensAfter: tokensOf(this.state) });
    }
    return sig;
  }
  async statuses(signatures: string[]) {
    return signatures.map((s) => (this.landedTx.has(s) ? { confirmationStatus: "confirmed" as const, err: null, slot: 1 } : null));
  }
  async simulate(tx: Uint8Array, addresses: string[]): Promise<Simulation> {
    const s = this.copy();
    try {
      this.run(tx, s);
    } catch (err) {
      return { err: { message: (err as Error).message }, logs: [], accounts: addresses.map(() => null) };
    }
    return {
      err: null,
      logs: [],
      accounts: addresses.map((a) => {
        const t = s.tokens.get(a);
        if (t) return { lamports: ACCOUNT_RENT, owner: TOKEN_PROGRAM, data: tokenData(t) };
        return s.lamports.has(a) ? { lamports: s.lamports.get(a)!, owner: SYSTEM_PROGRAM, data: new Uint8Array(0) } : null;
      }),
    };
  }
  async landed(signature: string) { return this.landedTx.get(signature); }
}

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function setup(o: { decline?: boolean } = {}) {
  const chain = new Ledger();
  const swaps = new SolanaSwaps({ signer: { address: ME, sign: async (tx) => signTransaction(tx, KEY) }, rpc: chain, jupiter: {} as never, gecko: { source: "CoinGecko" } as never, pollMs: 1 });
  const wallet = new WithSolana(new FakeWallet({ balanceSats: 0, btcUsdRate: 100_000 }), swaps, () => {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-solsend-"));
  dirs.push(dir);
  const store = new Store(path.join(dir, "w.db"));
  const prompts: Prompt[] = [];
  const svc = new PaymentService({
    store, wallet: async () => wallet, approvalMode: "passkey", quoteTtlSecs: 300, codes: new ApprovalCodes(600), channels: [], autoApprove: true,
    passkey: { approve: async (p: Prompt) => { prompts.push(p); if (o.decline) throw new UserError("The human declined."); } },
  });
  return { chain, svc, store, prompts };
}
type View = Record<string, any>;
const rows = (p: Prompt) => Object.fromEntries(p.rows!.map((r) => [r.label, r.value]));
const friendUsdt = (s: ReturnType<typeof setup>) => s.chain.state.tokens.get(associatedTokenAddress(FRIEND, USDT))?.amount;

describe("sending SOL from the Solana address", () => {
  it("quotes it, then sends exactly that after the human approves the whole address", async () => {
    const s = setup();
    s.chain.state.lamports.set(FRIEND, 5n);
    const q = (await s.svc.quoteSolanaSend({ asset: "SOL", amount: 0.25, to: FRIEND })) as View;
    expect(q).toMatchObject({ status: "quoted", you_send: "0.25 SOL", to: FRIEND, network_fee_at_most: "0.0000051 SOL" });
    expect(s.chain.sent).toHaveLength(0);
    const out = (await s.svc.solanaSend(q.send_id)) as View;
    expect(rows(s.prompts[0]!)).toMatchObject({ "You send": "0.25 SOL", To: FRIEND, Network: "Solana" });
    expect(s.prompts[0]!.title).toBe("Send SOL on Solana?");
    expect(out).toMatchObject({ status: "completed", sent: "0.25 SOL" });
    expect(s.chain.state.lamports.get(FRIEND)).toBe(250_000_005n);
    expect(out.receipt).toContain(`To         : ${FRIEND}\n`);
    expect(s.svc.receipt(q.send_id).text).toBe(out.receipt);
  });

  it("keeps what holds the wallet open, and says the most it can send", async () => {
    const s = setup();
    await expect(s.svc.quoteSolanaSend({ asset: "SOL", amount: 1, to: FRIEND })).rejects.toThrow(
      "Not enough SOL: this wallet holds 1 SOL, and keeps 0.00089088 SOL open plus up to 0.0000051 SOL for the network fee, so the most it can send is 0.99910402 SOL. Nothing was sent.",
    );
  });

  it("sends a new address at least what opens it", async () => {
    const s = setup();
    await expect(s.svc.quoteSolanaSend({ asset: "SOL", amount: 0.0001, to: FRIEND })).rejects.toThrow(/Solana needs at least 0.00089088 SOL to open it/);
  });
});

describe("sending USDT from the Solana address", () => {
  it("opens the recipient's USDT account when they have none, showing its rent, and the USDT arrives", async () => {
    const s = setup();
    const q = (await s.svc.quoteSolanaSend({ asset: "USDT", amount: 12.5, to: FRIEND })) as View;
    expect(q).toMatchObject({ you_send: "12.5 USDT", to: FRIEND, token: USDT, opens_account: "0.00203928 SOL once, to open the recipient's USDT account (Solana's rent), paid from this wallet" });
    const out = (await s.svc.solanaSend(q.send_id)) as View;
    expect(rows(s.prompts[0]!)).toMatchObject({ "You send": "12.5 USDT", To: FRIEND, Token: `USDT ${USDT}` });
    expect(out).toMatchObject({ status: "completed", sent: "12.5 USDT" });
    expect(friendUsdt(s)).toBe(12_500_000n);
    expect(s.chain.state.tokens.get(associatedTokenAddress(ME, USDT))!.amount).toBe(37_500_000n);
    expect(out.receipt).toContain("Account opened: 0.00203928 SOL, Solana's rent for the recipient's USDT account\n");
  });

  it("opens nothing when the recipient already holds USDT", async () => {
    const s = setup();
    s.chain.state.tokens.set(associatedTokenAddress(FRIEND, USDT), { mint: USDT, owner: FRIEND, amount: 1n });
    const q = (await s.svc.quoteSolanaSend({ asset: "USDT", amount: 3, to: FRIEND })) as View;
    expect(q.opens_account).toBeUndefined();
    await s.svc.solanaSend(q.send_id);
    expect(friendUsdt(s)).toBe(3_000_001n);
  });

  it("needs the USDT, and SOL for the fee and the new account", async () => {
    const s = setup();
    await expect(s.svc.quoteSolanaSend({ asset: "USDT", amount: 51, to: FRIEND })).rejects.toThrow("Not enough USDT: this wallet holds 50 USDT on Solana. Nothing was sent.");
    s.chain.state.lamports.set(ME, 1_000_000n);
    await expect(s.svc.quoteSolanaSend({ asset: "USDT", amount: 5, to: FRIEND })).rejects.toThrow(/Not enough SOL for the network fee and opening the recipient's account/);
  });

  it("signs nothing when the simulation shows less reaching the recipient", async () => {
    const s = setup();
    s.chain.transferFeeBps = 100n;
    const out = (await s.svc.solanaSend(((await s.svc.quoteSolanaSend({ asset: "USDT", amount: 10, to: FRIEND })) as View).send_id)) as View;
    expect(out.status).toBe("failed");
    expect(out.error).toMatch(/less reaching the recipient than you approved/);
    expect(s.chain.sent).toHaveLength(0);
  });
});

describe("where Bitdrum won't send", () => {
  it.each([
    ["this wallet's own address", () => ME, /own Solana address/],
    ["a token account", () => associatedTokenAddress(ME, USDT), /token account, not a wallet address/],
    ["a program's address", () => associatedTokenAddress(FRIEND, USDT), /belongs to a program/],
    ["something that isn't an address", () => "not-an-address", /isn't a Solana address/],
  ])("refuses %s", async (_what, to, why) => {
    const s = setup();
    await expect(s.svc.quoteSolanaSend({ asset: "USDT", amount: 1, to: to() })).rejects.toThrow(why);
  });

  it("sends nothing the human declines", async () => {
    const s = setup({ decline: true });
    const q = (await s.svc.quoteSolanaSend({ asset: "SOL", amount: 0.1, to: FRIEND })) as View;
    await expect(s.svc.solanaSend(q.send_id)).rejects.toThrow(/declined/);
    expect(s.store.getSolanaSend(q.send_id)).toMatchObject({ status: "failed", error: "It wasn't approved, so nothing was sent." });
    expect(s.chain.sent).toHaveLength(0);
  });

  it("lists recent sends", async () => {
    const s = setup();
    await s.svc.solanaSend(((await s.svc.quoteSolanaSend({ asset: "SOL", amount: 0.1, to: FRIEND })) as View).send_id);
    expect(((await s.svc.solanaSendStatus()) as View).sends).toHaveLength(1);
  });
});
