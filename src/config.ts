import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress } from "ethers/address";
import { EVM_CHAIN_IDS } from "./wallet/evm-chains.js";
import type { NairaFeePolicy } from "./wallet/types.js";

export type Network = "mainnet" | "regtest";
export type WalletBackend = "breez" | "wdk" | "fake";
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
  /**
   * Tron USDT balance (Tether WDK + GasFree), on when GASFREE_API_KEY and
   * GASFREE_API_SECRET are set. Mainnet pays on Tron; regtest on Nile.
   */
  tronUsdt?: { apiKey: string; apiSecret: string; tronGridKey?: string; indexerKey?: string };
  /**
   * USDT balance on EVM chains (Tether WDK), on when BITDRUM_EVM_CHAINS lists
   * chains ("all" or e.g. "arbitrum,polygon"). Mainnet only. EVM_RPC_<CHAIN>
   * replaces a chain's public RPC endpoint.
   */
  evmUsdt?: { chains: string[]; rpc: Record<string, string> };
  /** Swaps through Textile's RFQ venue, on when TEXTILE_LIVE_API is set and the EVM balance is on. Mainnet only. */
  textile?: { apiKey: string };
  /** Payouts from cNGN to Nigerian banks: its own switch, because this step hands funds to Textile and Busha. Needs `textile`. */
  nairaPayouts?: boolean;
  /** Bitdrum's fee on Naira payouts. Off until BITDRUM_NAIRA_FEE_ADDRESS names the wallet that collects it. */
  nairaFee?: NairaFeePolicy;
  /**
   * USDT to Nigerian banks through Paycrest, for every wallet or only those listed. `apiSecret` turns on its webhook.
   * `self` is the sender's ID check with Self (SELF_API_KEY, SELF_FLOW_ID, SELF_WEBHOOK_SECRET), which every Paycrest payout needs.
   */
  paycrest?: { apiKey: string; apiSecret?: string; wallets: "all" | string[]; self?: { apiKey: string; flowId: string; webhookSecret: string } };
  /** Moves USDT between Celo and BNB Smart Chain through Layerswap, for every wallet or only those listed. Mainnet only. */
  bridge?: { apiKey: string; wallets: "all" | string[] };
  /**
   * Hosted wallets that sign only in their owner's browser, so the server never
   * receives their keys: every wallet, or those whose EVM address is listed.
   */
  selfCustody?: { wallets: "all" | string[] };
  /**
   * Swaps on Solana through Jupiter, checked against CoinGecko's on-chain
   * data, for every wallet or only those whose EVM address is listed
   * (BITDRUM_SOLANA). Mainnet only. SOLANA_RPC_URL replaces the public RPC;
   * COINGECKO_API_KEY uses CoinGecko's paid API (else GeckoTerminal's free
   * one); JUPITER_API_KEY uses Jupiter's keyed host.
   */
  solana?: { wallets: "all" | string[]; rpc?: string; coingeckoKey?: string; jupiterKey?: string };
  /**
   * Remesso on Celo (BITDRUM_REMESSO: on, or a comma list of EVM addresses):
   * scheduled payments, payment requests and invoices, and x402. Mainnet,
   * with Celo among the EVM chains. Bitdrum takes no fee on any of it.
   */
  remesso?: { wallets: "all" | string[] };
  /**
   * The wallet's own Stellar address, for USDC on Stellar, moved to Celo or
   * BNB Smart Chain through Layerswap (BITDRUM_STELLAR: on, or a comma list of EVM addresses).
   * Mainnet, with moves on. Cracked Studios' sponsor account
   * (STELLAR_SPONSOR_SECRET) opens each address and its USDC trustline and
   * pays its network fees, so the wallet needs no XLM. At most
   * STELLAR_DAILY_OPENS addresses are opened a day (default 100).
   */
  stellar?: {
    wallets: "all" | string[];
    sponsorSecret: string;
    horizon?: string;
    rpc?: string;
    dailyOpens: number;
    /** Bitdrum's fee on each move from Stellar, collected by the sponsor account. */
    feePct: number;
  };
  /**
   * Bitdrum's own BNB account (BSC_GAS_SPONSOR_KEY), which sends a wallet the
   * BNB a transaction on BNB Smart Chain needs when it holds too little, paid
   * back in USDT or USDC by the wallet, at most BSC_GAS_DAILY_SENDS times a day
   * (default 100). Mainnet, with BNB Smart Chain in BITDRUM_EVM_CHAINS.
   */
  bscGas?: { privateKey: string; dailySends: number };
  /** Hosted mode: whose wallet this runtime is, so a provider's event can find their records. */
  hostedUser?: string;
  /** Cashback on deposits, paid in USDT on Celo from Bitdrum's own cashback wallet. Hosted mode only: set from `cashbackSetting`. */
  cashback?: CashbackConfig;
  /** Bills that Cracked Studios pays through FalconPay for USDT: airtime, data, TV and electricity. Hosted mode only: set from `billsSetting`. */
  bills?: BillsConfig;
}

