import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Network } from "../config.js";
import { UserError, errorMessage } from "../errors.js";
import { TRON_GASFREE_PINS } from "./pins.js";
import type { PageSigner } from "../signer/remote.js";
import type { ReadOnlyGasFree } from "./tron-remote.js";

/**
 * A Tron USDT balance on Tether's WDK (`@tetherto/wdk-wallet-tron-gasfree`):
 * the wallet's own key holds USDT at a GasFree address and pays TRC-20 USDT
 * without holding TRX. The provider's fee is paid in USDT.
 *
 * Sending is guarded by a journal on disk. GasFree authorizations carry a
 * nonce and expire after WDK's 5-minute deadline, but a resubmission after
 * the first one executed is a second payment. So a payment is journaled
 * before it is submitted, and never submitted again once its outcome might
 * be on the network. Its outcome is read back through the GasFree trace id,
 * or, if the submit response was lost, from the chain and the nonce.
 */

/** Payout route provider name: paid from the wallet's Tron USDT balance. */
export const TRON_USDT_PROVIDER = "tron-usdt";
export const USDT_DECIMALS = 6;
const UNIT = 10 ** USDT_DECIMALS;
/** WDK signs authorizations valid for 300 s; allow for clock skew and indexing. */
const AUTH_LIFETIME_SECS = 300;
const SETTLE_GRACE_SECS = 600;
const JOURNAL_FILE = "tron-usdt-sends.json";

interface TronNet {
  chainId: number;
  rpc: string;
  /** GasFree API base, ending in /tron or /nile; requests are signed with that prefix. */
  gasFree: string;
  prefix: "/tron" | "/nile";
  verifyingContract: string;
  /** Tether's USDT TRC-20 contract. Nile's is read from the provider's token list. */
  usdt?: string;
}

/** Bitdrum's regtest maps to Tron's Nile testnet. Addresses from GasFree's and WDK's docs. */
export const TRON_NETWORKS: Record<Network, TronNet> = {
  mainnet: {
    chainId: TRON_GASFREE_PINS.mainnet.chainId,
    rpc: "https://api.trongrid.io",
    gasFree: "https://open.gasfree.io/tron",
    prefix: "/tron",
    verifyingContract: TRON_GASFREE_PINS.mainnet.verifyingContract,
    usdt: TRON_GASFREE_PINS.mainnet.usdt,
  },
  regtest: {
    chainId: TRON_GASFREE_PINS.regtest.chainId,
    rpc: "https://nile.trongrid.io",
    gasFree: "https://open-test.gasfree.io/nile",
    prefix: "/nile",
    verifyingContract: TRON_GASFREE_PINS.regtest.verifyingContract,
  },
};

export interface GasFreeCredentials {
  apiKey: string;
  apiSecret: string;
}

/** The WDK account methods used here. `_ownerAccount` is private in WDK; the version is pinned. */
export interface GasFreeAccount {
  getAddress(): Promise<string>;
  getTokenBalance(token: string): Promise<bigint>;
  transfer(o: { token: string; recipient: string; amount: bigint }, c: { transferMaxFee: bigint }): Promise<{ hash: string; fee: bigint }>;
  dispose(): void;
  _ownerAccount: { getAddress(): Promise<string> };
}

/** GasFree's HTTP API, signed per its docs. Injected in tests. */
export type GasFreeRequest = (method: "GET" | "POST", path: string) => Promise<unknown>;
/** TRC-20 transfers out of an address since a time, from TronGrid. Injected in tests. */
export type Trc20Lookup = (address: string, token: string, sinceMs: number) => Promise<Array<{ txId: string; to: string; value: string; timestampMs: number }>>;

interface JournalEntry {
  recipient: string;
  units: string;
  maxFeeUnits: string;
  /** Recommended nonce when submitted: an authorization with it is ours (we are the account's only signer). */
  nonce: number;
  submittedAt: number;
  traceId?: string;
  /** Rejected before reaching the provider queue: nothing can execute. */
  notSent?: boolean;
  txHash?: string;
}

export interface TronSendStatus {
  status: "pending" | "completed" | "failed";
  txHash?: string;
  /** USDT delivered. */
  delivered?: number;
  /** USDT fee actually charged, when the provider reports it. */
  fee?: number;
}

