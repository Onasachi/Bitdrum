/**
 * Sends SOL or a token from the wallet's Solana address to someone else's.
 *
 * Bitdrum builds the transaction itself: a SOL transfer, or for a token a
 * `transferChecked` to the recipient's associated token account, opening that
 * account first when it doesn't exist (this wallet pays its rent). Before
 * signing it simulates the transaction and checks that exactly the approved
 * amount leaves this wallet and reaches the recipient, so a token that takes
 * a transfer fee or needs extra accounts is refused, not sent short.
 *
 * Only to wallet addresses: a token account, or a program-derived address no
 * one holds a key for, is refused, because tokens sent there can be lost.
 */
import { UserError } from "../errors.js";
import { fmtToken } from "../units.js";
import type { SolanaToken, SolanaTokens } from "./check.js";
import { addressBytes, isSolanaAddress } from "./keys.js";
import { tokenAccountAmount, type SolanaChain } from "./rpc.js";
import type { SolanaSigner } from "./swap.js";
import { ATA_PROGRAM, COMPUTE_BUDGET_PROGRAM, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, associatedTokenAddress, onCurve, serializeTransaction, transactionId, type SolanaMessage } from "./tx.js";

/** Solana's fee per signature. */
const BASE_FEE_LAMPORTS = 5_000n;
/** The priority fee, in micro-lamports per compute unit: enough to land when the network is busy, at most a few thousand lamports. */
const PRIORITY_MICROLAMPORTS = 50_000n;
/** Compute units each kind of send may use: the transfer plus the compute-budget instructions, and opening an account. */
const UNITS_SOL = 2_000;
const UNITS_TOKEN = 20_000;
const UNITS_TOKEN_OPEN = 60_000;
const TOKEN_ACCOUNT_BYTES = 165;
/** Blocks a transaction stays valid after its blockhash, with margin: Solana allows 150. */
const MAX_BLOCKHASH_AGE = 300;
const POLL_MS = 2_000;
const FOLLOW_FOR_MS = 120_000;

export interface SolanaSendInput {
  /** SOL, USDC, USDT or a token's mint address. */
  asset: string;
  /** In whole units of the token. */
  amount: number;
  to: string;
}

export interface SolanaSendQuote {
  token: SolanaToken;
  units: bigint;
  to: string;
  /** For a token: the recipient's associated token account, where it lands. */
  toAccount?: string;
  /** For a token: this wallet opens the recipient's account, paying its rent (`rentLamports`). */
  opensAccount: boolean;
  rentLamports: bigint;
  maxFeeLamports: bigint;
}

/** What the human approved, as stored. */
export interface SolanaSendPlan {
  mint: string;
  native: boolean;
  units: bigint;
  to: string;
  rentLamports: bigint;
  maxFeeLamports: bigint;
}

export interface SolanaSendProgress {
  status?: "sending" | "completed" | "failed";
  signature?: string;
  last_valid_block_height?: number;
  sent_units?: string;
  /** Lamports: the transaction's fee. */
  fee_paid?: string;
  /** Lamports: rent for the recipient's account, when this wallet opened it. */
  rent_paid?: string;
  error?: string;
}

interface Key {
  pubkey: string;
  signer: boolean;
  writable: boolean;
}
interface Instruction {
  program: string;
  keys: Key[];
  data: Uint8Array;
}

const u32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};
const u64 = (n: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
};
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const amountText = (units: bigint, t: SolanaToken) => `${fmtToken(units, t.decimals)} ${t.symbol || "tokens"}`;

