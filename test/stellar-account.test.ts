import { Address, FeeBumpTransaction, Keypair, Networks, SorobanDataBuilder, Transaction, TransactionBuilder, nativeToScVal, xdr } from "@stellar/stellar-base";
import { describe, expect, it } from "vitest";
import { StellarAccount, StellarSponsor, checkDepositAuth } from "../src/stellar/account.js";
import { deriveStellarKey } from "../src/stellar/keys.js";
import { USDC_CONTRACT, USDC_ISSUER, type StellarAccountState, type StellarNet, type Submitted } from "../src/stellar/network.js";
import type { StellarDepositCall } from "../src/wallet/types.js";

/** SEP-0005's published test phrase: never holds real funds. */
const PHRASE = "illness spike retreat truth genius clock brain pass fit cave bargain toe";
const DEPOSITORY = "CBWY75BGXII7KOCWWRHKCJ5LXOZZGKIBS6SVYJODYOIMWQ5WPRFR3GGV";
const RECEIVER = "GA6SALXTD6P26OK2IO6WRH4TKKBIXVMK4XM6BDT274EF4E7W5VIL27GG";
const SPONSOR = Keypair.random();
const XLM = 10_000_000n;

const id = (seq: bigint) => {
  const b = new Uint8Array(32);
  new DataView(b.buffer).setBigUint64(24, seq);
  return b;
};
const call = (over: Partial<StellarDepositCall> = {}): StellarDepositCall => ({ depository: DEPOSITORY, id: id(30_113_561n), token: USDC_CONTRACT, receiver: RECEIVER, amount: 100_000_000n, ...over });

const invocation = (contract: string, fn: string, args: xdr.ScVal[], sub: xdr.SorobanAuthorizedInvocation[] = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args })),
    subInvocations: sub,
  });

/** What simulating Layerswap's deposit authorizes, in the shape mainnet's simulation gave on 2026-12-09. */
function depositAuth(from: string, c: StellarDepositCall, o: { transferTo?: string; transferAmount?: bigint; extraSub?: boolean; credentials?: xdr.SorobanCredentials } = {}) {
  const transfer = invocation(USDC_CONTRACT, "transfer", [new Address(from).toScVal(), new Address(o.transferTo ?? c.receiver).toScVal(), nativeToScVal(o.transferAmount ?? c.amount, { type: "i128" })]);
  const root = invocation(
    c.depository,
    "deposit",
    [new Address(from).toScVal(), xdr.ScVal.scvBytes(Buffer.from(c.id)), new Address(c.token).toScVal(), new Address(c.receiver).toScVal(), nativeToScVal(c.amount, { type: "i128" })],
    o.extraSub ? [transfer, transfer] : [transfer],
  );
  return new xdr.SorobanAuthorizationEntry({ credentials: o.credentials ?? xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: root });
}

/** Stellar's network as Bitdrum sees it: accounts, what gets sent, and simulations. */
class FakeNet {
  accounts = new Map<string, StellarAccountState>();
  sent: Array<{ envelope: string; hash: string }> = [];
  answer: Submitted["status"] = "success";
  resourceFee = 13_759n;
  simulated: string[] = [];
  auth?: (from: string) => xdr.SorobanAuthorizationEntry[];
  /** USDC per XLM on Stellar's exchange, 7-decimal units: 0.1223219, as its order book had it on 2026-12-09. */
  price = 1_223_219n;
  paid = false;
  async account(a: string) { return this.accounts.get(a); }
  async xlmPrice() { return this.price; }
  async paidUsdc() { return this.paid; }
  async outcome() { return undefined; }
  async usdcPaid() { return undefined; }
  async submit(envelope: string, hash: string): Promise<Submitted> {
    this.sent.push({ envelope, hash });
    return this.answer === "failed" ? { status: "failed", hash, codes: "tx_bad_seq" } : { status: this.answer, hash };
  }
  async simulate(envelope: string) {
    this.simulated.push(envelope);
    const tx = TransactionBuilder.fromXDR(envelope, Networks.PUBLIC) as Transaction;
    const data = new SorobanDataBuilder().setResourceFee(this.resourceFee).build().toXDR("base64");
    const entries = this.auth ? this.auth(tx.source) : [depositAuth(tx.source, call())];
    return { transactionData: data, minResourceFee: this.resourceFee, auth: entries.map((e) => e.toXDR("base64")) };
  }
}

