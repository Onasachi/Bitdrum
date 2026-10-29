import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { generateMnemonic, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

const SEED_FILE = "seed.enc.json";
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

interface EncryptedSeed {
  version: 1;
  kdf: "scrypt";
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  createdAt: string;
}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(passphrase, salt, 32, SCRYPT);
}

export function seedPath(dataDir: string): string {
  return path.join(dataDir, SEED_FILE);
}

export function hasSeed(dataDir: string): boolean {
  return fs.existsSync(seedPath(dataDir));
}

function requirePassphrase(passphrase: string | undefined): string {
  if (!passphrase || passphrase.length < 8) {
    throw new Error("LIGHTPAY_PASSPHRASE must be set (at least 8 characters). It encrypts the wallet seed on disk.");
  }
  return passphrase;
}

/** Creates a new 12-word mnemonic, encrypted with AES-256-GCM under a scrypt-derived key. */
export function createSeed(dataDir: string, passphrase: string | undefined): string {
  const pass = requirePassphrase(passphrase);
  if (hasSeed(dataDir)) throw new Error(`A wallet already exists at ${seedPath(dataDir)}; refusing to overwrite it.`);
  const mnemonic = generateMnemonic(wordlist, 128);
  writeSeed(dataDir, mnemonic, pass);
  return mnemonic;
}

export function importSeed(dataDir: string, passphrase: string | undefined, mnemonic: string): void {
  const pass = requirePassphrase(passphrase);
  if (hasSeed(dataDir)) throw new Error(`A wallet already exists at ${seedPath(dataDir)}; refusing to overwrite it.`);
  const words = mnemonic.trim().toLowerCase().split(/\s+/).join(" ");
  if (!validateMnemonic(words, wordlist)) throw new Error("That is not a valid BIP39 mnemonic.");
  writeSeed(dataDir, words, pass);
}

function writeSeed(dataDir: string, mnemonic: string, passphrase: string): void {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveKey(passphrase, salt), iv);
  const ciphertext = Buffer.concat([cipher.update(mnemonic, "utf8"), cipher.final()]);
  const file: EncryptedSeed = {
    version: 1,
    kdf: "scrypt",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(seedPath(dataDir), JSON.stringify(file, null, 2), { mode: 0o600, flag: "wx" });
}

export function loadSeed(dataDir: string, passphrase: string | undefined): string {
  const pass = requirePassphrase(passphrase);
  const file = seedPath(dataDir);
  if (!fs.existsSync(file)) throw new Error(`No wallet found at ${file}. Run \`lightpay-mcp setup\` first.`);
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as EncryptedSeed;
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    deriveKey(pass, Buffer.from(data.salt, "base64")),
    Buffer.from(data.iv, "base64"),
  );
  decipher.setAuthTag(Buffer.from(data.tag, "base64"));
  try {
    return Buffer.concat([decipher.update(Buffer.from(data.ciphertext, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Could not decrypt the wallet seed: wrong LIGHTPAY_PASSPHRASE?");
  }
}
