import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base58, base64 } from "@scure/base";
import { deriveSolanaKey, isSolanaAddress, slip10Ed25519, solanaKey } from "../src/solana/keys.js";
import {
  ATA_PROGRAM,
  JUPITER_PROGRAM,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  WSOL_MINT,
  associatedTokenAddress,
  parseTransaction,
  serializeTransaction,
  signTransaction,
  staticKey,
  transactionId,
  type SolanaMessage,
} from "../src/solana/tx.js";
import { UnsafeSolanaTransaction, checkSwapTransaction, sideOf, type SolanaSwapTerms } from "../src/solana/verify.js";

const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
/** The throwaway key the fixtures were built for. It never held anything. */
const FIXTURE_KEY = solanaKey(sha256(new TextEncoder().encode("bitdrum solana test fixture key")));
const ATTACKER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

interface Fixture {
  owner: string;
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  slippageBps: number;
  swapTransaction: string;
}
const fixture = (name: string): Fixture => JSON.parse(readFileSync(new URL(`./fixtures/solana/jupiter-${name}.json`, import.meta.url), "utf8")) as Fixture;
const bytesOf = (f: Fixture) => base64.decode(f.swapTransaction);
const termsOf = (f: Fixture, over: Partial<SolanaSwapTerms> = {}): SolanaSwapTerms => ({
  owner: f.owner,
  sell: sideOf(f.inputMint),
  buy: sideOf(f.outputMint),
  sellUnits: BigInt(f.inAmount),
  minBuyUnits: (BigInt(f.outAmount) * 9_900n) / 10_000n,
  maxPriorityLamports: 100_000n,
  ...over,
});

/** A copy of a fixture's message for tampering with. */
function messageOf(f: Fixture): SolanaMessage {
  const m = parseTransaction(bytesOf(f)).message;
  return { ...m, staticKeys: [...m.staticKeys], instructions: m.instructions.map((ix) => ({ ...ix, accounts: [...ix.accounts], data: ix.data.slice() })), lookups: m.lookups.map((l) => ({ ...l })) };
}

/**
 * Adds a static, unsigned key, keeping indexes into lookup tables pointing at
 * the same accounts. It replaces each instruction's accounts array, so call it
 * before writing into one.
 */
function addKey(m: SolanaMessage, key: string): number {
  const at = m.staticKeys.length;
  m.staticKeys.push(key);
  for (const ix of m.instructions) {
    if (ix.programIndex >= at) ix.programIndex++;
    ix.accounts = ix.accounts.map((a) => (a >= at ? a + 1 : a));
  }
  // New unsigned keys go last among the static keys, which are readonly: move it before them by making it count as readonly.
  m.readonlyUnsigned++;
  return at;
}

const refused = (m: SolanaMessage, terms: SolanaSwapTerms) => () => checkSwapTransaction(serializeTransaction(m), terms);

