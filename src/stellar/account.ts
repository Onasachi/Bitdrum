/**
 * The wallet's own Stellar address, opened and paid for by Cracked Studios'
 * sponsor account: the sponsor holds the address's XLM reserves (1 XLM for
 * the account, 0.5 XLM for its USDC trustline) and pays its network fees, so
 * the wallet needs no XLM. The address and its USDC are still the wallet's
 * alone: the sponsor can't sign for it, and gets its reserve back only if the
 * owner closes the account or removes the trustline.
 */
import { Account, Address, Keypair, Operation, TransactionBuilder, nativeToScVal, scValToNative, xdr, type FeeBumpTransaction, type Transaction } from "@stellar/stellar-base";
import { UserError } from "../errors.js";
import { STELLAR_PASSPHRASE, USDC, USDC_CONTRACT, type StellarNet } from "./network.js";
import { stellarKeypair, type StellarKey } from "./keys.js";
import type { StellarDepositCall, StellarSource } from "../wallet/types.js";

/** Per operation, in stroops: 0.001 XLM, well over Stellar's usual 0.00001. */
const BASE_FEE = "10000";
/** The most a deposit's contract resources may cost the sponsor: 0.2 XLM. Simulations show about 0.0014. */
const MAX_RESOURCE_FEE = 2_000_000n;
/** XLM the sponsor keeps for fees: below this it opens no more addresses. */
const SPONSOR_FLOOR = 5n * 10_000_000n;
/** A signed transaction is valid for this long, so one that never landed is certainly dead soon after. */
const TX_SECONDS = 120;
/** Reserves the sponsor locks for an address it opens: 1 XLM for the account, 0.5 XLM for its USDC trustline. */
const ACCOUNT_RESERVE = 10_000_000n;
const TRUSTLINE_RESERVE = 5_000_000n;
/**
 * What the sponsor pays in network fees for one move, rounded up: the
 * deposit (about 0.0014 XLM of contract resources, plus inclusion) and the
 * pay-back's own transaction.
 */
const MOVE_FEES = 60_000n;

/** Cracked Studios' sponsor account: one per process, so its transactions go out one at a time. */
export class StellarSponsor {
  private readonly keypair: Keypair;
  private queue: Promise<unknown> = Promise.resolve();
  private day = "";
  private opens = 0;

  constructor(
    secret: string,
    readonly net: StellarNet,
    private readonly dailyOpens: number,
    private readonly log?: (msg: string) => void,
  ) {
    this.keypair = Keypair.fromSecret(secret);
  }

  get address(): string {
    return this.keypair.publicKey();
  }

  /** Runs `fn` after every earlier sponsor transaction, so two never share a sequence number. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /**
   * Opens `key`'s address with a USDC trustline, or adds the trustline to an
   * address that exists without one. Both signatures go on one transaction,
   * so the sponsor never holds a reserve for an address it didn't open.
   */
  open(key: StellarKey): Promise<"opened" | "already_open"> {
    return this.serial(async () => {
      const state = await this.net.account(key.address);
      if (state && state.usdc !== null) return "already_open";
      const today = new Date().toISOString().slice(0, 10);
      if (this.day !== today) {
        this.day = today;
        this.opens = 0;
      }
      if (this.opens >= this.dailyOpens) throw new UserError("Bitdrum has opened as many Stellar addresses as it can today. Try again tomorrow.");
      const sponsor = await this.net.account(this.address);
      if (!sponsor || sponsor.xlm < SPONSOR_FLOOR) {
        this.log?.(`stellar: the sponsor account ${this.address} is low on XLM`);
        throw new UserError("Bitdrum can't open Stellar addresses right now. Try again later.");
      }
      const user = key.address;
      const b = new TransactionBuilder(new Account(this.address, sponsor.sequence), { fee: BASE_FEE, networkPassphrase: STELLAR_PASSPHRASE }).addOperation(
        Operation.beginSponsoringFutureReserves({ sponsoredId: user }),
      );
      if (!state) b.addOperation(Operation.createAccount({ destination: user, startingBalance: "0" }));
      const tx = b
        .addOperation(Operation.changeTrust({ asset: USDC, source: user }))
        .addOperation(Operation.endSponsoringFutureReserves({ source: user }))
        .setTimeout(TX_SECONDS)
        .build();
      tx.sign(this.keypair, stellarKeypair(key));
      const r = await this.net.submit(tx.toXDR(), tx.hash().toString("hex"));
      if (r.status === "failed") {
        this.log?.(`stellar: opening ${user} failed: ${r.codes}`);
        throw new UserError("Stellar refused to open this address. Try again in a minute.");
      }
      if (r.status === "pending" && (await this.net.outcome(r.hash)) !== "success") throw new UserError("Stellar is slow to open this address. Ask again in a minute.");
      this.opens += 1;
      return "opened";
    });
  }