interface GasFreeAddressInfo {
  gasFreeAddress: string;
  active: boolean;
  nonce: number;
  allowSubmit: boolean;
  assets?: Array<{ tokenAddress: string; frozen?: number | string }>;
}

export function usdtToUnits(usd: number): bigint {
  const units = Math.round(usd * UNIT);
  if (!Number.isSafeInteger(units) || units <= 0) throw new UserError("A USDT amount must be at least 0.000001.");
  return BigInt(units);
}

export const unitsToUsdt = (units: bigint | number | string): number => Number(units) / UNIT;

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** A Tron base58check address (T…, 0x41 prefix, valid checksum). */
export function isTronAddress(s: string): boolean {
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(s)) return false;
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(B58.indexOf(c));
  const bytes = Buffer.from(n.toString(16).padStart(50, "0"), "hex");
  if (bytes.length !== 25 || bytes[0] !== 0x41) return false;
  const sum = crypto.createHash("sha256").update(crypto.createHash("sha256").update(bytes.subarray(0, 21)).digest()).digest();
  return sum.subarray(0, 4).equals(bytes.subarray(21));
}

export function gasFreeRequester(net: TronNet, creds: GasFreeCredentials): GasFreeRequest {
  return async (method, apiPath) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = crypto.createHmac("sha256", creds.apiSecret).update(method + net.prefix + apiPath + timestamp).digest("base64");
    const res = await fetch(net.gasFree + apiPath, {
      method,
      headers: { "Content-Type": "application/json", Timestamp: String(timestamp), Authorization: `ApiKey ${creds.apiKey}:${signature}` },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as { code?: number; reason?: string; message?: string; data?: unknown };
    if (!res.ok || body.code !== 200) throw new Error(`GasFree ${apiPath}: ${body.reason ?? res.status} ${body.message ?? ""}`.trim());
    return body.data;
  };
}

export function tronGridLookup(net: TronNet, apiKey?: string): Trc20Lookup {
  return async (address, token, sinceMs) => {
    const url = new URL(`${net.rpc}/v1/accounts/${address}/transactions/trc20`);
    url.searchParams.set("only_from", "true");
    url.searchParams.set("contract_address", token);
    url.searchParams.set("min_timestamp", String(sinceMs));
    url.searchParams.set("limit", "200");
    const res = await fetch(url, { headers: apiKey ? { "TRON-PRO-API-KEY": apiKey } : {}, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`TronGrid answered ${res.status}`);
    const body = (await res.json()) as { data?: Array<{ transaction_id: string; to: string; value: string; block_timestamp: number }> };
    return (body.data ?? []).map((t) => ({ txId: t.transaction_id, to: t.to, value: t.value, timestampMs: t.block_timestamp }));
  };
}

/**
 * USDT decimal string to base units, exactly. The WDK Indexer reports
 * amounts in whole USDT ("255" is 255 USDT, checked against TronGrid's
 * 255000000), although its docs say base units.
 */
export function decimalToUnits(amount: string, decimals = USDT_DECIMALS): string {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(amount.trim());
  if (!m) throw new Error(`Unexpected amount "${amount}".`);
  const frac = (m[2] ?? "").padEnd(decimals, "0");
  if (frac.length > decimals && /[1-9]/.test(frac.slice(decimals))) throw new Error(`Amount "${amount}" has more than ${decimals} decimals.`);
  return (BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt(frac.slice(0, decimals) || "0")).toString();
}

/** TRC-20 USDT transfers out of an address from Tether's WDK Indexer (mainnet only; it has no Nile). */
export function wdkIndexerLookup(apiKey: string, fallback?: Trc20Lookup): Trc20Lookup {
  return async (address, token, sinceMs) => {
    try {
      const url = new URL(`https://wdk-api.tether.io/api/v1/tron/usdt/${address}/token-transfers`);
      url.searchParams.set("fromTs", String(sinceMs));
      url.searchParams.set("limit", "1000");
      const res = await fetch(url, { headers: { "x-api-key": apiKey }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`WDK Indexer answered ${res.status}`);
      const body = (await res.json()) as { transfers?: Array<{ transactionHash: string; from: string | null; to: string | null; amount: string; timestamp: number }> };
      return (body.transfers ?? [])
        .filter((t) => t.from === address && t.to)
        .map((t) => ({ txId: t.transactionHash, to: t.to!, value: decimalToUnits(t.amount), timestampMs: t.timestamp }));
    } catch (err) {
      if (fallback) return fallback(address, token, sinceMs);
      throw err;
    }
  };
}

export interface TronUsdtOptions {
  account: GasFreeAccount;
  request: GasFreeRequest;
  trc20: Trc20Lookup;
  usdt: string;
  dataDir: string;
  now?: () => number;
}

export class TronUsdt {
  private readonly account: GasFreeAccount;
  private readonly request: GasFreeRequest;
  private readonly trc20: Trc20Lookup;
  readonly usdt: string;
  private readonly journalPath: string;
  private readonly now: () => number;
  /** One send at a time: GasFree allows one pending authorization per account, and the journal is read-modify-write. */
  private turn: Promise<unknown> = Promise.resolve();
  private owner?: string;

  constructor(opts: TronUsdtOptions) {
    this.account = opts.account;
    this.request = opts.request;
    this.trc20 = opts.trc20;
    this.usdt = opts.usdt;
    this.journalPath = path.join(opts.dataDir, JOURNAL_FILE);
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** Derives the Tron account from the wallet's mnemonic (m/44'/195'/0'/0/0) and checks the provider supports USDT. */
  static async connect(
    o: { network: Network; credentials: GasFreeCredentials; dataDir: string; tronGridKey?: string; indexerKey?: string; log?: (m: string) => void } & (
      | { mnemonic: string }
      /** A self-custodial wallet: no mnemonic here; the owner's page signs each GasFree permit. */
      | { remote: { owner: string; page: PageSigner } }
    ),
  ): Promise<TronUsdt> {
    const net = TRON_NETWORKS[o.network];
    const request = gasFreeRequester(net, o.credentials);
    const [providers, tokens] = (await Promise.all([request("GET", "/api/v1/config/provider/all"), request("GET", "/api/v1/config/token/all")])) as [
      { providers?: Array<{ address: string }> },
      { tokens?: Array<{ tokenAddress: string; symbol: string; supported?: boolean }> },
    ];
    const serviceProvider = providers.providers?.[0]?.address;
    if (!serviceProvider) throw new Error("GasFree listed no service provider.");
    const listed = tokens.tokens?.find((t) => (net.usdt ? t.tokenAddress === net.usdt : t.symbol === "USDT"));
    if (!listed || listed.supported === false) throw new Error("GasFree doesn't support USDT on this network.");
    const wdkConfig = {
      chainId: net.chainId,
      provider: net.rpc,
      gasFreeProvider: net.gasFree,
      gasFreeApiKey: o.credentials.apiKey,
      gasFreeApiSecret: o.credentials.apiSecret,
      serviceProvider,
      verifyingContract: net.verifyingContract,
    };
    let account: GasFreeAccount;
    if ("remote" in o) {
      const { WalletAccountReadOnlyTronGasfree } = await import("@tetherto/wdk-wallet-tron-gasfree");
      const { RemoteGasFreeAccount } = await import("./tron-remote.js");
      const readOnly = new WalletAccountReadOnlyTronGasfree(o.remote.owner, wdkConfig as never) as unknown as ReadOnlyGasFree;
      account = new RemoteGasFreeAccount(readOnly, o.remote.owner, { chainId: net.chainId, serviceProvider, verifyingContract: net.verifyingContract }, o.remote.page);
    } else {
      const { default: WalletManagerTronGasfree } = await import("@tetherto/wdk-wallet-tron-gasfree");
      const manager = new WalletManagerTronGasfree(o.mnemonic, wdkConfig as never);
      account = (await manager.getAccount(0)) as unknown as GasFreeAccount;
    }
    if (typeof account._ownerAccount?.getAddress !== "function") throw new Error("This WDK Tron version isn't supported.");
    o.log?.(`Tron USDT (GasFree) connected (${o.network === "mainnet" ? "mainnet" : "Nile testnet"})`);
    const tronGrid = tronGridLookup(net, o.tronGridKey);
    // Mainnet lookups go through Tether's WDK Indexer when a key is set, with TronGrid behind it.
    const trc20 = o.network === "mainnet" && o.indexerKey ? wdkIndexerLookup(o.indexerKey, tronGrid) : tronGrid;
    return new TronUsdt({ account, request, trc20, usdt: listed.tokenAddress, dataDir: o.dataDir });
  }

  /** The address of the key that signs GasFree permits (not the GasFree deposit address). */
  async ownerAddress(): Promise<string> {
    return (this.owner ??= await this.account._ownerAccount.getAddress());
  }

  private async info(): Promise<GasFreeAddressInfo> {
    return (await this.request("GET", `/api/v1/address/${await this.ownerAddress()}`)) as GasFreeAddressInfo;
  }

  /** Where the human deposits USDT (TRC-20): the GasFree address, not the key's own address. */
  async depositAddress(): Promise<string> {
    return (await this.info()).gasFreeAddress;
  }

  /** Spendable USDT in token units: the GasFree address's balance less what in-progress transfers hold. */
  private async spendableUnits(): Promise<bigint> {
    const [info, bal] = await Promise.all([this.info(), this.account.getTokenBalance(this.usdt)]);
    const frozen = BigInt(info.assets?.find((a) => a.tokenAddress === this.usdt)?.frozen ?? 0);
    return bal > frozen ? bal - frozen : 0n;
  }

  async balance(): Promise<number> {
    return unitsToUsdt(await this.spendableUnits());
  }

  /** The provider's fee for one USDT transfer, in USDT, including a first-transfer activation fee. */
  async quoteFee(): Promise<{ fee: number; activation: number }> {
    const info = await this.info();
    const tokens = (await this.request("GET", "/api/v1/config/token/all")) as { tokens: Array<{ tokenAddress: string; transferFee: number | string; activateFee: number | string }> };
    const t = tokens.tokens.find((x) => x.tokenAddress === this.usdt);
    if (!t) throw new UserError("GasFree no longer lists USDT. Nothing was sent.");
    const activation = info.active ? 0n : BigInt(t.activateFee);
    return { fee: unitsToUsdt(BigInt(t.transferFee) + activation), activation: unitsToUsdt(activation) };
  }

  /** Throws a UserError unless `amount + fee` USDT is spendable now. */
  async assertFunds(amount: number, fee: number): Promise<void> {
    const have = await this.spendableUnits();
    const need = usdtToUnits(amount) + BigInt(Math.round(fee * UNIT));
    if (have < need) {
      throw new UserError(`Not enough Tron USDT: need ${unitsToUsdt(need)} USDT including the ${fee} USDT network fee, have ${unitsToUsdt(have)}. Top up with fund_wallet method tron_usdt.`);
    }
  }

  has(key: string): boolean {
    return key in this.readJournal();
  }

  /** Refused before submission: nothing can execute. */
  notSent(key: string): boolean {
    return this.readJournal()[key]?.notSent === true;
  }

  /**
   * Pays `amount` USDT to `recipient` once per `key`. Never resubmits a key
   * whose authorization may have reached GasFree: a retry returns its status.
   */
  send(key: string, recipient: string, amount: number, maxFee: number): Promise<TronSendStatus> {
    const run = this.turn.then(() => this.sendOnce(key, recipient, amount, maxFee));
    this.turn = run.catch(() => {});
    return run;
  }

  private async sendOnce(key: string, recipient: string, amount: number, maxFee: number): Promise<TronSendStatus> {
    const existing = this.readJournal()[key];
    if (existing && !existing.notSent) return this.status(key);
    if (!isTronAddress(recipient)) throw new UserError(`${recipient} isn't a valid Tron address. Nothing was sent.`);
    const units = usdtToUnits(amount);
    const maxFeeUnits = BigInt(Math.round(maxFee * UNIT));
    const info = await this.info();
    if (!info.allowSubmit) throw new UserError("Another Tron USDT payment is still being processed. Try again in a minute. Nothing was sent.");
    this.writeEntry(key, { recipient, units: units.toString(), maxFeeUnits: maxFeeUnits.toString(), nonce: info.nonce, submittedAt: this.now() });
    let traceId: string;
    try {
      // WDK rejects the transfer before signing if the provider's fee is now above the approved one.
      traceId = (await this.account.transfer({ token: this.usdt, recipient, amount: units }, { transferMaxFee: maxFeeUnits })).hash;
    } catch (err) {
      // Only a refusal we can prove happened before submission frees the payment; anything else stays journaled.
      if (await this.provablyNotSubmitted(info.nonce, err)) {
        this.writeEntry(key, { ...this.readJournal()[key]!, notSent: true });
        throw new UserError(`The Tron USDT payment was refused: ${errorMessage(err)}. Nothing was sent.`);
      }
      throw err;
    }
    this.writeEntry(key, { ...this.readJournal()[key]!, traceId });
    return { status: "pending" };
  }

  /**
   * WDK's own fee cap and token check throw before submitting, and GasFree's
   * documented validation rejections mean the authorization was refused, not
   * queued. Anything else (a 5xx, a timeout) may have been accepted. Either
   * way the nonce must be unchanged: a queued authorization advances it.
   */
  private async provablyNotSubmitted(nonce: number, err: unknown): Promise<boolean> {
    const refused = new RegExp(
      "exceeds the transfer max fee|is not supported by the gasfree provider|" +
        "\\b(ProviderAddressNotMatch|DeadlineExceeded|InvalidSignature|UnsupportedToken|TooManyPendingTransfer|" +
        "VersionNotSupported|NonceNotMatch|MaxFeeExceeded|InsufficientBalance)Exception\\b",
    ).test(errorMessage(err));
    if (!refused) return false;
    try {
      return (await this.info()).nonce === nonce;
    } catch {
      return false;
    }
  }

  /** The outcome of `key`'s payment. Throws when it can't be told yet. */
  async status(key: string): Promise<TronSendStatus> {
    const e = this.readJournal()[key];
    if (!e) throw new Error("No Tron USDT payment under this id.");
    if (e.notSent) return { status: "failed" };
    if (e.traceId) {
      const t = (await this.request("GET", `/api/v1/gasfree/${e.traceId}`)) as {
        state?: string; txnHash?: string; txnState?: string; amount?: number | string; txnAmount?: number | string; txnTotalFee?: number | string;
      };
      if (t.state === "SUCCEED" && t.txnHash) {
        this.writeEntry(key, { ...e, txHash: t.txnHash });
        return { status: "completed", txHash: t.txnHash, delivered: unitsToUsdt(t.txnAmount ?? t.amount ?? e.units), fee: t.txnTotalFee === undefined ? undefined : unitsToUsdt(t.txnTotalFee) };
      }
      if (t.state === "FAILED") return { status: "failed", txHash: t.txnHash || undefined };
      return { status: "pending" };
    }
    // The submit response was lost: look for the transfer on chain.
    const from = (await this.info()).gasFreeAddress;
    const claimed = new Set(Object.values(this.readJournal()).map((x) => x.txHash).filter(Boolean));
    const match = (await this.trc20(from, this.usdt, (e.submittedAt - 60) * 1000)).find(
      (t) => t.to === e.recipient && t.value === e.units && !claimed.has(t.txId),
    );
    if (match) {
      this.writeEntry(key, { ...e, txHash: match.txId });
      return { status: "completed", txHash: match.txId, delivered: unitsToUsdt(e.units) };
    }
    if (this.now() > e.submittedAt + AUTH_LIFETIME_SECS + SETTLE_GRACE_SECS) {
      // Expired and its nonce never used: the authorization can no longer execute.
      if ((await this.info()).nonce === e.nonce) return { status: "failed" };
      throw new Error("The Tron USDT payment's outcome can't be confirmed: its authorization was queued but no transfer is on chain. Check the GasFree address on a Tron explorer.");
    }
    return { status: "pending" };
  }

  private readJournal(): Record<string, JournalEntry> {
    if (!fs.existsSync(this.journalPath)) return {};
    return JSON.parse(fs.readFileSync(this.journalPath, "utf8")) as Record<string, JournalEntry>;
  }

  /** Durable before returning: the journal is what stops a second payment. */
  private writeEntry(key: string, entry: JournalEntry): void {
    const all = { ...this.readJournal(), [key]: entry };
    const tmp = `${this.journalPath}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(all, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.journalPath);
  }

  close(): void {
    this.account.dispose();
  }
}
