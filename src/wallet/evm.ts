import fs from "node:fs";
import path from "node:path";
import { mnemonicToSeedSync } from "@scure/bip39";
import { Interface, Transaction, Wallet, formatUnits, getAddress, getBytes, hexlify, parseUnits, randomBytes, type TransactionRequest } from "ethers";
import { UserError, errorMessage } from "../errors.js";
import { CIP64_TYPE, cip64Unsigned, parseCip64, signCip64, type Cip64Tx } from "./celo-tx.js";
import { EVM_CHAINS, OP_GAS_PRICE_ORACLE, withVariants, type EvmChain } from "./evm-chains.js";
import type { EvmUsdtChainBalance, FeeChoice, WalletSeed } from "./types.js";
import { INVOICE_DOMAIN, INVOICE_TYPES, invoiceTypedData, type SignedInvoice, type UnsignedInvoice } from "remesso-sdk";

/**
 * A USDT balance on EVM chains through Tether's WDK (`@tetherto/wdk-wallet-evm`).
 * The wallet's own key (m/44'/60'/0'/0/0) holds USDT at one address on every
 * chain and pays each chain's network fee in that chain's gas coin. Stable's
 * gas coin is USDT0 itself, and Celo takes CELO or, through a fee-currency
 * transaction, USDT.
 *
 * Sending is guarded by a journal on disk, one file per payment. A payment's
 * transaction is signed, journaled with its hash and nonce, and only then
 * broadcast. Retries only rebroadcast that same signed transaction, so a
 * payment executes at most once: every copy carries the same nonce. It counts
 * as failed only when the network refused it on its one first broadcast (it
 * is then never broadcast again), when it reverted, or when another
 * transaction took its nonce, after which it can never execute.
 */

const GAS_DECIMALS = 18;
/** Headroom over the gas estimate: Arbitrum's includes an L1 part that moves between quote and inclusion. */
const GAS_LIMIT_PCT = 130n;
/**
 * Our nonce is used but ours has no receipt. Usually that's a node running
 * behind, and calling a paid transaction failed invites paying twice, so it
 * takes this long before a payment counts as failed.
 */
const NONCE_TAKEN_GRACE_SECS = 24 * 3600;
const JOURNAL_DIR = "evm-usdt-sends";
/** A pending transaction is rebroadcast at most this often while its status is polled. */
const REBROADCAST_SECS = 30;
/** Each chain is its own host, so this only needs to keep one hung endpoint from holding up the rest. */
const BALANCE_CONCURRENCY = 12;
/** How long a balance read waits for all chains together: get_balance must not wait on the slowest public RPC. */
const BALANCE_TIMEOUT_MS = 8_000;

const ERC20 = new Interface([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);
const GAS_ORACLE = new Interface(["function getL1Fee(bytes data) view returns (uint256)"]);
/** Multicall3, at the same address on every chain that has it (Celo and BNB Smart Chain do). */
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const MULTICALL = new Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);

/** A JSON-RPC error answer: the node processed the request and refused it. */
export class RpcError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

export interface EvmFees {
  /** EIP-1559 chains: the latest block's base fee, and the tip to offer. */
  baseFee?: bigint;
  tip?: bigint;
  gasPrice: bigint;
}

export interface EvmReceipt {
  status: number;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  /** L1 data fee charged on top of gas (OP Stack), else 0. */
  l1Fee: bigint;
  /** The transaction's event logs. */
  logs?: Array<{ address: string; topics: string[]; data: string }>;
}

/** The chain calls used here. `jsonRpc` in production; a fake chain in tests. */
export interface EvmRpc {
  balance(address: string): Promise<bigint>;
  tokenBalance(token: string, address: string): Promise<bigint>;
  allowance(token: string, owner: string, spender: string): Promise<bigint>;
  /** A read-only contract call, at a given block when one is named. */
  call(to: string, data: string, block?: number): Promise<string>;
  /** The newest block this node has. */
  head(): Promise<{ number: number; timestamp: number }>;
  /** The code at an address: "0x" for a plain wallet. */
  code(address: string): Promise<string>;
  nonce(address: string, tag: "latest" | "pending"): Promise<number>;
  /** With `feeCurrency`, includes the gas that currency's fee handling costs. */
  estimateGas(tx: { from: string; to: string; data: string; feeCurrency?: string }): Promise<bigint>;
  /** With `feeCurrency`, every price is in that currency's units. */
  fees(feeCurrency?: string): Promise<EvmFees>;
  l1Fee(unsignedTx: string): Promise<bigint>;
  sendRaw(raw: string): Promise<void>;
  receipt(hash: string): Promise<EvmReceipt | null>;
  /** The block a known transaction was mined in; null while pending; undefined if the node doesn't know it. */
  txBlock(hash: string): Promise<number | null | undefined>;
}