describe("Solana keys", () => {
  it("match SLIP-0010's published ed25519 vectors", () => {
    const seed = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
    const m = slip10Ed25519(seed, "m");
    expect(hex(m.chainCode)).toBe("90046a93de5380a72b5e45010748567d5ea02bbf6522f979e05c0d8d8ca9fffb");
    expect(hex(m.key)).toBe("2b4be7f19ee27bbf30c667b642d5f4aa69fd169872f8fc3059c08ebae2eb19e7");
    const deep = slip10Ed25519(seed, "m/0'/1'/2'");
    expect(hex(deep.chainCode)).toBe("2e69929e00b5ab250f49c3fb1c12f252de4fed2c1db88387094a0f8c4c9ccd6c");
    expect(hex(deep.key)).toBe("92a5b23c0b8a99e37d07df3fb9966917f5d06e02ddbd909c7e184371463e9fc9");
    expect(hex(solanaKey(deep.key).publicKey)).toBe("ae98736566d30ed0e9d2f4486a64bc95740d89c7db33f52121f8ea8f76ff0fc1");
  });

  it("give BIP-39's test phrase the address Phantom shows for it", () => {
    // Public test phrase: anyone can sign for this address, so nothing here is a secret.
    const key = deriveSolanaKey("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
    expect(key.address).toBe("HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk");
  });

  it("refuse non-hardened steps and bad phrases", () => {
    expect(() => slip10Ed25519(new Uint8Array(16), "m/44'/501'/0")).toThrow(/hardened/);
    expect(() => deriveSolanaKey("not a phrase")).toThrow(/recovery phrase/);
  });

  it("tell Solana addresses from other strings", () => {
    expect(isSolanaAddress(USDC)).toBe(true);
    expect(isSolanaAddress(WSOL_MINT)).toBe(true);
    expect(isSolanaAddress("0x9858EfFD232B4033E47d90003D41EC34EcaEda94")).toBe(false);
    expect(isSolanaAddress("TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH")).toBe(false);
  });
});

describe("Solana transactions", () => {
  it("read Jupiter's transactions and derive the same token accounts it uses", () => {
    for (const name of ["usdc-to-sol", "sol-to-bonk", "usdc-to-bonk-shared"]) {
      const f = fixture(name);
      const m = parseTransaction(bytesOf(f)).message;
      expect(m.version).toBe(0);
      expect(m.staticKeys[0]).toBe(f.owner);
      // Every account Jupiter opens for this wallet is one Bitdrum derives itself.
      const opened = m.instructions.filter((ix) => staticKey(m, ix.programIndex) === ATA_PROGRAM).map((ix) => staticKey(m, ix.accounts[1]!));
      const expected = [f.inputMint, f.outputMint].map((mint) => associatedTokenAddress(f.owner, mint, TOKEN_PROGRAM));
      expect(opened.length).toBeGreaterThan(0);
      for (const a of opened) expect(expected).toContain(a);
    }
  });

  it("round-trip through the serializer byte for byte", () => {
    for (const name of ["usdc-to-sol", "sol-to-bonk", "usdc-to-bonk-shared"]) {
      const bytes = bytesOf(fixture(name));
      expect(hex(serializeTransaction(parseTransaction(bytes).message))).toBe(hex(bytes));
    }
  });

  it("sign with this wallet's key, and only a transaction it pays for", () => {
    const f = fixture("usdc-to-sol");
    const signed = signTransaction(bytesOf(f), FIXTURE_KEY);
    const tx = parseTransaction(signed);
    expect(ed25519.verify(tx.signatures[0]!, tx.messageBytes, FIXTURE_KEY.publicKey)).toBe(true);
    expect(transactionId(signed)).toBe(base58.encode(tx.signatures[0]!));
    expect(() => transactionId(bytesOf(f))).toThrow(/isn't signed/);
    const other = solanaKey(sha256(new TextEncoder().encode("someone else")));
    expect(() => signTransaction(bytesOf(f), other)).toThrow(/isn't this wallet's/);
  });
});

describe("checking Jupiter's swap transaction before signing", () => {
  it("passes each kind of route Jupiter builds, with its on-chain minimum", () => {
    for (const name of ["usdc-to-sol", "sol-to-bonk", "usdc-to-bonk-shared"]) {
      const f = fixture(name);
      const c = checkSwapTransaction(bytesOf(f), termsOf(f));
      expect(c.quotedOut).toBe(BigInt(f.outAmount));
      expect(c.slippageBps).toBe(f.slippageBps);
      expect(c.minOut).toBe((BigInt(f.outAmount) * BigInt(10_000 - f.slippageBps)) / 10_000n);
      expect(c.priorityLamports).toBeLessThanOrEqual(100_000n);
      expect(c.creates.length).toBeGreaterThan(0);
    }
  });

  it("refuses a different amount, a higher minimum, a lower fee cap or another wallet", () => {
    const f = fixture("usdc-to-bonk-shared");
    const bytes = bytesOf(f);
    expect(() => checkSwapTransaction(bytes, termsOf(f, { sellUnits: BigInt(f.inAmount) - 1n }))).toThrow(/sells a different amount/);
    expect(() => checkSwapTransaction(bytes, termsOf(f, { minBuyUnits: BigInt(f.outAmount) }))).toThrow(/accepts less than the minimum/);
    expect(() => checkSwapTransaction(bytes, termsOf(f, { maxPriorityLamports: 1n }))).toThrow(/priority fee/);
    expect(() => checkSwapTransaction(bytes, termsOf(f, { owner: ATTACKER }))).toThrow(/doesn't pay its fee/);
    expect(() => checkSwapTransaction(bytes, termsOf(f, { buy: sideOf(USDC), sell: sideOf(BONK) }))).toThrow(UnsafeSolanaTransaction);
  });

  it("refuses SOL wrapped in a different amount than is sold", () => {
    const f = fixture("sol-to-bonk");
    const m = messageOf(f);
    const transfer = m.instructions.find((ix) => staticKey(m, ix.programIndex) === SYSTEM_PROGRAM)!;
    transfer.data.set(new Uint8Array(new BigUint64Array([BigInt(f.inAmount) + 1n]).buffer), 4);
    expect(refused(m, termsOf(f))).toThrow(/wraps a different amount/);
  });

  it("refuses an extra token transfer out of the wallet", () => {
    const f = fixture("usdc-to-sol");
    const m = messageOf(f);
    const to = addKey(m, ATTACKER);
    const token = m.staticKeys.indexOf(TOKEN_PROGRAM);
    const source = m.staticKeys.indexOf(associatedTokenAddress(f.owner, USDC));
    const data = new Uint8Array(9);
    data[0] = 3; // Transfer
    data.set(new Uint8Array(new BigUint64Array([1_000_000n]).buffer), 1);
    m.instructions.push({ programIndex: token, accounts: [source, to, 0], data });
    expect(refused(m, termsOf(f))).toThrow(/token program in a way Bitdrum doesn't allow/);
  });

  it("refuses an extra SOL transfer to someone else", () => {
    const f = fixture("usdc-to-sol");
    const m = messageOf(f);
    const to = addKey(m, ATTACKER);
    const system = m.staticKeys.indexOf(SYSTEM_PROGRAM);
    const data = new Uint8Array(12);
    data[0] = 2;
    data.set(new Uint8Array(new BigUint64Array([5_000_000n]).buffer), 4);
    m.instructions.push({ programIndex: system, accounts: [0, to], data });
    expect(refused(m, termsOf(f))).toThrow(/moves SOL that isn't the SOL being sold/);
  });

  it("refuses a route that pays another account, or takes a platform fee", () => {
    for (const name of ["usdc-to-sol", "usdc-to-bonk-shared"]) {
      const f = fixture(name);
      const shared = name.includes("shared");
      const pays = messageOf(f);
      const route = pays.instructions.find((ix) => staticKey(pays, ix.programIndex) === JUPITER_PROGRAM)!;
      const evil = addKey(pays, ATTACKER);
      route.accounts[shared ? 6 : 3] = evil;
      expect(refused(pays, termsOf(f))).toThrow(/pays an account other than this wallet's/);

      const fee = messageOf(f);
      const feeRoute = fee.instructions.find((ix) => staticKey(fee, ix.programIndex) === JUPITER_PROGRAM)!;
      const feeTaker = addKey(fee, ATTACKER);
      feeRoute.accounts[shared ? 9 : 6] = feeTaker;
      expect(refused(fee, termsOf(f))).toThrow(/platform fee/);
    }
  });

  it("refuses a route that redirects its result, or spends from another account", () => {
    const f = fixture("usdc-to-sol");
    const redirect = messageOf(f);
    const route = redirect.instructions.find((ix) => staticKey(redirect, ix.programIndex) === JUPITER_PROGRAM)!;
    const elsewhere = addKey(redirect, ATTACKER);
    route.accounts[4] = elsewhere;
    expect(refused(redirect, termsOf(f))).toThrow(/sends the result to another account/);

    const spend = messageOf(f);
    const r2 = spend.instructions.find((ix) => staticKey(spend, ix.programIndex) === JUPITER_PROGRAM)!;
    const theirs = addKey(spend, ATTACKER);
    r2.accounts[2] = theirs;
    expect(refused(spend, termsOf(f))).toThrow(/spends from an account other than this wallet's/);
  });

  it("refuses programs it doesn't know, and a second signer", () => {
    const f = fixture("usdc-to-sol");
    const unknown = messageOf(f);
    const program = addKey(unknown, ATTACKER);
    unknown.instructions.push({ programIndex: program, accounts: [0], data: new Uint8Array(1) });
    expect(refused(unknown, termsOf(f))).toThrow(/calls a program Bitdrum doesn't allow/);

    const cosigned = messageOf(f);
    cosigned.requiredSignatures = 2;
    cosigned.readonlySigned = 1;
    expect(refused(cosigned, termsOf(f))).toThrow(/signature other than this wallet's/);
  });

  it("refuses a route that closes the wrong account, or a second route", () => {
    const f = fixture("usdc-to-sol");
    const close = messageOf(f);
    const closeIx = close.instructions.find((ix) => staticKey(close, ix.programIndex) === TOKEN_PROGRAM && ix.data[0] === 9)!;
    const payee = addKey(close, ATTACKER);
    closeIx.accounts[1] = payee;
    expect(refused(close, termsOf(f))).toThrow(/closes a token account/);

    const twice = messageOf(f);
    const route = twice.instructions.find((ix) => staticKey(twice, ix.programIndex) === JUPITER_PROGRAM)!;
    twice.instructions.push({ ...route, accounts: [...route.accounts], data: route.data.slice() });
    expect(refused(twice, termsOf(f))).toThrow(/more than one Jupiter route/);
  });
});
