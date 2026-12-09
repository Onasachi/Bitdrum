/**
 * Solana transactions on the wire: reads legacy and v0 messages, adds the one
 * signature a Bitdrum wallet gives, and derives associated token accounts.
 * Pure, like keys.ts: nothing here touches the network.
 *
 * Wire format: a compact-u16 count of 64-byte signatures, then the message:
 * an optional version byte (0x80 | version), a 3-byte header, the static
 * account keys, the recent blockhash, the instructions and, in v0, the
 * address lookup tables.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base58 } from "@scure/base";
import { addressBytes, type SolanaKey } from "./keys.js";

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
/** Jupiter's swap program (v6). */
export const JUPITER_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
/** Wrapped SOL: how SOL trades as a token for the length of one transaction. */
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

export interface CompiledInstruction {
  programIndex: number;
  accounts: number[];
  data: Uint8Array;
}

export interface LookupRef {
  table: string;
  writable: number[];
  readonly: number[];
}

export interface SolanaMessage {
  version: "legacy" | 0;
  requiredSignatures: number;
  readonlySigned: number;
  readonlyUnsigned: number;
  staticKeys: string[];
  recentBlockhash: string;
  instructions: CompiledInstruction[];
  lookups: LookupRef[];
}

export interface SolanaTransaction {
  signatures: Uint8Array[];
  /** The exact bytes every signature signs. */
  messageBytes: Uint8Array;
  message: SolanaMessage;
}

class Reader {
  offset = 0;
  constructor(private readonly bytes: Uint8Array) {}

  byte(): number {
    if (this.offset >= this.bytes.length) throw new Error("The transaction ended early.");
    return this.bytes[this.offset++]!;
  }

  peek(): number {
    if (this.offset >= this.bytes.length) throw new Error("The transaction ended early.");
    return this.bytes[this.offset]!;
  }

  take(n: number): Uint8Array {
    if (this.offset + n > this.bytes.length) throw new Error("The transaction ended early.");
    const out = this.bytes.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  /** Solana's compact-u16: 7 bits a byte, low first, at most 3 bytes. */
  compactU16(): number {
    let value = 0;
    for (let i = 0; i < 3; i++) {
      const b = this.byte();
      value |= (b & 0x7f) << (7 * i);
      if ((b & 0x80) === 0) {
        if (value > 0xffff) break;
        return value;
      }
    }
    throw new Error("The transaction has a bad length field.");
  }

  get done(): boolean {
    return this.offset === this.bytes.length;
  }
}

export function parseTransaction(bytes: Uint8Array): SolanaTransaction {
  const r = new Reader(bytes);
  const count = r.compactU16();
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < count; i++) signatures.push(r.take(64));
  const start = r.offset;
  const message = parseMessage(r);
  if (!r.done) throw new Error("The transaction has bytes after its message.");
  if (signatures.length !== message.requiredSignatures) throw new Error("The transaction's signatures don't match its message.");
  return { signatures, messageBytes: bytes.subarray(start), message };
}