/** A legacy message with `payer` signing and paying: accounts ordered as Solana requires, signers and writable ones first. */
export function compileMessage(payer: string, instructions: Instruction[], recentBlockhash: string): SolanaMessage {
  const meta = new Map<string, { signer: boolean; writable: boolean }>([[payer, { signer: true, writable: true }]]);
  const add = (pubkey: string, signer: boolean, writable: boolean) => {
    const m = meta.get(pubkey);
    meta.set(pubkey, { signer: (m?.signer ?? false) || signer, writable: (m?.writable ?? false) || writable });
  };
  for (const ix of instructions) {
    for (const k of ix.keys) add(k.pubkey, k.signer, k.writable);
    add(ix.program, false, false);
  }
  const rank = (m: { signer: boolean; writable: boolean }) => (m.signer ? (m.writable ? 0 : 1) : m.writable ? 2 : 3);
  const keys = [...meta.keys()].sort((a, b) => (a === payer ? -1 : b === payer ? 1 : rank(meta.get(a)!) - rank(meta.get(b)!)));
  const count = (r: number) => keys.filter((k) => rank(meta.get(k)!) === r).length;
  return {
    version: "legacy",
    requiredSignatures: count(0) + count(1),
    readonlySigned: count(1),
    readonlyUnsigned: count(3),
    staticKeys: keys,
    recentBlockhash,
    instructions: instructions.map((ix) => ({ programIndex: keys.indexOf(ix.program), accounts: ix.keys.map((k) => keys.indexOf(k.pubkey)), data: ix.data })),
    lookups: [],
  };
}

const toUnits = (amount: number, decimals: number): bigint => {
  if (!Number.isFinite(amount) || amount <= 0) throw new UserError("The amount must be more than zero.");
  if (amount >= 1e15) throw new UserError("That amount is too large to send.");
  const [whole, frac = ""] = amount.toFixed(Math.min(decimals, 20)).split(".");
  const units = BigInt(whole! + frac.padEnd(decimals, "0").slice(0, decimals));
  if (units === 0n) throw new UserError(`That's less than the smallest amount of this token (${decimals} decimals).`);
  return units;
};

export class SolanaSends {
  private rent?: { account: bigint; wallet: bigint };

  constructor(
    private readonly deps: {
      signer: SolanaSigner;
      rpc: SolanaChain;
      tokens: SolanaTokens;
      log?: (msg: string) => void;
      pollMs?: number;
    },
  ) {}

  get address(): string {
    return this.deps.signer.address;
  }

  private async rents(): Promise<{ account: bigint; wallet: bigint }> {
    if (!this.rent) {
      const [account, wallet] = await Promise.all([this.deps.rpc.rentExempt(TOKEN_ACCOUNT_BYTES), this.deps.rpc.rentExempt(0)]);
      this.rent = { account, wallet };
    }
    return this.rent;
  }

  /** Refuses anything that isn't someone's wallet address. */
  private async checkRecipient(to: string): Promise<void> {
    const addr = to.trim();
    if (!isSolanaAddress(addr)) throw new UserError(`${to} isn't a Solana address.`);
    if (addr === this.address) throw new UserError("That's this wallet's own Solana address. Nothing was sent.");
    const account = await this.deps.rpc.account(addr);
    if (account && (account.owner === TOKEN_PROGRAM || account.owner === TOKEN_2022_PROGRAM)) {
      throw new UserError("That's a token account, not a wallet address. Ask the recipient for their Solana wallet address (the one Phantom or their exchange shows). Nothing was sent.");
    }
    if (!onCurve(addressBytes(addr))) throw new UserError("That address belongs to a program, not a wallet, so Bitdrum won't send to it: funds sent there can be lost. Ask for the recipient's wallet address. Nothing was sent.");
    if (account && account.owner !== SYSTEM_PROGRAM) throw new UserError("That address belongs to a program, not a wallet, so Bitdrum won't send to it. Ask for the recipient's wallet address. Nothing was sent.");
  }