export function jsonRpc(url: string, timeoutMs = 15_000): EvmRpc {
  const host = new URL(url).host; // never log the full URL: it may carry an API key
  let id = 0;
  const call = async (method: string, params: unknown[]): Promise<unknown> => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await res.json().catch(() => undefined)) as { result?: unknown; error?: { message?: string; code?: number } } | undefined;
    if (body?.error) throw new RpcError(body.error.message ?? `error ${body.error.code}`, body.error.code);
    if (!res.ok || !body || !("result" in body)) throw new Error(`${host} answered ${res.status} to ${method}`);
    return body.result;
  };
  const big = (v: unknown) => {
    if (typeof v !== "string" || !/^0x[0-9a-f]+$/i.test(v)) throw new Error(`${host}: unexpected value ${JSON.stringify(v)}`);
    return BigInt(v);
  };
  const ethCall = async (to: string, data: string, block?: number) => call("eth_call", [{ to, data }, block === undefined ? "latest" : `0x${block.toString(16)}`]);
  return {
    balance: async (address) => big(await call("eth_getBalance", [address, "latest"])),
    tokenBalance: async (token, address) => big(await ethCall(token, ERC20.encodeFunctionData("balanceOf", [address]))),
    allowance: async (token, owner, spender) => big(await ethCall(token, ERC20.encodeFunctionData("allowance", [owner, spender]))),
    async call(to, data, block) {
      const out = await ethCall(to, data, block);
      if (typeof out !== "string") throw new Error(`${host}: unexpected call result`);
      return out;
    },
    async head() {
      const b = (await call("eth_getBlockByNumber", ["latest", false])) as { number?: string; timestamp?: string } | null;
      if (!b?.number || !b.timestamp) throw new Error(`${host}: no latest block`);
      return { number: Number(big(b.number)), timestamp: Number(big(b.timestamp)) };
    },
    async code(address) {
      const out = await call("eth_getCode", [address, "latest"]);
      if (typeof out !== "string") throw new Error(`${host}: unexpected code result`);
      return out;
    },
    nonce: async (address, tag) => Number(big(await call("eth_getTransactionCount", [address, tag]))),
    estimateGas: async (tx) => big(await call("eth_estimateGas", [{ ...tx, value: "0x0" }])),
    async fees(feeCurrency) {
      if (feeCurrency) {
        // Asked in the fee currency, because a block's own base fee is in CELO. Its gas price is base fee + tip.
        const [price, tip] = await Promise.all([call("eth_gasPrice", [feeCurrency]).then(big), call("eth_maxPriorityFeePerGas", [feeCurrency]).then(big)]);
        if (tip >= price) throw new Error(`${host}: fee currency tip ${tip} isn't below its gas price ${price}`);
        return { baseFee: price - tip, tip, gasPrice: price };
      }
      const [block, gasPrice] = (await Promise.all([call("eth_getBlockByNumber", ["latest", false]), call("eth_gasPrice", [])])) as [{ baseFeePerGas?: string } | null, string];
      const price = big(gasPrice);
      if (!block?.baseFeePerGas) return { gasPrice: price };
      const baseFee = big(block.baseFeePerGas);
      const tip = await call("eth_maxPriorityFeePerGas", []).then(big, () => (price > baseFee ? price - baseFee : 0n));
      return { baseFee, tip, gasPrice: price };
    },
    l1Fee: async (unsignedTx) => {
      const out = await ethCall(OP_GAS_PRICE_ORACLE, GAS_ORACLE.encodeFunctionData("getL1Fee", [unsignedTx]));
      return out === "0x" ? 0n : big(out);
    },
    sendRaw: async (raw) => void (await call("eth_sendRawTransaction", [raw])),
    async receipt(hash) {
      const r = (await call("eth_getTransactionReceipt", [hash])) as { status?: string; gasUsed: string; effectiveGasPrice?: string; l1Fee?: string; logs?: EvmReceipt["logs"] } | null;
      if (!r) return null;
      return { status: Number(big(r.status ?? "0x0")), gasUsed: big(r.gasUsed), effectiveGasPrice: big(r.effectiveGasPrice ?? "0x0"), l1Fee: r.l1Fee ? big(r.l1Fee) : 0n, logs: r.logs };
    },
    async txBlock(hash) {
      const t = (await call("eth_getTransactionByHash", [hash])) as { blockNumber?: string | null } | null;
      if (!t) return undefined;
      return t.blockNumber ? Number(big(t.blockNumber)) : null;
    },
  };
}

/** Signs fully specified transactions. WDK's account, constructed without a provider, signs offline. */
export interface EvmSigner {
  readonly address: string;
  signTransaction(tx: EvmTx): Promise<string>;
  signTypedData(data: { domain: Record<string, unknown>; types: Record<string, Array<{ name: string; type: string }>>; message: Record<string, unknown> }): Promise<string>;
  dispose(): void;
}

