/**
 * The wallet's keys, derived where the passkey is: in the human's browser on
 * the passkey page, and in Node only for tests and self-hosted use. Nothing in
 * here touches the network or the server, so the same code is bundled into
 * the page (scripts/build-signer.mjs) and tested in Node against WDK and
 * Breez, which must derive exactly the same addresses.
 *
 * - Breez wallets (every hosted wallet): the first 16 bytes of the PRF of the
 *   wallet's label are BIP39 entropy, 12 words (what Breez's PasskeyClient does).
 * - Native wallets: all 32 bytes of the PRF of WALLET_SALT, 24 words.
 * - EVM: BIP-44 m/44'/60'/0'/0/0 (WDK's WalletAccountEvm).
 * - Tron: BIP-44 m/44'/195'/0'/0/0 (WDK's GasFree owner account, index 0).
 */
import { HDKey } from "@scure/bip32";
import { createBase58check } from "@scure/base";
import { entropyToMnemonic, mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { computeAddress, hexlify } from "ethers";

export const EVM_PATH = "m/44'/60'/0'/0/0";
export const TRON_PATH = "m/44'/195'/0'/0/0";

/** A private key with the address it controls. */
export interface ChainKey {
  readonly address: string;
  readonly privateKey: Uint8Array;
}

export interface WalletKeys {
  readonly evm: ChainKey;
  readonly tron: ChainKey;
}

/** What a page may tell the server about a wallet: addresses only, never a key or the words. */
export interface WalletAddresses {
  evm: string;
  tron: string;
}

/** Breez's derivation: the first 16 bytes of the label's PRF as BIP39 entropy, 12 words. */
export function breezMnemonic(labelPrf: Uint8Array): string {
  if (labelPrf.length < 16) throw new Error("A passkey wallet key must be at least 16 bytes.");
  return entropyToMnemonic(labelPrf.subarray(0, 16), wordlist);
}

/** Bitdrum's native derivation: all 32 bytes of WALLET_SALT's PRF, 24 words. */
export function nativeMnemonic(walletPrf: Uint8Array): string {
  if (walletPrf.length !== 32) throw new Error("A passkey wallet key must be 32 bytes.");
  return entropyToMnemonic(walletPrf, wordlist);
}

/** The EVM and Tron keys of a BIP39 recovery phrase, at the paths WDK uses. */
export function deriveWalletKeys(mnemonic: string, passphrase = ""): WalletKeys {
  if (!validateMnemonic(mnemonic, wordlist)) throw new Error("That isn't a valid recovery phrase.");
  const root = HDKey.fromMasterSeed(mnemonicToSeedSync(mnemonic, passphrase));
  return { evm: evmKey(root.derive(EVM_PATH)), tron: tronKey(root.derive(TRON_PATH)) };
}

export function addressesOf(keys: WalletKeys): WalletAddresses {
  return { evm: keys.evm.address, tron: keys.tron.address };
}

/** Overwrites the key bytes. JavaScript can't promise the engine kept no copy, but this one is gone. */
export function wipe(keys: WalletKeys | undefined): void {
  if (!keys) return;
  keys.evm.privateKey.fill(0);
  keys.tron.privateKey.fill(0);
}

function privateKeyOf(node: HDKey): Uint8Array {
  if (!node.privateKey) throw new Error("The key couldn't be derived.");
  return Uint8Array.from(node.privateKey);
}

function evmKey(node: HDKey): ChainKey {
  const privateKey = privateKeyOf(node);
  return { address: computeAddress(hexlify(privateKey)), privateKey };
}

const base58check = createBase58check(sha256);

/** A Tron address is the EVM address's 20 bytes behind 0x41, in base58check. */
export function tronAddressFromEvm(evmAddress: string): string {
  const hex = evmAddress.toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{40}$/.test(hex)) throw new Error("Not an EVM address.");
  const bytes = new Uint8Array(21);
  bytes[0] = 0x41;
  for (let i = 0; i < 20; i++) bytes[i + 1] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return base58check.encode(bytes);
}

/** The 20 address bytes of a Tron address, as 0x-hex, for TIP-712 hashing. Throws on anything that isn't one. */
export function tronAddressToHex(address: string): string {
  const bytes = base58check.decode(address);
  if (bytes.length !== 21 || bytes[0] !== 0x41) throw new Error(`${address} isn't a Tron address.`);
  return "0x" + Array.from(bytes.subarray(1), (b) => b.toString(16).padStart(2, "0")).join("");
}

function tronKey(node: HDKey): ChainKey {
  const privateKey = privateKeyOf(node);
  return { address: tronAddressFromEvm(computeAddress(hexlify(privateKey))), privateKey };
}