const setup = (o: { dailyOpens?: number; sponsorXlm?: bigint } = {}) => {
  const net = new FakeNet();
  net.accounts.set(SPONSOR.publicKey(), { sequence: "100", xlm: o.sponsorXlm ?? 50n * XLM, usdc: null });
  const sponsor = new StellarSponsor(SPONSOR.secret(), net as unknown as StellarNet, o.dailyOpens ?? 100);
  const key = deriveStellarKey(PHRASE);
  return { net, sponsor, key, account: new StellarAccount(key, sponsor) };
};

describe("opening the wallet's Stellar address", () => {
  it("creates it with no XLM of its own and a USDC trustline, the sponsor holding the reserves and paying the fee", async () => {
    const s = setup();
    expect(await s.account.open()).toBe("opened");
    const tx = TransactionBuilder.fromXDR(s.net.sent[0]!.envelope, Networks.PUBLIC) as Transaction;
    expect(tx.source).toBe(SPONSOR.publicKey());
    expect(tx.operations.map((op) => [op.type, op.source ?? tx.source])).toEqual([
      ["beginSponsoringFutureReserves", SPONSOR.publicKey()],
      ["createAccount", SPONSOR.publicKey()],
      ["changeTrust", s.key.address],
      ["endSponsoringFutureReserves", s.key.address],
    ]);
    const [begin, create, trust] = tx.operations as unknown as [{ sponsoredId: string }, { destination: string; startingBalance: string }, { line: { code: string; issuer: string } }];
    expect(begin.sponsoredId).toBe(s.key.address);
    expect([create.destination, create.startingBalance]).toEqual([s.key.address, "0.0000000"]);
    expect([trust.line.code, trust.line.issuer]).toEqual(["USDC", USDC_ISSUER]);
    // Both keys sign: the sponsor for the reserves and fee, the wallet for its own trustline.
    expect(tx.signatures).toHaveLength(2);
    expect(SPONSOR.verify(tx.hash(), tx.signatures[0]!.signature())).toBe(true);
    expect(Keypair.fromPublicKey(s.key.address).verify(tx.hash(), tx.signatures[1]!.signature())).toBe(true);
    expect(s.net.sent[0]!.hash).toBe(tx.hash().toString("hex"));
  });

  it("only adds the trustline to an address that exists without one, and does nothing to an open one", async () => {
    const s = setup();
    s.net.accounts.set(s.key.address, { sequence: "5", xlm: 2n * XLM, usdc: null });
    await s.account.open();
    const tx = TransactionBuilder.fromXDR(s.net.sent[0]!.envelope, Networks.PUBLIC) as Transaction;
    expect(tx.operations.map((op) => op.type)).toEqual(["beginSponsoringFutureReserves", "changeTrust", "endSponsoringFutureReserves"]);
    s.net.accounts.set(s.key.address, { sequence: "5", xlm: 2n * XLM, usdc: 0n });
    expect(await s.account.open()).toBe("already_open");
    expect(s.net.sent).toHaveLength(1);
  });

  it("stops at the daily limit, and when the sponsor runs low on XLM", async () => {
    const s = setup({ dailyOpens: 1 });
    await s.account.open();
    const other = new StellarAccount(deriveStellarKey("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"), s.sponsor);
    await expect(other.open()).rejects.toThrow("Bitdrum has opened as many Stellar addresses as it can today. Try again tomorrow.");
    await expect(setup({ sponsorXlm: 4n * XLM }).account.open()).rejects.toThrow("Bitdrum can't open Stellar addresses right now. Try again later.");
  });

  it("says so when Stellar refuses", async () => {
    const s = setup();
    s.net.answer = "failed";
    await expect(s.account.open()).rejects.toThrow("Stellar refused to open this address. Try again in a minute.");
  });
});