  private trusted = false;

  /** Gives the sponsor account a USDC trustline, once, so pay-backs can reach it. */
  ensureUsdc(): Promise<void> {
    if (this.trusted) return Promise.resolve();
    return this.serial(async () => {
      const me = await this.net.account(this.address);
      if (!me) throw new UserError("Bitdrum's Stellar sponsor account isn't open. Nothing was sent.");
      if (me.usdc === null) {
        const tx = new TransactionBuilder(new Account(this.address, me.sequence), { fee: BASE_FEE, networkPassphrase: STELLAR_PASSPHRASE })
          .addOperation(Operation.changeTrust({ asset: USDC }))
          .setTimeout(TX_SECONDS)
          .build();
        tx.sign(this.keypair);
        const r = await this.net.submit(tx.toXDR(), tx.hash().toString("hex"));
        if (r.status !== "success") {
          this.log?.(`stellar: the sponsor's USDC trustline didn't go through: ${r.status === "failed" ? r.codes : "pending"}`);
          throw new UserError("Bitdrum's Stellar sponsor account can't take USDC yet. Try again in a minute.");
        }
      }
      this.trusted = true;
    });
  }

  /** Wraps the wallet's signed transaction so the sponsor pays its fee. Uses no sponsor sequence number. */
  feeBump(inner: Transaction): FeeBumpTransaction {
    const bump = TransactionBuilder.buildFeeBumpTransaction(this.keypair, BASE_FEE, inner, STELLAR_PASSPHRASE);
    bump.sign(this.keypair);
    return bump;
  }
}

/** One contract call in an authorization tree, as plain values. */
interface Call {
  contract: string;
  fn: string;
  args: unknown[];
  sub: Call[];
}

function callOf(inv: xdr.SorobanAuthorizedInvocation): Call {
  const f = inv.function();
  if (f.switch() !== xdr.SorobanAuthorizedFunctionType.sorobanAuthorizedFunctionTypeContractFn()) {
    throw new UserError("Layerswap's deposit would also create a contract, so it wasn't sent.");
  }
  const c = f.contractFn();
  return {
    contract: Address.fromScAddress(c.contractAddress()).toString(),
    fn: c.functionName().toString(),
    args: c.args().map((a) => scValToNative(a)),
    sub: inv.subInvocations().map(callOf),
  };
}

const sameBytes = (a: unknown, b: Uint8Array) => a instanceof Uint8Array && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Refuses a simulated deposit unless the wallet authorizes exactly this: the
 * depository's `deposit` with the approved values, which makes exactly one
 * USDC transfer of the approved amount from this address to the receiver.
 */
export function checkDepositAuth(entries: xdr.SorobanAuthorizationEntry[], from: string, call: StellarDepositCall): void {
  const refuse = (why: string) => new UserError(`The Stellar deposit failed Bitdrum's check (${why}). Nothing was sent.`);
  if (entries.length !== 1) throw refuse("it asks for more than one authorization");
  const e = entries[0]!;
  if (e.credentials().switch() !== xdr.SorobanCredentialsType.sorobanCredentialsSourceAccount()) throw refuse("it asks for another signature");
  const root = callOf(e.rootInvocation());
  const [rFrom, rId, rToken, rReceiver, rAmount] = root.args;
  if (root.contract !== call.depository || root.fn !== "deposit" || root.args.length !== 5) throw refuse("it isn't Layerswap's deposit");
  if (rFrom !== from || !sameBytes(rId, call.id) || rToken !== call.token || rReceiver !== call.receiver || rAmount !== call.amount) throw refuse("its values aren't the approved ones");
  if (root.sub.length !== 1) throw refuse("it makes more than one transfer");
  const t = root.sub[0]!;
  if (t.contract !== USDC_CONTRACT || t.fn !== "transfer" || t.sub.length !== 0) throw refuse("it isn't a USDC transfer");
  const [tFrom, tTo, tAmount] = t.args;
  if (t.args.length !== 3 || tFrom !== from || tTo !== call.receiver || tAmount !== call.amount) throw refuse("its transfer isn't the approved one");
}

/** The wallet's Stellar address. Its key stays in this process while the wallet is open, like its other keys. */
export class StellarAccount implements StellarSource {
  constructor(
    private readonly key: StellarKey,
    private readonly sponsor: StellarSponsor,
  ) {}

  get address(): string {
    return this.key.address;
  }

  /** Opens the address with its USDC trustline when it isn't yet. */
  open(): Promise<"opened" | "already_open"> {
    return this.sponsor.open(this.key);
  }

