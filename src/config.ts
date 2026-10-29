import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type Network = "mainnet" | "regtest";
export type WalletBackend = "breez" | "fake";
export type KeyMode = "passkey" | "mnemonic";
export type ApprovalMode = "auto" | "passkey" | "elicit" | "code";

export interface AppConfig {
  network: Network;
  walletBackend: WalletBackend;
  /** Per-network directory holding the encrypted seed, SDK storage and SQLite DB. */
  dataDir: string;
  /** passkey: seed derived from a passkey (Breez passkey login). mnemonic: encrypted seed file, for headless use. */
  keyMode: KeyMode;
  passphrase?: string;
  breezApiKey?: string;
  approvalMode: ApprovalMode;
  /** ntfy.sh topic that receives confirmation codes as push notifications. */
  ntfyTopic?: string;
  /** Show confirmation codes as macOS desktop notifications. */
  desktopNotify: boolean;
  quoteTtlSecs: number;
  approvalTtlSecs: number;
  /**
   * Our fee on cross-chain payouts, in percent. Breez charges it per the
   * partner portal setting; this value is only used to label quotes and receipts.
   */
  partnerFeePct: number;
}

function oneOf<T extends string>(name: string, value: string | undefined, allowed: readonly T[], fallback: T): T {
  if (value === undefined || value === "") return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`${name} must be one of ${allowed.join(", ")} (got "${value}")`);
}

function positiveInt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer (got "${value}")`);
  return n;
}

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Loads `.env` from the package root or `src/` without overriding variables already set. */
export function loadEnvFiles(): void {
  for (const file of [path.join(PACKAGE_ROOT, ".env"), path.join(PACKAGE_ROOT, "src", ".env")]) {
    if (fs.existsSync(file)) process.loadEnvFile(file);
  }
  applyLegacyEnv();
}

/** Bitdrum was called LightPay: LIGHTPAY_* variables still work when the BITDRUM_* one isn't set. */
export function applyLegacyEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith("LIGHTPAY_")) continue;
    const modern = `BITDRUM_${key.slice("LIGHTPAY_".length)}`;
    if (env[modern] === undefined) env[modern] = value;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const network = oneOf("BITDRUM_NETWORK", env.BITDRUM_NETWORK, ["mainnet", "regtest"] as const, "regtest");
  const home = env.BITDRUM_HOME || path.join(os.homedir(), ".bitdrum");
  return {
    network,
    walletBackend: oneOf("BITDRUM_WALLET", env.BITDRUM_WALLET, ["breez", "fake"] as const, "breez"),
    dataDir: path.join(home, network),
    keyMode: oneOf("BITDRUM_KEYS", env.BITDRUM_KEYS, ["passkey", "mnemonic"] as const, "passkey"),
    passphrase: env.BITDRUM_PASSPHRASE || undefined,
    breezApiKey: env.BREEZ_API_KEY || env.Breez_SDK || undefined,
    approvalMode: oneOf("BITDRUM_APPROVAL", env.BITDRUM_APPROVAL, ["auto", "passkey", "elicit", "code"] as const, "auto"),
    ntfyTopic: env.BITDRUM_NTFY_TOPIC || undefined,
    desktopNotify: env.BITDRUM_DESKTOP_NOTIFY !== "0" && process.platform === "darwin",
    quoteTtlSecs: positiveInt("BITDRUM_QUOTE_TTL_SECS", env.BITDRUM_QUOTE_TTL_SECS, 300),
    approvalTtlSecs: positiveInt("BITDRUM_APPROVAL_TTL_SECS", env.BITDRUM_APPROVAL_TTL_SECS, 600),
    partnerFeePct: env.BITDRUM_PARTNER_FEE_PCT ? Number(env.BITDRUM_PARTNER_FEE_PCT) : 0.5,
  };
}