  async quote(input: SolanaSendInput): Promise<SolanaSendQuote> {
    const to = input.to.trim();
    const [token] = await Promise.all([this.deps.tokens.resolve(input.asset), this.checkRecipient(to)]);
    const units = toUnits(input.amount, token.decimals);
    const rent = await this.rents();
    const lamports = await this.deps.rpc.balance(this.address);
    if (token.native) {
      const maxFeeLamports = BASE_FEE_LAMPORTS + (BigInt(UNITS_SOL) * PRIORITY_MICROLAMPORTS) / 1_000_000n;
      const [exists] = await this.deps.rpc.exist([to]);
      if (!exists && units < rent.wallet) {
        throw new UserError(`That address has never held SOL, and Solana needs at least ${fmtToken(rent.wallet, 9, 9)} SOL to open it. Send at least that much. Nothing was sent.`);
      }
      // A Solana wallet keeps a small minimum (its rent) while it holds anything.
      const most = lamports - maxFeeLamports - rent.wallet;
      if (units > most) {
        throw new UserError(
          `Not enough SOL: this wallet holds ${fmtToken(lamports, 9, 9)} SOL, and keeps ${fmtToken(rent.wallet, 9, 9)} SOL open plus up to ${fmtToken(maxFeeLamports, 9, 9)} SOL for the network fee, ` +
            `so the most it can send is ${fmtToken(most > 0n ? most : 0n, 9, 9)} SOL. Nothing was sent.`,
        );
      }
      return { token, units, to, opensAccount: false, rentLamports: 0n, maxFeeLamports };
    }
    const from = associatedTokenAddress(this.address, token.mint, token.program);
    const toAccount = associatedTokenAddress(to, token.mint, token.program);
    const [mine, [toExists]] = await Promise.all([this.deps.rpc.account(from), this.deps.rpc.exist([toAccount])]);
    const held = mine ? tokenAccountAmount(mine.data) : 0n;
    if (held < units) throw new UserError(`Not enough ${token.symbol || "of this token"}: this wallet holds ${amountText(held, token)} on Solana. Nothing was sent.`);
    const opensAccount = !toExists;
    const rentLamports = opensAccount ? rent.account : 0n;
    const maxFeeLamports = BASE_FEE_LAMPORTS + (BigInt(opensAccount ? UNITS_TOKEN_OPEN : UNITS_TOKEN) * PRIORITY_MICROLAMPORTS) / 1_000_000n;
    const needSol = maxFeeLamports + rentLamports + rent.wallet;
    if (lamports < needSol) {
      throw new UserError(
        `Not enough SOL for the network fee${opensAccount ? " and opening the recipient's account (Solana's rent)" : ""}: this wallet needs ${fmtToken(needSol, 9, 9)} SOL and holds ${fmtToken(lamports, 9, 9)} SOL. ` +
          `Send ${fmtToken(needSol - lamports, 9, 9)} SOL more to ${this.address} on Solana. Nothing was sent.`,
      );
    }
    return { token, units, to, toAccount, opensAccount, rentLamports, maxFeeLamports };
  }

