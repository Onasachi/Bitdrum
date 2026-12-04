/**
 * Solana keys from the wallet's recovery phrase, derived the way Phantom,
 * Solflare and Backpack do it: SLIP-0010 ed25519 at m/44'/501'/0'/0'. So the
 * same 12 words open this Solana address in any of those apps.
 *
 * Pure: no network and no Node APIs, so the passkey page can bundle it as it
 * bundles src/signer/keys.ts.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { base58 } from "@scure/base";
import { mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

export const SOLANA_PATH = "m/44'/501'/0'/0'";
const HARDENED = 0x8000_0000;
const ED25519_SEED = new TextEncoder().encode("ed25519 seed");

/** An ed25519 key and the Solana address it controls. */
export interface SolanaKey {
  readonly address: string;
  readonly publicKey: Uint8Array;
  /** The 32-byte ed25519 secret. */
  readonly secret: Uint8Array;
}

/** SLIP-0010's ed25519 derivation: hardened steps only, as ed25519 allows nothing else. */
export function slip10Ed25519(seed: Uint8Array, path: string): { key: Uint8Array; chainCode: Uint8Array } {
  const steps = path.split("/");
  if (steps.shift() !== "m") throw new Error(`${path} isn't a derivation path.`);
  let node = hmac(sha512, ED25519_SEED, seed);
  for (const step of steps) {
    const m = /^(\d+)'$/.exec(step);
    if (!m) throw new Error(`ed25519 derives hardened steps only, so ${step} isn't allowed.`);
    const index = Number(m[1]);
    if (index >= HARDENED) throw new Error(`${step} is too large.`);
    const data = new Uint8Array(37);
    data.set(node.subarray(0, 32), 1);
    new DataView(data.buffer).setUint32(33, index + HARDENED);
    const next = hmac(sha512, node.subarray(32), data);
    node.fill(0);
    data.fill(0);
    node = next;
  }
  return { key: node.slice(0, 32), chainCode: node.slice(32) };
}

/** The Solana key of a BIP39 recovery phrase, at Phantom's path. */
export function deriveSolanaKey(mnemonic: string, passphrase = ""): SolanaKey {
  if (!validateMnemonic(mnemonic, wordlist)) throw new Error("That isn't a valid recovery phrase.");
  const seed = mnemonicToSeedSync(mnemonic, passphrase);
  const { key, chainCode } = slip10Ed25519(seed, SOLANA_PATH);
  seed.fill(0);
  chainCode.fill(0);
  return solanaKey(key);
}

/** The key for a 32-byte ed25519 secret. */
export function solanaKey(secret: Uint8Array): SolanaKey {
  if (secret.length !== 32) throw new Error("A Solana secret key is 32 bytes.");
  const publicKey = ed25519.getPublicKey(secret);
  return { address: base58.encode(publicKey), publicKey, secret };
}

/** Overwrites the secret. JavaScript can't promise the engine kept no copy, but this one is gone. */
export function wipeSolanaKey(key: SolanaKey | undefined): void {
  key?.secret.fill(0);
}

/** Whether `value` is a Solana address: base58 for exactly 32 bytes. */
export function isSolanaAddress(value: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return false;
  try {
    return base58.decode(value).length === 32;
  } catch {
    return false;
  }
}

/** The 32 bytes of a Solana address. Throws on anything that isn't one. */
export function addressBytes(address: string): Uint8Array {
  if (!isSolanaAddress(address)) throw new Error(`${address} isn't a Solana address.`);
  return base58.decode(address);
}