function parseMessage(r: Reader): SolanaMessage {
  let version: "legacy" | 0 = "legacy";
  if (r.peek() & 0x80) {
    const v = r.byte() & 0x7f;
    if (v !== 0) throw new Error(`Solana message version ${v} isn't supported.`);
    version = 0;
  }
  const requiredSignatures = r.byte();
  const readonlySigned = r.byte();
  const readonlyUnsigned = r.byte();
  const staticKeys: string[] = [];
  const keyCount = r.compactU16();
  for (let i = 0; i < keyCount; i++) staticKeys.push(base58.encode(r.take(32)));
  const recentBlockhash = base58.encode(r.take(32));
  const instructions: CompiledInstruction[] = [];
  const ixCount = r.compactU16();
  for (let i = 0; i < ixCount; i++) {
    const programIndex = r.byte();
    const accounts = Array.from(r.take(r.compactU16()));
    const data = r.take(r.compactU16()).slice();
    instructions.push({ programIndex, accounts, data });
  }
  const lookups: LookupRef[] = [];
  if (version === 0) {
    const n = r.compactU16();
    for (let i = 0; i < n; i++) {
      const table = base58.encode(r.take(32));
      const writable = Array.from(r.take(r.compactU16()));
      const readonly = Array.from(r.take(r.compactU16()));
      lookups.push({ table, writable, readonly });
    }
  }
  if (requiredSignatures === 0 || requiredSignatures > keyCount || readonlySigned > requiredSignatures || readonlyUnsigned > keyCount - requiredSignatures) {
    throw new Error("The transaction's header doesn't fit its accounts.");
  }
  const total = keyCount + lookups.reduce((n, l) => n + l.writable.length + l.readonly.length, 0);
  for (const ix of instructions) {
    if (ix.programIndex >= total || ix.accounts.some((a) => a >= total)) throw new Error("An instruction names an account the transaction doesn't have.");
  }
  return { version, requiredSignatures, readonlySigned, readonlyUnsigned, staticKeys, recentBlockhash, instructions, lookups };
}

function compactU16(n: number): number[] {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error("A length doesn't fit a compact-u16.");
  const out: number[] = [];
  for (;;) {
    const b = n & 0x7f;
    n >>= 7;
    if (n === 0) {
      out.push(b);
      return out;
    }
    out.push(b | 0x80);
  }
}

/** The wire bytes of a message: what its signatures sign. */
export function serializeMessage(m: SolanaMessage): Uint8Array {
  const out: number[] = [];
  const bytes = (b: Uint8Array | number[]) => {
    for (const x of b) out.push(x);
  };
  if (m.version === 0) out.push(0x80);
  out.push(m.requiredSignatures, m.readonlySigned, m.readonlyUnsigned);
  bytes(compactU16(m.staticKeys.length));
  for (const k of m.staticKeys) bytes(addressBytes(k));
  bytes(base58.decode(m.recentBlockhash));
  bytes(compactU16(m.instructions.length));
  for (const ix of m.instructions) {
    out.push(ix.programIndex);
    bytes(compactU16(ix.accounts.length));
    bytes(ix.accounts);
    bytes(compactU16(ix.data.length));
    bytes(ix.data);
  }
  if (m.version === 0) {
    bytes(compactU16(m.lookups.length));
    for (const l of m.lookups) {
      bytes(addressBytes(l.table));
      bytes(compactU16(l.writable.length));
      bytes(l.writable);
      bytes(compactU16(l.readonly.length));
      bytes(l.readonly);
    }
  }
  return Uint8Array.from(out);
}

/** A transaction's wire bytes: its signatures, then its message. Unsigned slots are 64 zero bytes. */
export function serializeTransaction(m: SolanaMessage, signatures: Uint8Array[] = []): Uint8Array {
  const sigs = Array.from({ length: m.requiredSignatures }, (_, i) => signatures[i] ?? new Uint8Array(64));
  const message = serializeMessage(m);
  const head = Uint8Array.from(compactU16(sigs.length));
  const out = new Uint8Array(head.length + 64 * sigs.length + message.length);
  out.set(head, 0);
  sigs.forEach((s, i) => out.set(s, head.length + 64 * i));
  out.set(message, head.length + 64 * sigs.length);
  return out;
}

/** The account at `index`: a static key, or undefined when it comes from a lookup table, which only the chain can resolve. */
export function staticKey(message: SolanaMessage, index: number): string | undefined {
  return index < message.staticKeys.length ? message.staticKeys[index] : undefined;
}

/** An address lookup table's addresses, from its account: a 56-byte header, then 32 bytes per address. */
export function lookupTableAddresses(data: Uint8Array): string[] {
  if (data.length < 56 || (data.length - 56) % 32 !== 0) throw new Error("That account isn't an address lookup table.");
  const out: string[] = [];
  for (let o = 56; o < data.length; o += 32) out.push(base58.encode(data.subarray(o, o + 32)));
  return out;
}