  /** The exact transaction for an approved send, with a fresh blockhash. */
  private build(plan: SolanaSendPlan, token: SolanaToken, opensAccount: boolean, blockhash: string): Uint8Array {
    const me = this.address;
    const budget = (units: number): Instruction[] => [
      { program: COMPUTE_BUDGET_PROGRAM, keys: [], data: concat(Uint8Array.of(2), u32(units)) },
      { program: COMPUTE_BUDGET_PROGRAM, keys: [], data: concat(Uint8Array.of(3), u64(PRIORITY_MICROLAMPORTS)) },
    ];
    let ixs: Instruction[];
    if (plan.native) {
      ixs = [
        ...budget(UNITS_SOL),
        { program: SYSTEM_PROGRAM, keys: [{ pubkey: me, signer: true, writable: true }, { pubkey: plan.to, signer: false, writable: true }], data: concat(u32(2), u64(plan.units)) },
      ];
    } else {
      const from = associatedTokenAddress(me, token.mint, token.program);
      const toAccount = associatedTokenAddress(plan.to, token.mint, token.program);
      ixs = [
        ...budget(opensAccount ? UNITS_TOKEN_OPEN : UNITS_TOKEN),
        ...(opensAccount
          ? [
              {
                program: ATA_PROGRAM,
                keys: [
                  { pubkey: me, signer: true, writable: true },
                  { pubkey: toAccount, signer: false, writable: true },
                  { pubkey: plan.to, signer: false, writable: false },
                  { pubkey: token.mint, signer: false, writable: false },
                  { pubkey: SYSTEM_PROGRAM, signer: false, writable: false },
                  { pubkey: token.program, signer: false, writable: false },
                ],
                // CreateIdempotent: does nothing if someone opened the account meanwhile.
                data: Uint8Array.of(1),
              },
            ]
          : []),
        {
          program: token.program,
          keys: [
            { pubkey: from, signer: false, writable: true },
            { pubkey: token.mint, signer: false, writable: false },
            { pubkey: toAccount, signer: false, writable: true },
            { pubkey: me, signer: true, writable: false },
          ],
          // TransferChecked: the amount and the mint's decimals, so a wrong mint or decimals fails instead of sending.
          data: concat(Uint8Array.of(12), u64(plan.units), Uint8Array.of(token.decimals)),
        },
      ];
    }
    return serializeTransaction(compileMessage(me, ixs, blockhash));
  }

  /** Runs the transaction against the chain as it is now: exactly the amount leaves this wallet and reaches the recipient. */
  private async simulate(tx: Uint8Array, plan: SolanaSendPlan, token: SolanaToken, opensAccount: boolean): Promise<void> {
    const me = this.address;
    const watch = plan.native ? [me, plan.to] : [me, associatedTokenAddress(me, token.mint, token.program), associatedTokenAddress(plan.to, token.mint, token.program)];
    const read = async (a: string, i: number) => {
      if (plan.native || i === 0) return this.deps.rpc.balance(a);
      const x = await this.deps.rpc.account(a);
      return x ? tokenAccountAmount(x.data) : 0n;
    };
    const before = await Promise.all(watch.map(read));
    const sim = await this.deps.rpc.simulate(tx, watch);
    if (sim.err) throw new UserError(`Solana says this send would fail right now (${JSON.stringify(sim.err)}). Nothing was sent.`);
    const after = sim.accounts.map((a, i) => (plan.native || i === 0 ? (a?.lamports ?? 0n) : a ? tokenAccountAmount(a.data) : 0n));
    const refuse = (why: string) => new UserError(`Simulating the send showed ${why}. Nothing was signed or sent.`);
    const fees = plan.maxFeeLamports + (opensAccount ? plan.rentLamports : 0n);
    if (plan.native) {
      if (after[1]! - before[1]! !== plan.units) throw refuse("a different amount reaching the recipient than you approved");
      if (before[0]! - after[0]! > plan.units + fees) throw refuse("more SOL leaving your wallet than you approved");
      return;
    }
    if (before[1]! - after[1]! !== plan.units) throw refuse("a different amount leaving your wallet than you approved");
    if (after[2]! - before[2]! !== plan.units) throw refuse("less reaching the recipient than you approved: this token may take a fee on transfers");
    if (before[0]! - after[0]! > fees) throw refuse("more SOL leaving your wallet than its fees");
  }

