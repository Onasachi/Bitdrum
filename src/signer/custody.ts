/**
 * How a page that derived a wallet's keys proves it to the server without
 * handing over the keys or the words. Shared by the page (which builds the
 * proof) and the server (which checks it), so both use the same bytes.
 *
 * - `walletCheckOf`: the commitment made at registration, SHA-256 over the
 *   words. The 12 words carry 128 bits, so the hash reveals nothing usable.
 *   It proves the page derived the same wallet as at registration.
 * - Possession proofs: the EVM and Tron keys each sign a digest over the
 *   server's fresh nonce and the addresses, so a page can't claim addresses
 *   whose keys it doesn't hold, and an old answer can't be replayed.
 *
 * The server accepts addresses only together with a passkey approval checked
 * against the stored public key, which nobody without the passkey can make.
 */
import { signAsync } from "@noble/secp256k1";
import { sha256 } from "@noble/hashes/sha2.js";
import { Signature, getAddress, getBytes, keccak256, recoverAddress, toBeHex, toUtf8Bytes } from "ethers";
import { tronAddressFromEvm, type WalletAddresses, type WalletKeys } from "./keys.js";

/** What the server asks a page for when it approves with custody. */
export interface CustodyRequest {
  /** 32 random bytes, hex: the possession proofs sign over it. */
  nonce: string;
  /** How many bytes of the wallet PRF are entropy: 16 for Breez wallets (12 words), 32 for native ones (24). */
  bytes: 16 | 32;
}

/** What a page answers: public data only. Never the PRF, the words or a key. */
export interface CustodyAnswer {
  addresses: WalletAddresses;
  /** `walletCheckOf` the derived words, hex. */
  walletCheck: string;
  proofs: { evm: string; tron: string };
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** The registration commitment to a wallet's words (src/passkey/index.ts `walletCheck`, mnemonic case). */
export function walletCheckOf(mnemonic: string, passphrase = ""): string {
  return hex(sha256(toUtf8Bytes(`bitdrum/wallet-check/v1\nmnemonic\n${mnemonic}\n${passphrase}`)));
}

/** The digest both keys sign: the nonce and the addresses they claim. */
export function custodyDigest(nonce: string, addresses: WalletAddresses): string {
  if (!/^[0-9a-f]{64}$/.test(nonce)) throw new Error("A custody nonce is 32 bytes of hex.");
  return keccak256(toUtf8Bytes(`bitdrum/custody/v1\n${nonce}\n${getAddress(addresses.evm)}\n${addresses.tron}`));
}

async function signDigest(digest: string, privateKey: Uint8Array): Promise<string> {
  const s = await signAsync(getBytes(digest), privateKey, { lowS: true });
  return Signature.from({ r: toBeHex(s.r, 32), s: toBeHex(s.s, 32), v: 27 + s.recovery! }).serialized;
}

/** The page's answer for keys it just derived. */
export async function custodyAnswer(keys: WalletKeys, mnemonic: string, req: CustodyRequest): Promise<CustodyAnswer> {
  const addresses = { evm: keys.evm.address, tron: keys.tron.address };
  const digest = custodyDigest(req.nonce, addresses);
  return {
    addresses,
    walletCheck: walletCheckOf(mnemonic),
    proofs: { evm: await signDigest(digest, keys.evm.privateKey), tron: await signDigest(digest, keys.tron.privateKey) },
  };
}

/**
 * The server's check of a page's answer: the commitment matches the wallet
 * registered, and each key signed this nonce. Throws on anything else.
 */
export function checkCustodyAnswer(answer: unknown, nonce: string, expectedWalletCheck: string): WalletAddresses {
  const a = answer as Partial<CustodyAnswer> | null;
  const evm = a?.addresses?.evm;
  const tron = a?.addresses?.tron;
  if (typeof evm !== "string" || typeof tron !== "string" || typeof a?.walletCheck !== "string" || typeof a.proofs?.evm !== "string" || typeof a.proofs?.tron !== "string") {
    throw new Error("the page's answer is malformed");
  }
  if (!/^[0-9a-f]{64}$/.test(a.walletCheck) || a.walletCheck !== expectedWalletCheck.toLowerCase()) throw new Error("the page derived a different wallet than this one");
  let addresses: WalletAddresses;
  try {
    addresses = { evm: getAddress(evm), tron };
  } catch {
    throw new Error("the page's answer is malformed");
  }
  const digest = custodyDigest(nonce, addresses);
  let evmSigner: string;
  let tronSigner: string;
  try {
    evmSigner = recoverAddress(digest, a.proofs.evm);
    tronSigner = tronAddressFromEvm(recoverAddress(digest, a.proofs.tron));
  } catch {
    throw new Error("the page's key proofs can't be read");
  }
  if (evmSigner !== addresses.evm) throw new Error("the page doesn't hold the EVM key it claims");
  if (tronSigner !== addresses.tron) throw new Error("the page doesn't hold the Tron key it claims");
  return addresses;
}