describe("the simulated deposit is checked before it's signed", () => {
  const from = deriveStellarKey(PHRASE).address;
  it("accepts exactly Layerswap's deposit with one USDC transfer of the amount", () => {
    expect(() => checkDepositAuth([depositAuth(from, call())], from, call())).not.toThrow();
  });
  it.each([
    ["a transfer elsewhere", { transferTo: from }, /its transfer isn't the approved one/],
    ["a bigger transfer", { transferAmount: 200_000_000n }, /its transfer isn't the approved one/],
    ["two transfers", { extraSub: true }, /more than one transfer/],
  ])("refuses %s", (_what, o, why) => {
    expect(() => checkDepositAuth([depositAuth(from, call(), o)], from, call())).toThrow(why);
  });
  it("refuses other values, another signature or more authorizations", () => {
    expect(() => checkDepositAuth([depositAuth(from, call({ receiver: from }))], from, call())).toThrow(/aren't the approved ones/);
    expect(() => checkDepositAuth([depositAuth(from, call({ id: id(1n) }))], from, call())).toThrow(/aren't the approved ones/);
    const addressCreds = xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({ address: new Address(from).toScAddress(), nonce: xdr.Int64.fromString("1"), signatureExpirationLedger: 1, signature: xdr.ScVal.scvVoid() }),
    );
    expect(() => checkDepositAuth([depositAuth(from, call(), { credentials: addressCreds })], from, call())).toThrow(/asks for another signature/);
    expect(() => checkDepositAuth([depositAuth(from, call()), depositAuth(from, call())], from, call())).toThrow(/more than one authorization/);
  });
});

describe("the deposit", () => {
  const open = (s: ReturnType<typeof setup>, usdc = 500_000_000n) => s.net.accounts.set(s.key.address, { sequence: "42", xlm: 0n, usdc });

  it("signs the checked call, wrapped so the sponsor pays the fee, and records its hash before sending", async () => {
    const s = setup();
    open(s);
    const seen: string[] = [];
    const r = await s.account.deposit(call(), (h) => seen.push(h));
    expect(r.status).toBe("success");
    expect(seen).toEqual([r.hash]);
    const bump = TransactionBuilder.fromXDR(s.net.sent[0]!.envelope, Networks.PUBLIC) as FeeBumpTransaction;
    expect(bump.feeSource).toBe(SPONSOR.publicKey());
    expect(bump.hash().toString("hex")).toBe(r.hash);
    const inner = bump.innerTransaction;
    expect([inner.source, inner.sequence]).toEqual([s.key.address, "43"]);
    expect(inner.operations).toHaveLength(1);
    const op = inner.operations[0] as unknown as { type: string; func: xdr.HostFunction; auth: xdr.SorobanAuthorizationEntry[] };
    expect(op.type).toBe("invokeHostFunction");
    const invoke = op.func.invokeContract();
    expect([Address.fromScAddress(invoke.contractAddress()).toString(), invoke.functionName().toString()]).toEqual([DEPOSITORY, "deposit"]);
    expect(op.auth).toHaveLength(1);
    expect(Keypair.fromPublicKey(s.key.address).verify(inner.hash(), inner.signatures[0]!.signature())).toBe(true);
    expect(SPONSOR.verify(bump.hash(), bump.signatures[0]!.signature())).toBe(true);
  });

  it("sends nothing when the simulation authorizes something else, or costs too much", async () => {
    const s = setup();
    open(s);
    s.net.auth = (from) => [depositAuth(from, call(), { transferTo: from })];
    await expect(s.account.deposit(call(), () => {})).rejects.toThrow(/its transfer isn't the approved one/);
    s.net.auth = undefined;
    s.net.resourceFee = 3_000_000n;
    await expect(s.account.deposit(call(), () => {})).rejects.toThrow(/network fee for this deposit is unusually high/);
    expect(s.net.sent).toHaveLength(0);
  });

  it("needs the address open and holding the amount", async () => {
    const s = setup();
    await expect(s.account.deposit(call(), () => {})).rejects.toThrow(/isn't open yet/);
    open(s, 10n);
    await expect(s.account.deposit(call(), () => {})).rejects.toThrow(/no longer holds enough USDC/);
    expect(s.net.simulated).toHaveLength(0);
  });

  it("passes on Stellar's refusal", async () => {
    const s = setup();
    open(s);
    s.net.answer = "failed";
    expect(await s.account.deposit(call(), () => {})).toMatchObject({ status: "failed", error: "tx_bad_seq" });
  });
});

describe("paying back the sponsor", () => {
  const sp = SPONSOR.publicKey();
  const opened = (s: ReturnType<typeof setup>, o: Partial<StellarAccountState> = {}) =>
    s.net.accounts.set(s.key.address, { sequence: "42", xlm: 0n, usdc: 500_000_000n, accountSponsor: sp, usdcSponsor: sp, ...o });

  it("charges the 1.5 XLM it locked to open the address, once, plus each move's fees, at Stellar's XLM price", async () => {
    const s = setup();
    opened(s);
    // (1.5 XLM + 0.006 XLM of fees) × 0.1223219, rounded up to whole millionths of a USDC.
    expect(await s.account.sponsorCosts()).toEqual({ units: 1_842_170n, opening: true });
    s.net.paid = true;
    expect(await s.account.sponsorCosts()).toEqual({ units: 7_340n, opening: false });
  });

  it("charges only what this sponsor holds: a trustline on an address someone else opened", async () => {
    const s = setup();
    opened(s, { accountSponsor: "GA6SALXTD6P26OK2IO6WRH4TKKBIXVMK4XM6BDT274EF4E7W5VIL27GG" });
    expect(await s.account.sponsorCosts()).toEqual({ units: 618_950n, opening: true });
    opened(s, { accountSponsor: undefined, usdcSponsor: undefined });
    expect(await s.account.sponsorCosts()).toEqual({ units: 7_340n, opening: false });
  });

  it("sends USDC from the address to the sponsor, the sponsor paying the fee, after giving the sponsor a USDC trustline once", async () => {
    const s = setup();
    opened(s);
    const r = await s.account.payBack(1_842_170n);
    expect(r.status).toBe("success");
    const trust = TransactionBuilder.fromXDR(s.net.sent[0]!.envelope, Networks.PUBLIC) as Transaction;
    expect([trust.source, trust.operations.map((op) => op.type)]).toEqual([sp, ["changeTrust"]]);
    const bump = TransactionBuilder.fromXDR(s.net.sent[1]!.envelope, Networks.PUBLIC) as FeeBumpTransaction;
    expect(bump.feeSource).toBe(sp);
    expect(bump.hash().toString("hex")).toBe(r.hash);
    const pay = bump.innerTransaction.operations[0] as unknown as { type: string; destination: string; amount: string; asset: { code: string; issuer: string } };
    expect([bump.innerTransaction.source, pay.type, pay.destination, pay.amount, pay.asset.code, pay.asset.issuer]).toEqual([s.key.address, "payment", sp, "0.1842170", "USDC", USDC_ISSUER]);
    s.net.accounts.set(sp, { ...s.net.accounts.get(sp)!, usdc: 0n });
    await s.account.payBack(7_340n);
    expect(s.net.sent).toHaveLength(3);
  });

  it("refuses to pay back more than the address holds", async () => {
    const s = setup();
    opened(s, { usdc: 1_000n });
    await expect(s.account.payBack(7_340n)).rejects.toThrow(/doesn't hold enough USDC/);
  });
});
