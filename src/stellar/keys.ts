/**
 * Stellar keys from the wallet's recovery phrase, derived as SEP-0005 says and
 * LOBSTR, Freighter and xBull do it: SLIP-0010 ed25519 at m/44'/148'/0'. So
 * the same 12 words open this Stellar address in any of those apps.
 */
import { Keypair, StrKey } from "@stellar/stellar-base";
import { mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { slip10Ed25519 } from "../solana/keys.js";

export const STELLAR_PATH = "m/44'/148'/0'";

/** An ed25519 key and the Stellar account (G…) it controls. */
export interface StellarKey {
  readonly address: string;
  /** The 32-byte ed25519 secret. */
  readonly secret: Uint8Array;
}

/** The Stellar key of a BIP39 recovery phrase, at SEP-0005's first account. */
export function deriveStellarKey(mnemonic: string, passphrase = ""): StellarKey {
  if (!validateMnemonic(mnemonic, wordlist)) throw new Error("That isn't a valid recovery phrase.");
  const seed = mnemonicToSeedSync(mnemonic, passphrase);
  const { key, chainCode } = slip10Ed25519(seed, STELLAR_PATH);
  seed.fill(0);
  chainCode.fill(0);
  return { address: Keypair.fromRawEd25519Seed(Buffer.from(key)).publicKey(), secret: key };
}

/** The signing keypair. Made when it's needed and dropped after, so the secret lives in one buffer. */
export function stellarKeypair(key: StellarKey): Keypair {
  return Keypair.fromRawEd25519Seed(Buffer.from(key.secret));
}

/** Overwrites the secret. JavaScript can't promise the engine kept no copy, but this one is gone. */
export function wipeStellarKey(key: StellarKey | undefined): void {
  key?.secret.fill(0);
}

/** Whether `value` is a Stellar account address (G…), checksum included. */
export function isStellarAccount(value: string): boolean {
  return StrKey.isValidEd25519PublicKey(value);
}