export type FeePerGas = { type: 2; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | { type: 0; gasPrice: bigint };

interface EvmTxBase {
  chainId: number;
  nonce: number;
  to: string;
  value: bigint;
  data: string;
  gasLimit: bigint;
}

export type EvmTx =
  | (EvmTxBase & { type: 0; gasPrice: bigint })
  | (EvmTxBase & { type: 2; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint })
  | (Cip64Tx & { type: typeof CIP64_TYPE });

/** A priced payment, ready to sign. */
export interface EvmQuote {
  chain: EvmChain;
  recipient: string;
  units: bigint;
  gasLimit: bigint;
  feePerGas: FeePerGas;
  l1Fee: bigint;
  /** The most it can cost, in 18-decimal units of `feeAsset`: what the human approves. */
  maxFee: bigint;
  /** What pays the fee: the chain's gas coin, or USDT. */
  feeAsset: string;
  /** Set when gas is charged in USDT through this adapter (Celo). */
  feeCurrency?: string;
  /** A contract call to sign instead of a USDT transfer. */
  call?: { to: string; data: string };
}

interface EvmPrice {
  gasLimit: bigint;
  feePerGas: FeePerGas;
  l1Fee: bigint;
  maxFee: bigint;
  /** What the sender must hold in the fee asset for the network to take it. */
  gasNeed: bigint;
}

export interface EvmSendStatus {
  status: "pending" | "completed" | "failed";
  txHash?: string;
  /** USDT delivered. */
  delivered?: number;
  /** Fee actually paid, in 18-decimal units of the asset it was charged in. */
  feePaid?: bigint;
  /** Our nonce is used and there's no receipt for ours. It may have mined on a node we can't see yet, so this is never final. */
  nonceTaken?: boolean;
}

export type EvmChainBalance = EvmUsdtChainBalance;

interface JournalEntry {
  chain: string;
  recipient: string;
  units: string;
  nonce: number;
  txHash: string;
  raw: string;
  maxFee: string;
  /** What `maxFee` and `outcome.feePaid` are in. */
  feeAsset?: string;
  submittedAt: number;
  /** Refused on its first broadcast: never broadcast again, so it can never execute. */
  notSent?: boolean;
  /** When another transaction was first seen holding this one's nonce. */
  nonceTakenAt?: number;
  outcome?: { status: "completed" | "failed"; feePaid?: string };
}

/** USD per gas coin, keyed by CoinGecko id. Missing ids: no price. */
export type GasUsdPrices = (ids: string[]) => Promise<Record<string, number>>;

/** Gas coin prices from CoinGecko's public API, cached for 5 minutes. Fees still work without them. */
export function coingeckoPrices(ttlMs = 5 * 60_000): GasUsdPrices {
  const cache = new Map<string, { usd: number; at: number }>();
  return async (ids) => {
    const fresh = (id: string) => (cache.get(id)?.at ?? 0) > Date.now() - ttlMs;
    const missing = ids.filter((id) => id !== "usd" && !fresh(id));
    if (missing.length) {
      try {
        const res = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${missing.map(encodeURIComponent).join(",")}&vs_currencies=usd`, { signal: AbortSignal.timeout(5_000) });
        if (res.ok) {
          const body = (await res.json()) as Record<string, { usd?: number }>;
          for (const [id, v] of Object.entries(body)) if (typeof v.usd === "number" && v.usd > 0) cache.set(id, { usd: v.usd, at: Date.now() });
        }
      } catch {
        // Prices only label fees in dollars.
      }
    }
    const out: Record<string, number> = {};
    for (const id of ids) {
      if (id === "usd") out[id] = 1;
      else if (cache.has(id)) out[id] = cache.get(id)!.usd;
    }
    return out;
  };
}

/** A checksummed EVM address. Mixed case must carry a valid EIP-55 checksum. */
export function checksumAddress(address: string): string {
  try {
    return getAddress(address);
  } catch {
    throw new UserError(`${address} isn't a valid EVM address (bad checksum). Check it with the recipient.`);
  }
}

/** Token base units for a dollar amount, exactly (USDT is 6 decimals, 18 on BSC). */
export function usdtUnits(amount: number, decimals: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) throw new UserError("A USDT amount must be positive.");
  const units = parseUnits(amount.toFixed(Math.min(decimals, 6)), decimals);
  if (units <= 0n) throw new UserError("A USDT amount must be at least 0.000001.");
  return units;
}

export const unitsToNumber = (units: bigint | string, decimals: number): number => Number(formatUnits(BigInt(units), decimals));

/** A gas-coin amount as plain decimals, never in exponent notation. */
export const gasText = (wei: bigint): string => formatUnits(wei, GAS_DECIMALS).replace(/\.0$/, "");

/** An approved fee (gas coin, as shown) back to wei, never above what was shown. */
export function gasToWei(amount: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) throw new UserError("The approved network fee is missing.");
  return parseUnits(amount.toFixed(GAS_DECIMALS), GAS_DECIMALS);
}

/** Rounds up to 3 significant digits, so the cap the human approves reads cleanly and survives a round trip through a number. */
export function roundUpFee(wei: bigint): bigint {
  const digits = wei.toString().length;
  if (digits <= 3) return wei;
  const step = 10n ** BigInt(digits - 3);
  return ((wei + step - 1n) / step) * step;
}

/** The wallet seed as WDK's BIP-32 master seed: BIP-39 (with any passphrase) for a mnemonic, the raw bytes for entropy. */
export function evmMasterSeed(seed: WalletSeed): Uint8Array {
  if (seed.type === "mnemonic") return mnemonicToSeedSync(seed.mnemonic, seed.passphrase ?? "");
  const bytes = Uint8Array.from(seed as unknown as number[]);
  if (bytes.length < 16 || bytes.length > 64) throw new Error("This wallet's seed can't derive an EVM key.");
  return bytes;
}

/** WDK's EVM account at m/44'/60'/0'/0/0. Built without a provider, it only signs: network calls go through each chain's RPC client. */
export async function wdkSigner(seed: WalletSeed): Promise<EvmSigner> {
  const { WalletAccountEvm } = await import("@tetherto/wdk-wallet-evm");
  const account = new WalletAccountEvm(evmMasterSeed(seed));
  return {
    address: await account.getAddress(),
    signTransaction: async (tx) => {
      if (tx.type !== CIP64_TYPE) return account.signTransaction(tx as never);
      const key = account.keyPair?.privateKey;
      if (!key) throw new Error("The EVM account is closed.");
      return signCip64(tx, key);
    },
    signTypedData: (data) => account.signTypedData(data as never),
    dispose: () => account.dispose(),
  };
}

/**
 * Signs with a raw private key, for a wallet set up by its key rather than
 * a recovery phrase (Bitdrum's cashback wallet). Celo's fee-currency
 * transactions are signed the same way as the WDK signer signs them.
 */
export function keySigner(privateKey: string): EvmSigner {
  const wallet = new Wallet(privateKey);
  const key = getBytes(privateKey);
  return {
    address: wallet.address,
    signTransaction: (tx) => (tx.type === CIP64_TYPE ? signCip64(tx, key) : wallet.signTransaction(tx as TransactionRequest)),
    signTypedData: (data) => wallet.signTypedData(data.domain, data.types, data.message),
    dispose: () => key.fill(0),
  };
}

/** How a fee approved in `asset` gets paid on this chain. */
export function feeChoice(c: EvmChain, asset: string): FeeChoice {
  if (asset === c.gas) return "native";
  if (asset === "USDT" && c.feeCurrency) return "usdt";
  throw new UserError(`${c.name} doesn't charge its network fee in ${asset}. Nothing was sent; quote again.`);
}

/** A transaction's bytes before signing, which is what an L1 fee oracle prices. */
const unsignedBytes = (tx: EvmTx): string => (tx.type === CIP64_TYPE ? cip64Unsigned(tx) : Transaction.from(tx).unsignedSerialized);

/** Errors from eth_sendRawTransaction that mean the node refused the transaction: it is in no mempool. */
const REFUSED = new RegExp(
  [
    "insufficient funds", "nonce too low", "nonce too high", "intrinsic gas too low", "exceeds block gas limit", "gas limit reached",
    "transaction underpriced", "replacement transaction underpriced", "fee cap less than block base fee", "max fee per gas less than block base fee",
    "max priority fee per gas higher than max fee per gas", "tip higher than fee cap", "invalid sender", "invalid chain id",
    "only replay-protected", "exceeds the configured cap", "oversized data",
    // Celo's fee-currency transactions, worded as its mainnet nodes answer them.
    "insufficient fee-currency balance", "unregistered fee-currency",
  ].join("|"),
  "i",
);
const ALREADY_KNOWN = /already known|known transaction|already imported|already exists|alreadyknown/i;

export interface EvmUsdtOptions {
  signer: EvmSigner;
  chains: EvmChain[];
  rpc: (chain: EvmChain) => EvmRpc;
  dataDir: string;
  now?: () => number;
  /** Other tokens to read with the balance, by chain name. */
  tokens?: Readonly<Record<string, ReadonlyArray<{ symbol: string; address: string; decimals: number; gasCoin?: boolean }>>>;
  log?: (msg: string) => void;
}

export class EvmUsdt {
  readonly address: string;
  readonly chains: readonly EvmChain[];
  private readonly signer: EvmSigner;
  readonly rpcFor: (chain: EvmChain) => EvmRpc;
  private readonly tokens: NonNullable<EvmUsdtOptions["tokens"]>;
  private readonly log?: (msg: string) => void;
  private readonly dir: string;
  private readonly now: () => number;
  /** One send at a time: a nonce is read, signed and journaled before the next payment reads one. */
  private turn: Promise<unknown> = Promise.resolve();
  /** When each pending payment last reached a node. */
  private readonly broadcastAt = new Map<string, number>();

  constructor(opts: EvmUsdtOptions) {
    this.signer = opts.signer;
    this.address = getAddress(opts.signer.address);
    this.chains = opts.chains;
    this.rpcFor = opts.rpc;
    this.tokens = opts.tokens ?? {};
    this.log = opts.log;
    this.dir = path.join(opts.dataDir, JOURNAL_DIR);
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** Derives the EVM account from the wallet seed with WDK, or takes a ready signer; touches no network. */
  static async connect(o: { seed?: WalletSeed; signer?: EvmSigner; chains: readonly string[]; rpc?: Record<string, string>; dataDir: string; log?: (m: string) => void; tokens?: EvmUsdtOptions["tokens"] }): Promise<EvmUsdt> {
    const chains = withVariants(o.chains).map((id) => {
      const c = EVM_CHAINS[id];
      if (!c) throw new Error(`Unknown EVM chain "${id}".`);
      const url = o.rpc?.[c.variantOf ?? id];
      return url ? { ...c, rpc: url } : c;
    });
    if (!o.signer && !o.seed) throw new Error("An EVM wallet needs its seed or a signer.");
    const signer = o.signer ?? (await wdkSigner(o.seed!));
    const clients = new Map<string, EvmRpc>();
    const rpc = (c: EvmChain) => {
      if (!clients.has(c.rpc)) clients.set(c.rpc, jsonRpc(c.rpc));
      return clients.get(c.rpc)!;
    };
    const networks = chains.filter((c) => !c.variantOf).length;
    o.log?.(`EVM USDT (WDK) ready on ${networks} chain${networks === 1 ? "" : "s"}`);
    return new EvmUsdt({ signer, chains, rpc, dataDir: o.dataDir, tokens: o.tokens, log: o.log });
  }

  /** An enabled chain by Bitdrum name, e.g. "arbitrum". */
  chain(id: string): EvmChain {
    const c = this.chains.find((x) => x.id === id.trim().toLowerCase());
    if (!c) throw new UserError(`The EVM USDT balance doesn't pay on "${id}". Its chains: ${this.chains.map((x) => x.id).join(", ")}.`);
    return c;
  }

  /** USDT and gas coin on every enabled chain, within one deadline: a chain that hasn't answered by then reads null. */
  async balances(): Promise<EvmChainBalance[]> {
    let expired = false;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new Error("timeout"));
      }, BALANCE_TIMEOUT_MS);
    });
    deadline.catch(() => {}); // Nothing may be racing it when it fires.
    const one = async (c: EvmChain, readGas: boolean): Promise<EvmChainBalance> => {
      const rpc = this.rpcFor(c);
      const flag = { ...(c.gasIsUsdt ? { gasFromUsdt: true } : c.feeCurrency ? { gasOrUsdt: true } : {}), ...(c.variantOf ? { variantOf: c.variantOf } : {}) };
      const gasToo = readGas && !c.gasIsUsdt;
      // The gas coin's token contract reads the same balance the gas column already shows.
      const others = (this.tokens[c.id] ?? []).filter((t) => t.address !== c.usdt && !t.gasCoin);
      try {
        if (expired) throw new Error("timeout");
        const [usdt, gas, held] = await Promise.race([
          Promise.all([
            rpc.tokenBalance(c.usdt, this.address),
            gasToo ? rpc.balance(this.address) : Promise.resolve(0n),
            // One token that doesn't answer doesn't lose the USDT row.
            this.tokenBalances(rpc, others),
          ]),
          deadline,
        ]);
        return {
          chain: c.id, name: c.name, usdt: unitsToNumber(usdt, c.decimals), gas: gasToo ? unitsToNumber(gas, GAS_DECIMALS) : null, gasAsset: c.gas, ...flag,
          ...(others.length ? { tokens: others.map((t, i) => ({ symbol: t.symbol, amount: held[i] ?? null })) } : {}),
        };
      } catch {
        return { chain: c.id, name: c.name, usdt: null, gas: null, gasAsset: c.gas, ...flag };
      }
    };
    // A network's second USDT contract is read together with it: it takes no slot of its own, so it can't crowd out another chain.
    const networks = this.chains.filter((c) => !c.variantOf || !this.chains.some((x) => x.id === c.variantOf));
    const rows = new Array<EvmChainBalance[]>(networks.length);
    let next = 0;
    // A pool, not fixed batches: one slow chain holds up only its own slot.
    const worker = async () => {
      while (next < networks.length) {
        const i = next++;
        const c = networks[i]!;
        const seconds = this.chains.filter((x) => x.variantOf === c.id);
        rows[i] = await Promise.all([one(c, !c.variantOf), ...seconds.map((v) => one(v, false))]);
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(BALANCE_CONCURRENCY, networks.length) }, worker));
    } finally {
      clearTimeout(timer);
    }
    return rows.flat();
  }

  /**
   * A chain's swap tokens in one request through Multicall3, so a slow public
   * RPC isn't asked fourteen times at once; one request each if that fails. A
   * token that doesn't answer reads null.
   */
  private async tokenBalances(rpc: EvmRpc, tokens: ReadonlyArray<{ address: string; decimals: number }>): Promise<Array<number | null>> {
    const each = () => Promise.all(tokens.map((t) => rpc.tokenBalance(t.address, this.address).then((v) => unitsToNumber(v, t.decimals), () => null)));
    if (tokens.length < 2) return each();
    try {
      const data = MULTICALL.encodeFunctionData("aggregate3", [tokens.map((t) => [t.address, true, ERC20.encodeFunctionData("balanceOf", [this.address])])]);
      const [results] = MULTICALL.decodeFunctionResult("aggregate3", await rpc.call(MULTICALL3, data)) as unknown as [Array<{ success: boolean; returnData: string }>];
      if (results.length !== tokens.length) throw new Error("Multicall3 answered for the wrong number of tokens.");
      return results.map((r, i) => (r.success && /^0x[0-9a-f]{64}$/i.test(r.returnData) ? unitsToNumber(BigInt(r.returnData), tokens[i]!.decimals) : null));
    } catch {
      return each();
    }
  }

  /** The bridged USDT contracts this wallet holds a balance in, within the balance deadline. Offered as routes only then. */
  async heldVariants(): Promise<EvmChain[]> {
    const variants = this.chains.filter((c) => c.variantOf);
    if (variants.length === 0) return [];
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), BALANCE_TIMEOUT_MS);
    });
    try {
      const held = await Promise.all(
        variants.map((c) => Promise.race([this.rpcFor(c).tokenBalance(c.usdt, this.address).catch(() => null), deadline]).then((units) => (units !== null && units > 0n ? c : null))),
      );
      return held.filter((c): c is EvmChain => c !== null);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Prices paying `amount` USDT to `recipient` on `chainId` and checks the
   * balances cover it. With `approvedMaxFee`, the transaction is built to cost
   * at most that, in the asset `feeIn` names, or refused if the network now
   * needs more. Celo charges either way: without `feeIn` it takes CELO if the
   * wallet holds enough (cheaper, and it leaves the USDT whole), else USDT.
   */
  async quote(chainId: string, recipient: string, amount: number, approvedMaxFee?: bigint, feeIn?: FeeChoice, gasArriving = 0n): Promise<EvmQuote> {
    const c = this.chain(chainId);
    const to = checksumAddress(recipient);
    if (to === this.address) throw new UserError("That's this wallet's own EVM address.");
    const units = usdtUnits(amount, c.decimals);
    if (feeIn === "usdt" && !c.feeCurrency && !c.gasIsUsdt) throw new UserError(`${c.name} charges its network fee in ${c.gas} only.`);
    // An approved cap is a number in one asset: it must never drift to the other.
    if (approvedMaxFee !== undefined && c.feeCurrency && !feeIn) throw new Error("An approved network fee needs its asset.");
    const rpc = this.rpcFor(c);
    const [usdt, held] = await Promise.all([rpc.tokenBalance(c.usdt, this.address), rpc.balance(this.address)]);
    // Gas that Bitdrum sends before this transaction counts as held.
    const native = held + gasArriving;
    if (usdt < units) {
      // Exchanges may have sent the network's other USDT: say where it is rather than "you have nothing".
      const other = this.chains.find((x) => x.variantOf === c.id);
      const held = other ? await this.rpcFor(other).tokenBalance(other.usdt, this.address).catch(() => 0n) : 0n;
      const hint = other && held > 0n ? ` This wallet holds ${unitsToNumber(held, other.decimals)} of ${c.name}'s bridged USDT: quote with chain "${other.id}" to pay from it.` : " Top up with fund_wallet method evm_usdt.";
      throw new UserError(`Not enough USDT on ${c.name}: need ${unitsToNumber(units, c.decimals)}, have ${unitsToNumber(usdt, c.decimals)}.${hint}`);
    }
    const data = ERC20.encodeFunctionData("transfer", [to, units]);
    const quoted = ({ gasNeed: _, ...p }: EvmPrice, feeCurrency?: string): EvmQuote => ({
      chain: c, recipient: to, units, ...p, feeAsset: feeCurrency ? "USDT" : c.gas, ...(feeCurrency ? { feeCurrency } : {}),
    });

    let feeCurrency = feeIn === "usdt" ? c.feeCurrency : undefined;
    if (c.feeCurrency && !feeIn) {
      if (native > 0n) {
        const inGasCoin = await this.price(c, data);
        if (native >= inGasCoin.gasNeed) return quoted(inGasCoin);
      }
      feeCurrency = c.feeCurrency;
    }
    const p = await this.price(c, data, feeCurrency, approvedMaxFee);
    if (feeCurrency || c.gasIsUsdt) {
      // The fee comes out of the USDT. Stable's native balance is that same USDT0 at 18 decimals; Celo's adapter charges in 18-decimal units.
      const scale = 10n ** BigInt(GAS_DECIMALS - c.decimals);
      const have = feeCurrency ? usdt * scale : native;
      const need = units * scale + p.gasNeed;
      if (have < need) {
        throw new UserError(
          `Not enough ${feeCurrency ? "USDT" : c.gas} on ${c.name} for the payment and its network fee: need ${gasText(need)}, have ${gasText(have)}.` +
            (feeCurrency ? ` Or send a little ${c.gas} on ${c.name} to ${this.address} to pay the fee with it.` : ""),
        );
      }
    } else if (native < p.gasNeed) {
      throw new UserError(
        `Not enough ${c.gas} on ${c.name} to pay the network fee: need about ${gasText(p.gasNeed)} ${c.gas}, have ${gasText(native)}. ` +
          `Send a little ${c.gas} on ${c.name} to ${this.address}${c.feeCurrency ? ', or pay the fee in USDT (pay_fee_in "usdt")' : ""}.`,
      );
    }
    return quoted(p, feeCurrency);
  }

  /**
   * Prices a contract call from this wallet, to cost at most `approvedMaxFee`.
   * The gas estimate doubles as a simulation: a call that would revert is
   * refused here, before anything is signed.
   */
  async quoteCall(chainId: string, to: string, data: string, feeIn: FeeChoice, approvedMaxFee: bigint): Promise<EvmQuote> {
    const c = this.chain(chainId);
    if (feeIn === "usdt" && !c.feeCurrency) throw new UserError(`${c.name} charges its network fee in ${c.gas} only.`);
    const feeCurrency = feeIn === "usdt" ? c.feeCurrency : undefined;
    const target = getAddress(to);
    const { gasNeed: _, ...p } = await this.price(c, hexlify(data), feeCurrency, approvedMaxFee, target);
    return { chain: c, recipient: target, units: 0n, ...p, feeAsset: feeCurrency ? "USDT" : c.gas, ...(feeCurrency ? { feeCurrency } : {}), call: { to: target, data: hexlify(data) } };
  }

  /** The most `gas` units can cost right now, in 18-decimal units of the fee asset. */
  async gasBudget(chainId: string, gas: bigint, feeIn: FeeChoice): Promise<{ maxFee: bigint; feeAsset: string }> {
    const c = this.chain(chainId);
    const feeCurrency = feeIn === "usdt" ? c.feeCurrency : undefined;
    const fees = await this.rpcFor(c).fees(feeCurrency);
    const perGas = !c.legacy && fees.baseFee !== undefined ? fees.baseFee * 2n + fees.tip! : (fees.gasPrice * 12n + 9n) / 10n;
    return { maxFee: roundUpFee(gas * perGas), feeAsset: feeCurrency ? "USDT" : c.gas };
  }

  /** Gas limit and fee cap for a call (by default a USDT transfer), with gas charged in the chain's gas coin or through `feeCurrency`. */
  private async price(c: EvmChain, data: string, feeCurrency?: string, approvedMaxFee?: bigint, to: string = c.usdt): Promise<EvmPrice> {
    const rpc = this.rpcFor(c);
    const asset = feeCurrency ? "USDT" : c.gas;
    const estimating = rpc.estimateGas({ from: this.address, to, data, ...(feeCurrency ? { feeCurrency } : {}) }).catch((err) => {
      // The node ran it and it reverted (e.g. a frozen address): say so plainly.
      if (err instanceof RpcError) {
        if (getAddress(to) === getAddress(c.usdt) && data.startsWith(ERC20.getFunction("transfer")!.selector)) throw new UserError(`The USDT contract on ${c.name} would reject this transfer (${err.message}). Nothing was sent.`);
        // A revert reason can be written by whoever built the call: it stays out of what the agent reads.
        this.log?.(`${c.name} rejected a contract call: ${JSON.stringify(err.message).slice(0, 300)}`);
        throw new UserError(`${c.name} would reject this transaction. Nothing was sent.`);
      }
      throw err;
    });
    const [estimate, fees, nonce] = await Promise.all([estimating, rpc.fees(feeCurrency), rpc.nonce(this.address, "pending")]);
    const gasLimit = (estimate * GAS_LIMIT_PCT + 99n) / 100n;
    const eip1559 = !c.legacy && fees.baseFee !== undefined;
    // EIP-1559: room for the base fee to double before inclusion. Legacy: 20% over the current price.
    let feePerGas: FeePerGas = eip1559
      ? { type: 2, maxFeePerGas: fees.baseFee! * 2n + fees.tip!, maxPriorityFeePerGas: fees.tip! }
      : { type: 0, gasPrice: (fees.gasPrice * 12n + 9n) / 10n };
    const l1Fee = c.l1Fee ? await rpc.l1Fee(unsignedBytes(this.txFields(c, nonce, data, gasLimit, feePerGas, feeCurrency, to))) : 0n;
    // Celo charges no L1 fee today. One would be billed in USDT at a rate this cap doesn't account for: don't guess.
    if (feeCurrency && l1Fee > 0n) throw new UserError(`${c.name} now charges an L1 fee this wallet can't price in USDT. Nothing was sent.`);
    const perGas = (f: FeePerGas) => (f.type === 2 ? f.maxFeePerGas : f.gasPrice);
    // The L1 data fee is set at inclusion, outside the transaction's own limits: count it twice.
    const ceiling = (f: FeePerGas) => gasLimit * perGas(f) + 2n * l1Fee;
    let maxFee = roundUpFee(ceiling(feePerGas));
    if (approvedMaxFee !== undefined) {
      maxFee = approvedMaxFee;
      if (ceiling(feePerGas) > maxFee) {
        // Fit the approval with less headroom, as long as the transaction can still be included now.
        const fit = maxFee > 2n * l1Fee ? (maxFee - 2n * l1Fee) / gasLimit : 0n;
        const needNow = eip1559 ? fees.baseFee! + fees.tip! : fees.gasPrice;
        if (fit < needNow) {
          const nowCost = gasLimit * needNow + l1Fee;
          throw new UserError(`The ${c.name} network fee is now about ${gasText(nowCost)} ${asset}, above the ${gasText(maxFee)} ${asset} approved. Nothing was sent; quote again.`);
        }
        feePerGas = feePerGas.type === 2 ? { type: 2, maxFeePerGas: fit, maxPriorityFeePerGas: fees.tip! } : { type: 0, gasPrice: fit };
      }
    }
    return { gasLimit, feePerGas, l1Fee, maxFee, gasNeed: gasLimit * perGas(feePerGas) + l1Fee };
  }

  private txFields(c: EvmChain, nonce: number, data: string, gasLimit: bigint, f: FeePerGas, feeCurrency?: string, to: string = c.usdt): EvmTx {
    const base = { chainId: c.chainId, nonce, to, value: 0n, data, gasLimit };
    if (f.type === 0) return { ...base, type: 0, gasPrice: f.gasPrice };
    const fees = { maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas };
    return feeCurrency ? { ...base, ...fees, type: CIP64_TYPE, feeCurrency } : { ...base, ...fees, type: 2 };
  }

  has(key: string): boolean {
    return fs.existsSync(this.file(key));
  }

  /** Refused on its first broadcast: nothing can execute. */
  notSent(key: string): boolean {
    return this.read(key)?.notSent === true;
  }

  /** Pays a quote once per `key`. A retry of a journaled payment returns its status instead of signing again. */
  send(key: string, q: EvmQuote): Promise<EvmSendStatus> {
    const run = this.turn.then(() => this.sendOnce(key, q));
    this.turn = run.catch(() => {});
    return run;
  }

  private async sendOnce(key: string, q: EvmQuote): Promise<EvmSendStatus> {
    const existing = this.read(key);
    if (existing && !existing.notSent) return this.status(key);
    const c = q.chain;
    const rpc = this.rpcFor(c);
    const to = q.call?.to ?? c.usdt;
    const data = q.call?.data ?? ERC20.encodeFunctionData("transfer", [q.recipient, q.units]);
    const nonce = await rpc.nonce(this.address, "pending");
    const raw = await this.signer.signTransaction(this.txFields(c, nonce, data, q.gasLimit, q.feePerGas, q.feeCurrency, to));
    // Check what was signed before it can leave.
    const tx = q.feeCurrency ? parseCip64(raw) : Transaction.from(raw);
    const cost = tx.gasLimit * (tx.maxFeePerGas ?? tx.gasPrice ?? 0n) + 2n * q.l1Fee;
    const feeCurrency = tx instanceof Transaction ? undefined : tx.feeCurrency;
    if (tx.from !== this.address || tx.to !== to || tx.data !== data || tx.nonce !== nonce || tx.chainId !== BigInt(c.chainId) || tx.value !== 0n || feeCurrency !== q.feeCurrency || cost > q.maxFee || !tx.hash) {
      throw new Error("The signed transaction doesn't match the payment. Nothing was sent.");
    }
    const entry: JournalEntry = {
      chain: c.id, recipient: q.recipient, units: q.units.toString(), nonce, txHash: tx.hash, raw, maxFee: q.maxFee.toString(), feeAsset: q.feeAsset, submittedAt: this.now(),
    };
    this.write(key, entry);
    try {
      await rpc.sendRaw(raw);
      this.broadcastAt.set(key, this.now());
    } catch (err) {
      if (ALREADY_KNOWN.test(errorMessage(err))) return { status: "pending", txHash: tx.hash };
      if (err instanceof RpcError && REFUSED.test(err.message)) {
        this.write(key, { ...entry, notSent: true });
        if (q.call) {
          this.log?.(`${c.name} refused a contract call: ${JSON.stringify(err.message).slice(0, 300)}`);
          throw new UserError(`${c.name} refused the transaction. Nothing was sent.`);
        }
        throw new UserError(`${c.name} refused the USDT payment (${err.message}). Nothing was sent.`);
      }
      // Ambiguous (timeout, 5xx): it may be in a mempool. It stays journaled; status() rebroadcasts it.
      throw err;
    }
    return { status: "pending", txHash: tx.hash };
  }

  /** The outcome of `key`'s payment. Throws when it can't be told yet. */
  async status(key: string): Promise<EvmSendStatus> {
    const e = this.read(key);
    if (!e) throw new Error("No EVM USDT payment under this id.");
    if (e.notSent) return { status: "failed" };
    // A chain taken out of BITDRUM_EVM_CHAINS still answers for payments already made on it.
    const c = this.chains.find((x) => x.id === e.chain) ?? EVM_CHAINS[e.chain];
    if (!c) throw new Error(`Unknown EVM chain "${e.chain}" in the journal.`);
    const done = (o: NonNullable<JournalEntry["outcome"]>): EvmSendStatus => ({
      status: o.status,
      txHash: e.txHash,
      ...(o.status === "completed" ? { delivered: unitsToNumber(e.units, c.decimals) } : {}),
      ...(o.feePaid ? { feePaid: BigInt(o.feePaid) } : {}),
    });
    if (e.outcome) return done(e.outcome);
    const rpc = this.rpcFor(c);
    const r = await rpc.receipt(e.txHash);
    if (r) {
      const outcome = { status: r.status === 1 ? ("completed" as const) : ("failed" as const), feePaid: (r.gasUsed * r.effectiveGasPrice + r.l1Fee).toString() };
      this.write(key, { ...e, outcome });
      return done(outcome);
    }
    if ((await rpc.nonce(this.address, "latest")) > e.nonce) {
      // Our nonce is used, yet ours has no receipt. A lagging node can look like this: allow a grace period,
      // and if the node says ours was mined, wait for its receipt.
      if (typeof (await rpc.txBlock(e.txHash)) === "number") return { status: "pending", txHash: e.txHash };
      const takenAt = e.nonceTakenAt ?? this.now();
      if (e.nonceTakenAt === undefined) this.write(key, { ...e, nonceTakenAt: takenAt });
      if (this.now() - takenAt < NONCE_TAKEN_GRACE_SECS) return { status: "pending", txHash: e.txHash, nonceTaken: true };
      // Not written down as final: if a node shows our receipt later, the receipt wins.
      return { status: "failed", txHash: e.txHash, nonceTaken: true };
    }
    // Not mined and its nonce still free: make sure the network has it. The same signed transaction, so at most once.
    const last = this.broadcastAt.get(key);
    if (last === undefined || this.now() - last >= REBROADCAST_SECS) {
      this.broadcastAt.set(key, this.now());
      await rpc.sendRaw(e.raw).catch(() => {});
    }
    return { status: "pending", txHash: e.txHash };
  }

  /** Like `send`, but a lost answer isn't an error: it may be out, and `settled` finds out. A refusal still throws. */
  async sendOrKeep(key: string, q: EvmQuote): Promise<EvmSendStatus | undefined> {
    try {
      return await this.send(key, q);
    } catch (err) {
      if (!this.has(key) || this.notSent(key)) throw err;
      return undefined;
    }
  }

  /** Polls a journaled send until it settles or `waitMs` passes. */
  async settled(key: string, waitMs: number, pollMs = 1_500): Promise<EvmSendStatus> {
    const until = Date.now() + waitMs;
    for (;;) {
      let s: EvmSendStatus | undefined;
      try {
        s = await this.status(key);
      } catch {
        // Unknown for now: ask again.
      }
      if (s && s.status !== "pending") return s;
      if (Date.now() >= until) return s ?? { status: "pending" };
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /**
   * Proves to Textile that this wallet holds its key: a fixed challenge that
   * moves nothing and approves nothing. It's the only typed data this wallet signs.
   */
  async takerControlProof(chainId: number): Promise<{ nonce: string; issuedAt: number; signature: string }> {
    const nonce = hexlify(randomBytes(32));
    const issuedAt = Date.now();
    const signature = await this.signer.signTypedData({
      domain: { name: "Textile Taker Control", version: "1", chainId },
      types: {
        TakerControl: [
          { name: "taker", type: "address" },
          { name: "chainId", type: "uint256" },
          { name: "nonce", type: "bytes32" },
          { name: "issuedAt", type: "uint256" },
        ],
      },
      message: { taker: this.address, chainId, nonce, issuedAt },
    });
    return { nonce, issuedAt, signature };
  }

  /**
   * Signs a Remesso invoice: terms the payer can check, which move nothing.
   * Only in Remesso's invoice domain, and only one that pays this wallet.
   */
  async signRemessoInvoice(invoice: UnsignedInvoice): Promise<SignedInvoice> {
    const typed = invoiceTypedData(invoice);
    const m = invoice.message;
    if (getAddress(m.issuer) !== this.address || getAddress(m.recipient) !== this.address) throw new Error("A Remesso invoice signed here must pay this wallet.");
    if (typed.domain.name !== INVOICE_DOMAIN.name || getAddress(typed.domain.verifyingContract) !== getAddress(INVOICE_DOMAIN.verifyingContract)) throw new Error("Not Remesso's invoice domain.");
    const signature = await this.signer.signTypedData({
      domain: { ...typed.domain },
      types: { Invoice: INVOICE_TYPES.Invoice.map((f) => ({ ...f })) },
      message: typed.message as unknown as Record<string, unknown>,
    });
    return { ...invoice, signature: signature as `0x${string}` };
  }

  /**
   * Signs an EIP-3009 transfer of this wallet's USDT on Celo, for an x402
   * price the human approved. The domain is fixed here: Tether's USDT on
   * Celo, whatever a service suggests.
   */
  async signCeloUsdtAuthorization(auth: { to: string; value: bigint; validAfter: number; validBefore: number; nonce: string }): Promise<string> {
    const c = this.chains.find((x) => x.id === "celo");
    if (!c) throw new Error("Celo isn't on for this wallet.");
    if (auth.value <= 0n || auth.validBefore <= auth.validAfter || !/^0x[0-9a-fA-F]{64}$/.test(auth.nonce)) throw new Error("Invalid transfer authorization.");
    return this.signer.signTypedData({
      domain: { name: "Tether USD", version: "1", chainId: c.chainId, verifyingContract: getAddress(c.usdt) },
      types: {
        TransferWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      message: { from: this.address, to: getAddress(auth.to), value: auth.value, validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore), nonce: auth.nonce },
    });
  }

  /** The calldata of a journaled transaction. */
  signedData(key: string): string | undefined {
    const e = this.read(key);
    if (!e) return undefined;
    return (e.raw.startsWith("0x7b") ? parseCip64(e.raw) : Transaction.from(e.raw)).data;
  }

  private file(key: string): string {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(key)) throw new Error("Invalid payment id.");
    return path.join(this.dir, `${key}.json`);
  }

  private read(key: string): JournalEntry | undefined {
    const f = this.file(key);
    return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as JournalEntry) : undefined;
  }

  /** Durable before returning: the journal is what stops a second payment. One file per payment, so processes never overwrite each other. */
  private write(key: string, entry: JournalEntry): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const f = this.file(key);
    const tmp = `${f}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(entry, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, f);
  }

  close(): void {
    this.signer.dispose();
  }
}