export interface BillsConfig {
  /** FalconPay's API key (FALCONPAY_SECRET_KEY). */
  apiKey: string;
  /** Signs FalconPay's webhook events (FALCONPAY_WEBHOOK_SECRET). Without it an event only prompts a status check. */
  webhookSecret?: string;
  /**
   * Cracked Studios' bills wallet (BITDRUM_BILLS_KEY): it receives what users
   * pay and sends their refunds. The server spends from it without asking
   * anyone, so it should be swept often.
   */
  privateKey: string;
  address: string;
  /** Every wallet, or the EVM addresses of those that may pay bills (BITDRUM_BILLS). */
  wallets: "all" | string[];
  /** Where users pay: celo and bsc, as far as BITDRUM_EVM_CHAINS has them. */
  chains: string[];
}

export interface CashbackConfig {
  /**
   * The cashback wallet's key: a recovery phrase (its first account) or a
   * private key. The server spends from it without asking anyone, so the
   * wallet should hold little.
   */
  key: { type: "mnemonic"; mnemonic: string } | { type: "privateKey"; privateKey: string };
  /** The address that key opens, which pays every cashback. */
  address: string;
  /** Paid for each deposit that earns it. */
  usd: number;
  /** The smallest deposit that earns it. */
  minDepositUsd: number;
  /** The most paid across all wallets in any 24 hours. */
  dailyUsd: number;
  /** How often one wallet can earn it. */
  everySecs: number;
}

function oneOf<T extends string>(name: string, value: string | undefined, allowed: readonly T[], fallback: T): T {
  if (value === undefined || value === "") return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`${name} must be one of ${allowed.join(", ")} (got "${value}")`);
}