  /** Runs an approved send. Notes the signature before it's sent, so an interrupted run can still be settled. */
  async execute(plan: SolanaSendPlan, note: (p: SolanaSendProgress) => void): Promise<SolanaSendProgress> {
    const token = await this.deps.tokens.resolve(plan.native ? "SOL" : plan.mint);
    await this.checkRecipient(plan.to);
    let opensAccount = false;
    if (!plan.native) {
      const [exists] = await this.deps.rpc.exist([associatedTokenAddress(plan.to, token.mint, token.program)]);
      opensAccount = !exists;
      // Opening it costs rent the human didn't approve: quote again.
      if (opensAccount && plan.rentLamports === 0n) throw new UserError("The recipient's account for this token has closed since the quote, and opening it costs rent you didn't approve. Nothing was sent. Quote again.");
    }
    const { blockhash, lastValidBlockHeight } = await this.deps.rpc.latestBlockhash();
    const unsigned = this.build(plan, token, opensAccount, blockhash);
    // Balances are read just before simulating, so money arriving in between can upset the check once: then it's run again.
    await this.simulate(unsigned, plan, token, opensAccount).catch(() => this.simulate(unsigned, plan, token, opensAccount));
    const lastValid = Math.min(lastValidBlockHeight, (await this.deps.rpc.blockHeight()) + MAX_BLOCKHASH_AGE);
    const signed = await this.deps.signer.sign(unsigned);
    const signature = transactionId(signed);
    note({ status: "sending", signature, last_valid_block_height: lastValid });
    return this.follow(signed, signature, lastValid, plan);
  }

  /** Where a send stands from its signature. Undefined: it may still land, or was never sent. */
  async settle(plan: SolanaSendPlan, signature: string | null, lastValidBlockHeight: number | null): Promise<SolanaSendProgress | undefined> {
    if (!signature) return undefined;
    const [status] = await this.deps.rpc.statuses([signature]);
    if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) return this.outcome(signature, plan);
    if (status) return undefined;
    if (lastValidBlockHeight !== null && (await this.deps.rpc.blockHeight()) > lastValidBlockHeight) return { status: "failed", error: "It expired before it landed on Solana, so nothing was sent." };
    return undefined;
  }

  /** Sends until the transaction lands or its blockhash expires, re-sending every few seconds as Solana expects. */
  private async follow(signed: Uint8Array, signature: string, lastValidBlockHeight: number, plan: SolanaSendPlan): Promise<SolanaSendProgress> {
    const pollMs = this.deps.pollMs ?? POLL_MS;
    const started = Date.now();
    for (let round = 0; Date.now() - started < FOLLOW_FOR_MS; round++) {
      if (round % 2 === 0) await this.deps.rpc.send(signed).catch((err) => this.deps.log?.(`solana send ${signature}: re-send failed: ${err instanceof Error ? err.message : String(err)}`));
      await sleep(pollMs);
      const [status] = await this.deps.rpc.statuses([signature]).catch(() => [null]);
      if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) return this.outcome(signature, plan);
      if (!status && round % 5 === 4 && (await this.deps.rpc.blockHeight().catch(() => 0)) > lastValidBlockHeight) {
        const [late] = await this.deps.rpc.statuses([signature]).catch(() => [null]);
        if (late) continue;
        return { status: "failed", error: "It expired before it landed on Solana, so nothing was sent." };
      }
    }
    return { status: "sending" };
  }

  /** What a landed send did to this wallet, from the chain's record of it. */
  private async outcome(signature: string, plan: SolanaSendPlan): Promise<SolanaSendProgress> {
    let landed;
    for (let attempt = 0; attempt < 5 && !landed; attempt++) {
      landed = await this.deps.rpc.landed(signature, this.address).catch(() => undefined);
      if (!landed) await sleep(this.deps.pollMs ?? POLL_MS);
    }
    if (!landed) return { status: "sending" };
    if (landed.err) return { status: "failed", fee_paid: landed.fee.toString(), error: `The send failed on Solana (${JSON.stringify(landed.err)}), so nothing was sent. Its network fee was still paid.` };
    const solSpent = landed.solBefore - landed.solAfter - landed.fee;
    if (plan.native) return { status: "completed", sent_units: solSpent.toString(), fee_paid: landed.fee.toString(), rent_paid: "0" };
    const sent = (landed.tokensBefore.get(plan.mint) ?? 0n) - (landed.tokensAfter.get(plan.mint) ?? 0n);
    return { status: "completed", sent_units: sent.toString(), fee_paid: landed.fee.toString(), rent_paid: (solSpent > 0n ? solSpent : 0n).toString() };
  }
}