/**
 * Every account the transaction may change: its writable static keys, and
 * the writable addresses it loads from lookup tables (`tables`: each table's
 * addresses, as the chain holds them). Accounts outside this list can't change.
 */
export function writableAccounts(m: SolanaMessage, tables: ReadonlyMap<string, readonly string[]>): string[] {
  const out: string[] = [];
  m.staticKeys.forEach((k, i) => {
    const signer = i < m.requiredSignatures;
    if (signer ? i < m.requiredSignatures - m.readonlySigned : i < m.staticKeys.length - m.readonlyUnsigned) out.push(k);
  });
  for (const l of m.lookups) {
    const addresses = tables.get(l.table);
    if (!addresses) throw new Error(`The lookup table ${l.table} couldn't be read.`);
    for (const i of l.writable) {
      const a = addresses[i];
      if (a === undefined) throw new Error(`The lookup table ${l.table} has no entry ${i}.`);
      out.push(a);
    }
  }
  return out;
}

/**
 * Adds this wallet's signature to a transaction that needs only it. Refuses
 * one paid for by another account or needing another signer: whatever else
 * the transaction does is checked before this is called (verify.ts).
 */
export function signTransaction(bytes: Uint8Array, key: SolanaKey): Uint8Array {
  const tx = parseTransaction(bytes);
  if (tx.message.requiredSignatures !== 1) throw new Error("This transaction needs more than this wallet's signature.");
  if (tx.message.staticKeys[0] !== key.address) throw new Error("This transaction isn't this wallet's to sign.");
  const out = bytes.slice();
  // One signature: its count is the single byte 0x01, so the signature starts at offset 1.
  out.set(ed25519.sign(tx.messageBytes, key.secret), 1);
  return out;
}

/** A transaction's id: its first signature, in base58. */
export function transactionId(bytes: Uint8Array): string {
  const tx = parseTransaction(bytes);
  const sig = tx.signatures[0];
  if (!sig || sig.every((b) => b === 0)) throw new Error("This transaction isn't signed.");
  return base58.encode(sig);
}

const PDA_MARKER = new TextEncoder().encode("ProgramDerivedAddress");

/** Whether 32 bytes are a point on ed25519: a key someone holds, not a program-derived address. */
export function onCurve(bytes: Uint8Array): boolean {
  try {
    ed25519.Point.fromBytes(bytes, true);
    return true;
  } catch {
    return false;
  }
}

/** Solana's find_program_address: the first bump, from 255 down, whose hash is off the ed25519 curve. */
export function findProgramAddress(seeds: Uint8Array[], programId: string): string {
  const program = addressBytes(programId);
  for (let bump = 255; bump >= 0; bump--) {
    const parts = [...seeds, Uint8Array.of(bump), program, PDA_MARKER];
    const buf = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) {
      buf.set(p, o);
      o += p.length;
    }
    const hash = sha256(buf);
    if (!onCurve(hash)) return base58.encode(hash);
  }
  throw new Error("No program address exists for these seeds.");
}

/** The owner's associated token account for a mint: where wallets keep that token by default. */
export function associatedTokenAddress(owner: string, mint: string, tokenProgram = TOKEN_PROGRAM): string {
  return findProgramAddress([addressBytes(owner), addressBytes(tokenProgram), addressBytes(mint)], ATA_PROGRAM);
}

export function u64le(bytes: Uint8Array, offset: number): bigint {
  if (offset + 8 > bytes.length) throw new Error("A number runs past the instruction's data.");
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigUint64(0, true);
}

export function u32le(bytes: Uint8Array, offset: number): number {
  if (offset + 4 > bytes.length) throw new Error("A number runs past the instruction's data.");
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, true);
}

export function u16le(bytes: Uint8Array, offset: number): number {
  if (offset + 2 > bytes.length) throw new Error("A number runs past the instruction's data.");
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 2).getUint16(0, true);
}