  /** Whether the address exists with a USDC trustline, and its USDC. */
  async state(): Promise<{ open: boolean; usdc: bigint }> {
    const a = await this.sponsor.net.account(this.key.address);
    return { open: a !== undefined && a.usdc !== null, usdc: a?.usdc ?? 0n };
  }

  async sponsorCosts(): Promise<{ units: bigint; opening: boolean }> {
    const net = this.sponsor.net;
    const me = this.key.address;
    const sp = this.sponsor.address;
    const [state, price] = await Promise.all([net.account(me), net.xlmPrice()]);
    const reserve = (state?.accountSponsor === sp ? ACCOUNT_RESERVE : 0n) + (state?.usdcSponsor === sp ? TRUSTLINE_RESERVE : 0n);
    // The reserve is paid back once: any earlier pay-back from this address to the sponsor settles it.
    const opening = reserve > 0n && !(await net.paidUsdc(me, sp));
    const stroops = MOVE_FEES + (opening ? reserve : 0n);
    // Stroops and USDC units both have 7 decimals. Rounded up to whole millionths, which Layerswap's amounts can express.
    const units = (stroops * price + 10n ** 7n - 1n) / 10n ** 7n;
    return { units: ((units + 9n) / 10n) * 10n, opening };
  }

  async payBack(units: bigint) {
    const net = this.sponsor.net;
    const me = this.key.address;
    await this.sponsor.ensureUsdc();
    const state = await net.account(me);
    if (!state || state.usdc === null || state.usdc < units) throw new UserError("This wallet's Stellar address doesn't hold enough USDC to pay back the sponsor.");
    const inner = new TransactionBuilder(new Account(me, state.sequence), { fee: "100", networkPassphrase: STELLAR_PASSPHRASE })
      .addOperation(Operation.payment({ destination: this.sponsor.address, asset: USDC, amount: unitsText(units) }))
      .setTimeout(TX_SECONDS)
      .build();
    inner.sign(stellarKeypair(this.key));
    const bump = this.sponsor.feeBump(inner);
    const hash = bump.hash().toString("hex");
    const r = await net.submit(bump.toXDR(), hash);
    return r.status === "failed" ? { status: "failed" as const, hash, error: r.codes } : { status: r.status, hash };
  }

  async usdc(): Promise<bigint | null> {
    return (await this.sponsor.net.account(this.key.address))?.usdc ?? null;
  }

  outcome(hash: string) {
    return this.sponsor.net.outcome(hash);
  }

  received(hash: string) {
    return this.sponsor.net.usdcPaid(hash, this.key.address);
  }

  async deposit(call: StellarDepositCall, signed: (hash: string) => void) {
    const net = this.sponsor.net;
    const me = this.key.address;
    const state = await net.account(me);
    if (!state || state.usdc === null) throw new UserError("This wallet's Stellar address isn't open yet. Call fund_wallet with method stellar first. Nothing was sent.");
    if (state.usdc < call.amount) throw new UserError("This wallet's Stellar address no longer holds enough USDC for this move. Nothing was sent. Quote again.");
    const args = [
      new Address(me).toScVal(),
      xdr.ScVal.scvBytes(Buffer.from(call.id)),
      new Address(call.token).toScVal(),
      new Address(call.receiver).toScVal(),
      nativeToScVal(call.amount, { type: "i128" }),
    ];
    const build = (extra?: { data: string; auth: xdr.SorobanAuthorizationEntry[] }) => {
      const b = new TransactionBuilder(new Account(me, state.sequence), { fee: "100", networkPassphrase: STELLAR_PASSPHRASE }).addOperation(
        Operation.invokeContractFunction({ contract: call.depository, function: "deposit", args, ...(extra ? { auth: extra.auth } : {}) }),
      );
      if (extra) b.setSorobanData(extra.data);
      return b.setTimeout(TX_SECONDS).build();
    };
    const sim = await net.simulate(build().toXDR());
    const auth = sim.auth.map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, "base64"));
    checkDepositAuth(auth, me, call);
    if (sim.minResourceFee > MAX_RESOURCE_FEE) throw new UserError("Stellar's network fee for this deposit is unusually high right now, so it wasn't sent. Try again later.");
    const inner = build({ data: sim.transactionData, auth });
    inner.sign(stellarKeypair(this.key));
    const bump = this.sponsor.feeBump(inner);
    const hash = bump.hash().toString("hex");
    signed(hash);
    const r = await net.submit(bump.toXDR(), hash);
    return r.status === "failed" ? { status: "failed" as const, hash, error: r.codes } : { status: r.status, hash };
  }
}

/** 7-decimal units as Stellar's amount text. */
function unitsText(units: bigint): string {
  return `${units / 10_000_000n}.${(units % 10_000_000n).toString().padStart(7, "0")}`;
}