export function positiveInt(name: string, value: string | undefined, fallback: number): number {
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

const KNOWN_SETTINGS = [
  "NETWORK", "HOME", "WALLET", "KEYS", "PASSPHRASE", "APPROVAL", "NTFY_TOPIC", "DESKTOP_NOTIFY",
  "QUOTE_TTL_SECS", "APPROVAL_TTL_SECS", "PARTNER_FEE_PCT", "SECRET", "PUBLIC_URL", "MAX_ACTIVE_WALLETS", "IDLE_MINUTES", "TRUSTED_PROXY_IPS",
  "EVM_CHAINS", "NAIRA_PAYOUTS", "NAIRA_FEE_NGN", "NAIRA_FEE_RATE", "NAIRA_FEE_MAX_NGN", "NAIRA_FEE_PCT", "NAIRA_FEE_ADDRESS", "PAYCREST", "BRIDGE", "SELF_CUSTODY",
  "SOLANA", "STELLAR", "REMESSO", "ADMIN_KEY",
  "CASHBACK_KEY", "CASHBACK_SEED", "CASHBACK_ADDRESS", "CASHBACK_USD", "CASHBACK_MIN_DEPOSIT_USD", "CASHBACK_DAILY_USD", "CASHBACK_EVERY_HOURS",
  "BILLS", "BILLS_KEY",
  // Their names while only airtime was sold.
  "AIRTIME", "AIRTIME_KEY",
];

/**
 * Refuses to start on a misspelled setting (e.g. BITDRUM__HOME). Ignoring it
 * would silently fall back to defaults: the test network and an unpersisted
 * data directory.
 */
export function checkEnvNames(env: NodeJS.ProcessEnv = process.env): void {
  const unknown = Object.keys(env).filter(
    (k) => /^(BITDRUM|LIGHTPAY)_/.test(k) && !KNOWN_SETTINGS.includes(k.replace(/^(BITDRUM|LIGHTPAY)_/, "")),
  );
  if (unknown.length === 0) return;
  const hint = (k: string) => {
    const guess = `BITDRUM_${k.replace(/^(BITDRUM|LIGHTPAY)_+/, "").replace(/_+/g, "_")}`;
    return KNOWN_SETTINGS.includes(guess.slice("BITDRUM_".length)) ? `${k} (did you mean ${guess}?)` : k;
  };
  throw new Error(
    `Unknown setting${unknown.length > 1 ? "s" : ""}: ${unknown.map(hint).join(", ")}. ` +
      `Valid names: ${KNOWN_SETTINGS.map((n) => `BITDRUM_${n}`).join(", ")}.`,
  );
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
  // ntfy topics are public: whoever guesses the name reads the codes (audit M4).
  if (env.BITDRUM_NTFY_TOPIC && env.BITDRUM_NTFY_TOPIC.length < 20) {
    throw new Error("BITDRUM_NTFY_TOPIC must be at least 20 characters: anyone who guesses an ntfy topic can read its codes. Use a long random one.");
  }
  const walletBackend = oneOf("BITDRUM_WALLET", env.BITDRUM_WALLET, ["breez", "wdk", "fake"] as const, "breez");
  const evmUsdt = evmUsdtConfig(env);
  const textileKey = env.TEXTILE_LIVE_API?.trim();
  const nairaFee = nairaFeeConfig(env);
  const nairaOn = network === "mainnet" && !!evmUsdt && !!textileKey && env.BITDRUM_NAIRA_PAYOUTS?.trim() === "on";
  const paycrest = network === "mainnet" ? paycrestConfig(env, nairaOn, evmUsdt?.chains ?? []) : undefined;
  const bridge = network === "mainnet" ? bridgeConfig(env, evmUsdt?.chains ?? []) : undefined;
  const solana = network === "mainnet" ? solanaConfig(env) : undefined;
  const stellar = network === "mainnet" && bridge ? stellarConfig(env) : undefined;
  const remesso = network === "mainnet" && evmUsdt?.chains.includes("celo") ? walletList("BITDRUM_REMESSO", env.BITDRUM_REMESSO) : undefined;
  const selfCustody = selfCustodyConfig(env);
  const bscGas = network === "mainnet" && evmUsdt?.chains.includes("bsc") ? bscGasConfig(env).bscGas : undefined;
  return {
    network,
    walletBackend,
    // The same seed derives a different wallet under WDK, so its wallets live apart from Breez ones.
    dataDir: path.join(home, walletBackend === "wdk" ? `${network}-wdk` : network),
    keyMode: oneOf("BITDRUM_KEYS", env.BITDRUM_KEYS, ["passkey", "mnemonic"] as const, "passkey"),
    passphrase: env.BITDRUM_PASSPHRASE || undefined,
    breezApiKey: env.BREEZ_API_KEY || env.Breez_SDK || undefined,
    approvalMode: oneOf("BITDRUM_APPROVAL", env.BITDRUM_APPROVAL, ["auto", "passkey", "elicit", "code"] as const, "auto"),
    ntfyTopic: env.BITDRUM_NTFY_TOPIC || undefined,
    desktopNotify: env.BITDRUM_DESKTOP_NOTIFY !== "0" && process.platform === "darwin",
    quoteTtlSecs: positiveInt("BITDRUM_QUOTE_TTL_SECS", env.BITDRUM_QUOTE_TTL_SECS, 300),
    approvalTtlSecs: positiveInt("BITDRUM_APPROVAL_TTL_SECS", env.BITDRUM_APPROVAL_TTL_SECS, 600),
    partnerFeePct: percent("BITDRUM_PARTNER_FEE_PCT", env.BITDRUM_PARTNER_FEE_PCT, 0.5),
    tronUsdt: tronUsdtConfig(env, network),
    evmUsdt,
    ...(network === "mainnet" && evmUsdt && textileKey ? { textile: { apiKey: textileKey } } : {}),
    ...(nairaOn ? { nairaPayouts: true, ...(nairaFee ? { nairaFee } : {}), ...(paycrest ? { paycrest } : {}) } : {}),
    ...(bridge ? { bridge } : {}),
    ...(selfCustody ? { selfCustody } : {}),
    ...(solana ? { solana } : {}),
    ...(stellar ? { stellar } : {}),
    ...(remesso ? { remesso: { wallets: remesso } } : {}),
    ...(bscGas ? { bscGas } : {}),
  };
}

/** `BITDRUM_STELLAR` is `on` for every wallet, or a comma list of the EVM addresses of the wallets that get a Stellar address. */
function stellarConfig(env: NodeJS.ProcessEnv): AppConfig["stellar"] {
  const raw = env.BITDRUM_STELLAR?.trim();
  if (!raw || raw.toLowerCase() === "off") return undefined;
  let wallets: "all" | string[] = "all";
  if (raw.toLowerCase() !== "on") {
    try {
      wallets = [...new Set(raw.split(",").map((a) => getAddress(a.trim())))];
    } catch {
      throw new Error('BITDRUM_STELLAR must be "on" or a comma list of wallet addresses.');
    }
  }
  const sponsorSecret = env.STELLAR_SPONSOR_SECRET?.trim() ?? "";
  if (!/^S[A-Z2-7]{55}$/.test(sponsorSecret)) throw new Error("BITDRUM_STELLAR needs STELLAR_SPONSOR_SECRET: the secret key (S…) of the account that opens Stellar addresses and pays their fees.");
  const horizon = env.STELLAR_HORIZON_URL?.trim();
  const rpc = env.STELLAR_RPC_URL?.trim();
  for (const [name, url] of [["STELLAR_HORIZON_URL", horizon], ["STELLAR_RPC_URL", rpc]] as const) {
    if (url && !/^https:\/\//.test(url)) throw new Error(`${name} must be an https:// address.`);
  }
  return {
    wallets,
    sponsorSecret,
    ...(horizon ? { horizon } : {}),
    ...(rpc ? { rpc } : {}),
    dailyOpens: positiveInt("STELLAR_DAILY_OPENS", env.STELLAR_DAILY_OPENS, 100),
    feePct: percent("STELLAR_FEE_PCT", env.STELLAR_FEE_PCT, 0.5),
  };
}

/** BSC_GAS_SPONSOR_KEY: the private key of Bitdrum's BNB account. Never repeated in a message. */
function bscGasConfig(env: NodeJS.ProcessEnv): { bscGas?: AppConfig["bscGas"] } {
  const raw = env.BSC_GAS_SPONSOR_KEY?.trim();
  if (!raw) return {};
  const hex = raw.replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("BSC_GAS_SPONSOR_KEY must be a private key: 64 hexadecimal characters, with or without 0x.");
  return { bscGas: { privateKey: `0x${hex.toLowerCase()}`, dailySends: positiveInt("BSC_GAS_DAILY_SENDS", env.BSC_GAS_DAILY_SENDS, 100) } };
}

/** Whether the wallet with this EVM address gets a Stellar address. */
export function stellarFor(config: Pick<AppConfig, "stellar">, evmAddress: string | undefined): boolean {
  const s = config.stellar;
  if (!s) return false;
  if (s.wallets === "all") return true;
  return evmAddress !== undefined && s.wallets.includes(getAddress(evmAddress));
}

/** `BITDRUM_SOLANA` is `on` for every wallet, or a comma list of the EVM addresses of the wallets that get Solana. */
function solanaConfig(env: NodeJS.ProcessEnv): AppConfig["solana"] {
  const raw = env.BITDRUM_SOLANA?.trim();
  if (!raw || raw.toLowerCase() === "off") return undefined;
  let wallets: "all" | string[] = "all";
  if (raw.toLowerCase() !== "on") {
    try {
      wallets = [...new Set(raw.split(",").map((a) => getAddress(a.trim())))];
    } catch {
      throw new Error('BITDRUM_SOLANA must be "on" or a comma list of wallet addresses.');
    }
  }
  const rpc = env.SOLANA_RPC_URL?.trim();
  if (rpc && !/^https:\/\//.test(rpc)) throw new Error("SOLANA_RPC_URL must be an https:// address.");
  const coingeckoKey = env.COINGECKO_API_KEY?.trim();
  const jupiterKey = env.JUPITER_API_KEY?.trim();
  return { wallets, ...(rpc ? { rpc } : {}), ...(coingeckoKey ? { coingeckoKey } : {}), ...(jupiterKey ? { jupiterKey } : {}) };
}

/** `on` for every wallet, a comma list of EVM addresses, or unset/`off` for none. */
function walletList(name: string, value: string | undefined): "all" | string[] | undefined {
  const raw = value?.trim();
  if (!raw || raw.toLowerCase() === "off") return undefined;
  if (raw.toLowerCase() === "on") return "all";
  try {
    return [...new Set(raw.split(",").map((a) => getAddress(a.trim())))];
  } catch {
    throw new Error(`${name} must be "on" or a comma list of wallet addresses.`);
  }
}

/** Whether the wallet with this EVM address gets Remesso. */
export function remessoFor(config: Pick<AppConfig, "remesso">, evmAddress: string | undefined): boolean {
  const r = config.remesso;
  if (!r) return false;
  if (r.wallets === "all") return true;
  return evmAddress !== undefined && r.wallets.includes(getAddress(evmAddress));
}

/** Whether the wallet with this EVM address gets Solana. */
export function solanaFor(config: Pick<AppConfig, "solana">, evmAddress: string | undefined): boolean {
  const s = config.solana;
  if (!s) return false;
  if (s.wallets === "all") return true;
  return evmAddress !== undefined && s.wallets.includes(getAddress(evmAddress));
}

function evmUsdtConfig(env: NodeJS.ProcessEnv): AppConfig["evmUsdt"] {
  const raw = env.BITDRUM_EVM_CHAINS?.trim();
  if (!raw) return undefined;
  const chains = raw.toLowerCase() === "all" ? [...EVM_CHAIN_IDS] : [...new Set(raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
  const unknown = chains.filter((id) => !EVM_CHAIN_IDS.includes(id));
  if (unknown.length || chains.length === 0) {
    throw new Error(`BITDRUM_EVM_CHAINS: unknown chain ${unknown.join(", ") || "(none given)"}. Use "all" or a comma list of: ${EVM_CHAIN_IDS.join(", ")}.`);
  }
  const rpc: Record<string, string> = {};
  for (const id of chains) {
    const name = `EVM_RPC_${id.toUpperCase()}`;
    const url = env[name]?.trim();
    if (!url) continue;
    if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) throw new Error(`${name} must be an http(s) URL.`);
    rpc[id] = url;
  }
  return { chains, rpc };
}

/** A fee percentage within what the Breez partner portal allows (audit L12: NaN used to slip through). */
function percent(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 10) throw new Error(`${name} must be a percentage from 0 to 10 (got "${value}")`);
  return n;
}

/** A Naira amount in a setting, in kobo. */
function koboSetting(name: string, value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(value)) throw new Error(`${name} must be a Naira amount with at most two decimals (got "${value}")`);
  return Math.round(Number(value) * 100);
}

/**
 * 0.25% of each payout, at least ₦10 and at most ₦500, once an address is set
 * to collect it. BITDRUM_NAIRA_FEE_PCT is an older setting and is ignored, so a
 * leftover value can't change what people are charged.
 */
function nairaFeeConfig(env: NodeJS.ProcessEnv): AppConfig["nairaFee"] {
  const raw = env.BITDRUM_NAIRA_FEE_ADDRESS?.trim();
  const rate = env.BITDRUM_NAIRA_FEE_RATE?.trim();
  const min = env.BITDRUM_NAIRA_FEE_NGN?.trim();
  const max = env.BITDRUM_NAIRA_FEE_MAX_NGN?.trim();
  if (!raw) {
    if (rate || min || max) throw new Error("Set BITDRUM_NAIRA_FEE_ADDRESS to charge a fee on Naira payouts, or remove the other BITDRUM_NAIRA_FEE settings.");
    return undefined;
  }
  const value = percent("BITDRUM_NAIRA_FEE_RATE", rate, 0.25);
  const bps = Math.round(value * 100);
  if (Math.abs(bps - value * 100) > 1e-9) throw new Error(`BITDRUM_NAIRA_FEE_RATE can have at most two decimal places (got "${rate}")`);
  const minKobo = koboSetting("BITDRUM_NAIRA_FEE_NGN", min, 1_000);
  const maxKobo = koboSetting("BITDRUM_NAIRA_FEE_MAX_NGN", max, 50_000);
  if (minKobo > maxKobo) throw new Error("BITDRUM_NAIRA_FEE_NGN, the minimum fee, can't be above BITDRUM_NAIRA_FEE_MAX_NGN.");
  let address: string;
  try {
    address = getAddress(raw);
  } catch {
    throw new Error("BITDRUM_NAIRA_FEE_ADDRESS must be a valid wallet address (0x followed by 40 hex characters).");
  }
  if (/^0x0{40}$/.test(address)) throw new Error("BITDRUM_NAIRA_FEE_ADDRESS can't be the zero address.");
  return maxKobo === 0 || (bps === 0 && minKobo === 0) ? undefined : { bps, minKobo, maxKobo, address };
}

/** `BITDRUM_BRIDGE` is `on` for every wallet, or a comma list of the wallets allowed to move USDT between Celo and BNB Smart Chain. */
function bridgeConfig(env: NodeJS.ProcessEnv, chains: readonly string[]): AppConfig["bridge"] {
  const raw = env.BITDRUM_BRIDGE?.trim();
  if (!raw) return undefined;
  const apiKey = env.LAYERSWAP_API_KEY?.trim();
  if (!apiKey) throw new Error("BITDRUM_BRIDGE needs LAYERSWAP_API_KEY.");
  if (!chains.includes("celo") || !chains.includes("bsc")) throw new Error("BITDRUM_BRIDGE needs celo and bsc in BITDRUM_EVM_CHAINS.");
  let wallets: "all" | string[] = "all";
  if (raw.toLowerCase() !== "on") {
    try {
      wallets = [...new Set(raw.split(",").map((a) => getAddress(a.trim())))];
    } catch {
      throw new Error('BITDRUM_BRIDGE must be "on" or a comma list of wallet addresses.');
    }
  }
  return { apiKey, wallets };
}

/** `BITDRUM_SELF_CUSTODY` is `on` for every wallet, or a comma list of the EVM addresses of the wallets that sign only in the browser. */
function selfCustodyConfig(env: NodeJS.ProcessEnv): AppConfig["selfCustody"] {
  const raw = env.BITDRUM_SELF_CUSTODY?.trim();
  if (!raw) return undefined;
  if (raw.toLowerCase() === "on") return { wallets: "all" };
  try {
    return { wallets: [...new Set(raw.split(",").map((a) => getAddress(a.trim())))] };
  } catch {
    throw new Error('BITDRUM_SELF_CUSTODY must be "on" or a comma list of wallet addresses.');
  }
}

/** Whether the wallet with this EVM address signs only in its owner's browser. */
export function selfCustodyFor(config: Pick<AppConfig, "selfCustody">, evmAddress: string | undefined): boolean {
  const sc = config.selfCustody;
  if (!sc || !evmAddress) return false;
  if (sc.wallets === "all") return true;
  try {
    return sc.wallets.includes(getAddress(evmAddress));
  } catch {
    return false;
  }
}

/** `BITDRUM_PAYCREST` is `on` for every wallet, or a comma list of the wallets allowed to use it. */
function paycrestConfig(env: NodeJS.ProcessEnv, nairaOn: boolean, chains: readonly string[]): AppConfig["paycrest"] {
  const raw = env.BITDRUM_PAYCREST?.trim();
  if (!raw) return undefined;
  const apiKey = env.PAYCREST_API_KEY?.trim();
  if (!apiKey) throw new Error("BITDRUM_PAYCREST needs PAYCREST_API_KEY.");
  if (!nairaOn) throw new Error("BITDRUM_PAYCREST needs BITDRUM_NAIRA_PAYOUTS=on.");
  if (!chains.includes("celo") && !chains.includes("bsc")) throw new Error("BITDRUM_PAYCREST needs celo or bsc in BITDRUM_EVM_CHAINS.");
  let wallets: "all" | string[] = "all";
  if (raw.toLowerCase() !== "on") {
    try {
      wallets = [...new Set(raw.split(",").map((a) => getAddress(a.trim())))];
    } catch {
      throw new Error('BITDRUM_PAYCREST must be "on" or a comma list of wallet addresses.');
    }
  }
  const apiSecret = env.PAYCREST_API_SECRET?.trim();
  const self = selfCheckConfig(env);
  return { apiKey, ...(apiSecret ? { apiSecret } : {}), wallets, ...(self ? { self } : {}) };
}

/** Self's ID check for the Paycrest route: all three settings, or none. The webhook alone carries the document's code. */
function selfCheckConfig(env: NodeJS.ProcessEnv): NonNullable<AppConfig["paycrest"]>["self"] {
  const apiKey = env.SELF_API_KEY?.trim();
  const flowId = env.SELF_FLOW_ID?.trim();
  const webhookSecret = env.SELF_WEBHOOK_SECRET?.trim();
  if (!apiKey && !flowId && !webhookSecret) return undefined;
  if (!apiKey || !flowId || !webhookSecret) throw new Error("Set all of SELF_API_KEY, SELF_FLOW_ID and SELF_WEBHOOK_SECRET for Self's ID check, or none.");
  if (!/^sk_(test|live)_/.test(apiKey)) throw new Error("SELF_API_KEY must start with sk_live_ or sk_test_.");
  if (!webhookSecret.startsWith("whsec_")) throw new Error("SELF_WEBHOOK_SECRET must start with whsec_.");
  return { apiKey, flowId, webhookSecret };
}

function tronUsdtConfig(env: NodeJS.ProcessEnv, network: Network): AppConfig["tronUsdt"] {
  // GasFree issues separate testnet credentials; regtest runs on Tron's Nile testnet.
  const prefix = network === "mainnet" ? "" : "TESTNET_";
  const apiKey = env[`${prefix}GASFREE_API_KEY`] || undefined;
  const apiSecret = env[`${prefix}GASFREE_API_SECRET`] || undefined;
  if (!apiKey && !apiSecret) return undefined;
  if (!apiKey || !apiSecret) throw new Error(`Set both ${prefix}GASFREE_API_KEY and ${prefix}GASFREE_API_SECRET to enable the Tron USDT balance, or neither.`);
  return { apiKey, apiSecret, tronGridKey: env.TRONGRID_API_KEY || undefined, indexerKey: env.WDK_API_KEY || undefined };
}
