import { Interface, ZeroAddress, formatUnits, getAddress, parseUnits, zeroPadValue } from "ethers";
import { UserError } from "../errors.js";
import type { EvmChain } from "./evm-chains.js";
import type { EvmUsdt } from "./evm.js";
import { cappedJson } from "./market.js";
import type { BridgeApi, BridgePlan, BridgePreview, BridgeProgress, BridgeQuoteInput, BridgeQuoteResult, FeeChoice, GasSponsor, SolanaArrival, StellarDepositCall, StellarSource } from "./types.js";
import { MAX_TOPUP_WEI } from "./gas-sponsor.js";
import { LAYERSWAP_DEPOSIT_ADDRESSES, LAYERSWAP_STELLAR_DEPOSITORY, LAYERSWAP_STELLAR_RECEIVER } from "./pins.js";
import { STELLAR_PASSPHRASE, USDC_CONTRACT, USDC_ISSUER } from "../stellar/network.js";

/**
 * Moves this wallet's own USDT between Celo and BNB Smart Chain through
 * Layerswap, so a wallet on Celo can reach the Busha payout route, which runs
 * from BNB Smart Chain. With Solana on, it also moves USDT from either to the
 * wallet's own Solana address, as Solana USDT, with SOL for fees there.
 *
 * It isn't atomic: the wallet sends USDT to Layerswap's deposit address on one
 * chain, and Layerswap pays this same address on the other from its own funds.
 * So nothing is created until the human has approved. The swap Layerswap
 * creates is checked against that approval and its deposit is decoded and
 * checked, all before any USDT moves, and the deposit goes through the send
 * journal, so it happens at most once. Layerswap's word that it paid is checked
 * on the other chain, and a refund on this one.
 *
 * With Stellar on, it also moves USDC from the wallet's own Stellar address to
 * its address on Celo or BNB Smart Chain, as USDT. There the deposit is one
 * call to Layerswap's Stellar contract, checked by simulating it before it's
 * signed. Layerswap adds no gas from Stellar, so on BNB Smart Chain Bitdrum's
 * own BNB account sends what the Busha route needs, and the wallet pays it
 * back in USDC with the sponsor's other costs.
 *
 * Layerswap's answers are untrusted: its free text never reaches the agent.
 */

const API = "https://api.layerswap.io/api/v2";
const TIMEOUT_MS = 20_000;
const MAX_BODY = 512 * 1024;
/** Bitdrum's chain ids, against Layerswap's network names. */
const NETWORKS: Readonly<Record<string, string>> = { celo: "CELO_MAINNET", bsc: "BSC_MAINNET" };
/** Layerswap's name for Solana, where moves can also arrive: at the wallet's own Solana address. */
const SOLANA_NETWORK = "SOLANA_MAINNET";
const STELLAR_NETWORK = "STELLAR_MAINNET";
/** Stellar's USDC and XLM have 7 decimals. */
const STELLAR_DECIMALS = 7;
/** Layerswap's fee from Stellar is about 0.06 USDC flat plus 0.07%: room for its flat part to double. */
const MAX_COST_FLAT_STELLAR_MICRO = 150_000n;
/**
 * Where Layerswap takes deposits, the same on Celo and BNB Smart Chain, as its
 * live answers gave it on 2026-11-26: a plain wallet with tens of thousands of
 * token transfers. A deposit anywhere else is refused until someone checks it.
 */
const DEPOSIT_ADDRESSES = LAYERSWAP_DEPOSIT_ADDRESSES;
/** A real Celo USDT transfer with gas paid in USDT set a 191k gas limit in November 2026. Layerswap's 32-byte tag adds little. */
const TRANSFER_GAS = 250_000n;
/** What the Busha route spends on BNB Smart Chain after a move there: a swap with its approval (720k), then the payout and its fee (120k each). */
const ARRIVAL_GAS = 1_000_000n;
/** The least the human approves receiving: 99.5% of the quote. Layerswap's rate between the two USDTs is fixed, so this only covers its fee moving. */
const MIN_RECEIVE_BPS = 9_950n;
/** A quote costing more than 2% of the amount plus 0.05 USDT is refused. Layerswap's own was 0.2% plus about 0.03 USDT in November 2026. */
const MAX_COST_BPS = 200n;
const MAX_COST_FLAT_MICRO = 50_000n;
/**
 * Moves to Solana cost more: Layerswap's own fee was about 0.18 USDT plus 0.2%
 * from Celo, and 0.16 USDT plus 0.5% from BNB Smart Chain, in December 2026,
 * and 0.11 USDT more when it adds SOL for fees.
 */
const MAX_COST_FLAT_SOLANA_MICRO = 400_000n;
/** Gas for the other side may cost at most 1 USDT. Layerswap's was about 0.50 USDT in November 2026. */
const MAX_REFUEL_MICRO = 1_000_000n;
/** Under 0.005 SOL, a move to Solana also buys SOL for its fees: about what two Jupiter swaps take when each opens a token account. */
const SOLANA_GAS_FLOOR = 5_000_000n;
/** The SOL a move buys must be worth at least 90% of the USDT it costs, at CoinGecko's price. Layerswap's was worth all of it in December 2026. */
const MIN_REFUEL_WORTH = 0.9;
/** Layerswap adds 32 bytes after the transfer call: a tag that ends in the swap's sequence number. */
const TAG_BYTES = 32;
const DEPOSIT_WAIT_MS = 45_000;

const SWAP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
/** A Solana transaction's signature: 64 bytes in base58. */
const SOLANA_SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
/** A Stellar transaction hash: 64 hex digits, no 0x. */
const STELLAR_HASH = /^[0-9a-f]{64}$/;
const HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
const ERC20 = new Interface(["function transfer(address to, uint256 amount) returns (bool)"]);
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** A refusal in fixed wording. Layerswap's own text never reaches the agent. */
export class LayerswapError extends UserError {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

const malformed = () => new UserError("Layerswap sent an answer Bitdrum couldn't read. Nothing was sent.");

/** A USDT amount for people, from millionths. */
const microText = (micro: bigint): string => {
  const whole = micro / 1_000_000n;
  const fraction = (micro % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole.toLocaleString("en-US")}${fraction ? `.${fraction}` : ""}`;
};

function refusal(status: number, code?: unknown, limit?: unknown): LayerswapError {
  if (status === 429) return new LayerswapError("Layerswap is busy right now. Nothing was sent. Try again in a minute.", status);
  if (status === 401 || status === 403) return new LayerswapError("Layerswap refused this server's access. Nothing was sent.", status);
  // Layerswap's limit is a number: it picks the wording, and only the number is shown.
  const bound = typeof limit === "number" && Number.isFinite(limit) && limit > 0 && limit < 1e9 ? microText(BigInt(Math.round(limit * 1e6))) : undefined;
  if (code === "LESS_THAN_MIN_ERROR") return new LayerswapError(`That's below the least Layerswap moves right now${bound ? `, about ${bound} USDT` : ""}. Nothing was sent.`, status);
  if (code === "GREATER_THAN_MAX_ERROR") return new LayerswapError(`That's above the most Layerswap moves at once right now${bound ? `, about ${bound} USDT` : ""}. Nothing was sent. Move it in smaller parts.`, status);
  if (status === 404 || code === "ROUTE_NOT_FOUND_ERROR") return new LayerswapError("Layerswap isn't moving USDT between these networks right now. Nothing was sent. Try again later.", status);
  if (status >= 500) return new LayerswapError("Layerswap couldn't complete this right now. Nothing was sent. Try again in a few minutes.", status);
  return new LayerswapError("Layerswap refused this request. Nothing was sent.", status);
}

/** Layerswap's amounts are JSON numbers. In millionths, so they can be compared exactly with what was approved. */
function micro(v: unknown): bigint {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1e12) throw malformed();
  return BigInt(Math.round(v * 1e6));
}

/** Base units of a USDT with `decimals` (6 on Celo, 18 on BNB Smart Chain), from millionths, and back. */
const toUnits = (m: bigint, decimals: number): bigint => m * 10n ** BigInt(decimals - 6);
const toMicro = (units: bigint, decimals: number): bigint => units / 10n ** BigInt(decimals - 6);
/** Down to whole millionths: what people see and what Layerswap can express. */
const floorMicro = (units: bigint, decimals: number): bigint => toUnits(toMicro(units, decimals), decimals);

/** An amount to move, in base units, to six decimals at most. */
function moveUnits(amount: number, decimals: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) throw new UserError("An amount to move must be positive.");
  const units = parseUnits(amount.toFixed(6), decimals);
  if (units <= 0n) throw new UserError("That's less than the smallest amount of USDT, 0.000001.");
  return units;
}

const same = (a: unknown, b: string): boolean => {
  if (typeof a !== "string") return false;
  try {
    return getAddress(a.toLowerCase()) === getAddress(b.toLowerCase());
  } catch {
    return false;
  }
};

/** Where a move arrives: this same address on the other EVM chain, or the wallet's own Solana address. */
export interface Arrival {
  id: string;
  name: string;
  /** Layerswap's name for the network. */
  network: string;
  /** The USDT there: a contract, or Solana's mint. */
  usdt: string;
  decimals: number;
  /** The coin that pays network fees there. */
  gas: string;
  address: string;
  /** Set when it's an EVM chain. */
  evm?: EvmChain;
}

export const evmArrival = (c: EvmChain, address: string): Arrival => ({ id: c.id, name: c.name, network: NETWORKS[c.id]!, usdt: c.usdt, decimals: c.decimals, gas: c.gas, address, evm: c });
const solanaArrival = (s: SolanaArrival): Arrival => ({ id: "solana", name: "Solana", network: SOLANA_NETWORK, usdt: s.usdt, decimals: 6, gas: "SOL", address: s.address });

/** EVM contracts and addresses compare without case; Solana's base58 only exactly. */
const sameThere = (dst: Arrival, a: unknown, b: string): boolean => (dst.evm ? same(a, b) : a === b);

interface LayerswapToken {
  contract: string | null;
  decimals: number | null;
}

export interface LayerswapQuote {
  sourceNetwork: string | null;
  sourceToken: LayerswapToken;
  destinationNetwork: string | null;
  destinationToken: LayerswapToken;
  requestedMicro: bigint;
  receiveMicro: bigint;
  /** In millionths of the sent USDT. */
  refuelInSourceMicro: bigint;
}

export interface LayerswapRefuel {
  network: string | null;
  token: LayerswapToken;
  /** 18-decimal units of the gas coin. */
  units: bigint;
}

export interface LayerswapTx {
  type: string;
  status: string;
  hash: string | null;
}

export interface LayerswapSwap {
  id: string;
  status: string;
  sourceNetwork: string | null;
  sourceToken: LayerswapToken;
  destinationNetwork: string | null;
  destinationToken: LayerswapToken;
  requestedMicro: bigint;
  destinationAddress: string | null;
  sourceAddress: string | null;
  sequenceNumber: bigint | null;
  transactions: LayerswapTx[];
}

export interface LayerswapDeposit {
  step: string | null;
  status: string | null;
  type: string | null;
  to: string | null;
  amountInBaseUnits: string | null;
  chainId: string | null;
  tokenContract: string | null;
  callData: string | null;
  /** Stellar deposits: the contract call's arguments, as Layerswap encodes them. */
  encodedArgs: string[] | null;
}

export interface LayerswapCreated {
  swap: LayerswapSwap;
  quote: LayerswapQuote;
  refuel?: LayerswapRefuel;
  deposits: LayerswapDeposit[];
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const networkName = (v: unknown): string | null => str(obj(v).name);

function token(v: unknown): LayerswapToken {
  const t = obj(v);
  return { contract: str(t.contract), decimals: typeof t.decimals === "number" ? t.decimals : null };
}

function parseQuote(raw: unknown): LayerswapQuote {
  const q = obj(raw);
  if (q.requested_amount === undefined || q.receive_amount === undefined) throw malformed();
  return {
    sourceNetwork: networkName(q.source_network),
    sourceToken: token(q.source_token),
    destinationNetwork: networkName(q.destination_network),
    destinationToken: token(q.destination_token),
    requestedMicro: micro(q.requested_amount),
    receiveMicro: micro(q.receive_amount),
    refuelInSourceMicro: q.refuel_in_source === null || q.refuel_in_source === undefined ? 0n : micro(q.refuel_in_source),
  };
}

function parseRefuel(raw: unknown): LayerswapRefuel | undefined {
  if (raw === null || raw === undefined) return undefined;
  const r = obj(raw);
  const amount = r.amount;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || amount > 1e6) throw malformed();
  return { network: networkName(r.network), token: token(r.token), units: parseUnits(amount.toFixed(18), 18) };
}

export function parseSwap(raw: unknown): LayerswapSwap {
  const s = obj(raw);
  if (typeof s.id !== "string" || !SWAP_ID.test(s.id) || typeof s.status !== "string") throw malformed();
  const seq = obj(s.metadata).sequence_number;
  return {
    id: s.id,
    status: s.status,
    sourceNetwork: networkName(s.source_network),
    sourceToken: token(s.source_token),
    destinationNetwork: networkName(s.destination_network),
    destinationToken: token(s.destination_token),
    requestedMicro: micro(s.requested_amount),
    destinationAddress: str(s.destination_address),
    sourceAddress: str(s.source_address),
    sequenceNumber: typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? BigInt(seq) : null,
    transactions: (Array.isArray(s.transactions) ? s.transactions : []).map((t) => {
      const x = obj(t);
      const hash = str(x.transaction_hash);
      return { type: str(x.type) ?? "", status: str(x.status) ?? "", hash: hash && (TX_HASH.test(hash) || SOLANA_SIGNATURE.test(hash) || STELLAR_HASH.test(hash)) ? hash : null };
    }),
  };
}

function parseDeposits(raw: unknown): LayerswapDeposit[] {
  if (!Array.isArray(raw)) throw malformed();
  return raw.map((a) => {
    const d = obj(a);
    return {
      step: str(d.step),
      status: str(d.status),
      type: str(d.type),
      to: str(d.to_address),
      amountInBaseUnits: str(d.amount_in_base_units),
      chainId: str(obj(d.network).chain_id),
      tokenContract: str(obj(d.token).contract),
      callData: str(d.call_data),
      encodedArgs: Array.isArray(d.encoded_args) && d.encoded_args.every((a) => typeof a === "string") ? (d.encoded_args as string[]) : null,
    };
  });
}

export class LayerswapClient {
  constructor(
    private readonly apiKey: string,
    // Looked up per call, so requests go through the egress guard around the global fetch.
    private readonly doFetch: typeof fetch = (...args) => fetch(...args),
  ) {}

  private async call(path: string, body?: unknown): Promise<Json> {
    let res: Response;
    try {
      res = await this.doFetch(`${API}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { accept: "application/json", "X-LS-APIKEY": this.apiKey, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // The key goes to this one host and is never carried across a redirect.
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new LayerswapError("Couldn't reach Layerswap. Nothing was sent. Try again in a minute.");
    }
    if (!res.ok) {
      // A malformed request gets an empty body, so there may be nothing to read.
      const answer = obj(await cappedJson(res, MAX_BODY).catch(() => undefined));
      const error = obj(answer.error);
      throw refusal(res.status, error.code, obj(error.metadata).AmountLimit);
    }
    let json: unknown;
    try {
      json = await cappedJson(res, MAX_BODY);
    } catch {
      throw malformed();
    }
    return obj(obj(json).data);
  }

  /** What `units` of `src`'s USDT would deliver at `dst` now, with gas there when `refuel`. Creates nothing. */
  async quote(src: EvmChain, dst: Arrival, units: bigint, refuel: boolean): Promise<{ quote: LayerswapQuote; refuel?: LayerswapRefuel }> {
    const q = new URLSearchParams({
      source_network: NETWORKS[src.id]!,
      source_token: src.usdt,
      destination_network: dst.network,
      destination_token: dst.usdt,
      amount: decimalText(units, src.decimals),
      use_deposit_address: "false",
      refuel: String(refuel),
    });
    const d = await this.call(`/quote?${q}`);
    return { quote: parseQuote(d.quote), refuel: parseRefuel(d.refuel) };
  }

  /** What `units` of Stellar USDC would deliver at `dst` now. Creates nothing. */
  async quoteStellar(dst: Arrival, units: bigint): Promise<LayerswapQuote> {
    const q = new URLSearchParams({
      source_network: STELLAR_NETWORK,
      // Layerswap names Stellar tokens by symbol; it answers with the issuer, which is checked.
      source_token: "USDC",
      destination_network: dst.network,
      destination_token: dst.usdt,
      amount: decimalText(units, STELLAR_DECIMALS),
      use_deposit_address: "false",
      refuel: "false",
    });
    return parseQuote((await this.call(`/quote?${q}`)).quote);
  }

  /** One attempt: a lost answer leaves at most an unfunded swap, which expires by itself after six hours. */
  async createSwap(body: Record<string, unknown>): Promise<LayerswapCreated> {
    const d = await this.call("/swaps", body);
    return { swap: parseSwap(d.swap), quote: parseQuote(d.quote), refuel: parseRefuel(d.refuel), deposits: parseDeposits(d.deposit_actions) };
  }

  async swap(id: string): Promise<LayerswapSwap> {
    if (!SWAP_ID.test(id)) throw malformed();
    return parseSwap((await this.call(`/swaps/${id}?exclude_deposit_actions=true`)).swap);
  }

  /** Tells Layerswap the deposit is out, so it matches it sooner. Only ever a hint: it moves nothing. */
  async speedUp(id: string, txHash: string): Promise<void> {
    if (!SWAP_ID.test(id) || !TX_HASH.test(txHash)) return;
    await this.call(`/swaps/${id}/deposit_speedup`, { transaction_id: txHash });
  }
}

/** Base units as a plain decimal. */
function decimalText(units: bigint, decimals: number): string {
  const text = formatUnits(units, decimals);
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

let shared: { key: string; client: LayerswapClient } | undefined;

/** One per process: every wallet on the server shares Layerswap's rate limit. */
export function sharedLayerswap(apiKey: string): LayerswapClient {
  if (shared?.key !== apiKey) shared = { key: apiKey, client: new LayerswapClient(apiKey) };
  return shared.client;
}

export interface QuoteCheck {
  src: EvmChain;
  dst: Arrival;
  units: bigint;
  refuel: boolean;
}

/**
 * Refuses a quote that isn't for this move, or costs more than Bitdrum allows,
 * and returns what it delivers. What the human gives up beyond any gas for the
 * other side is bounded, whatever Layerswap's fee lines say.
 */
export function checkQuote(q: LayerswapQuote, refuel: LayerswapRefuel | undefined, c: QuoteCheck): { receiveUnits: bigint; costUnits: bigint; refuelUnits?: bigint; refuelCostUnits?: bigint } {
  const refuse = (why: string) => new UserError(`Layerswap's quote failed Bitdrum's check (${why}). Nothing was sent.`);
  if (q.sourceNetwork !== NETWORKS[c.src.id] || q.destinationNetwork !== c.dst.network) throw refuse("it's for other networks");
  if (!same(q.sourceToken.contract, c.src.usdt) || !sameThere(c.dst, q.destinationToken.contract, c.dst.usdt)) throw refuse("it's for another token");
  if (q.sourceToken.decimals !== c.src.decimals || q.destinationToken.decimals !== c.dst.decimals) throw refuse("its token details don't match");
  const asked = toMicro(c.units, c.src.decimals);
  if (q.requestedMicro !== asked) throw refuse("it's for a different amount");
  if (q.receiveMicro === 0n || q.receiveMicro > asked) throw refuse("its amounts don't add up");
  let refuelUnits: bigint | undefined;
  let refuelCostUnits: bigint | undefined;
  if (c.refuel) {
    const native = refuel !== undefined && (refuel.token.contract === null || same(refuel.token.contract, ZeroAddress));
    if (!refuel || !native || refuel.network !== c.dst.network || refuel.units === 0n) throw refuse("it leaves out the gas for the other network");
    if (q.refuelInSourceMicro === 0n || q.refuelInSourceMicro > MAX_REFUEL_MICRO) throw refuse("its gas for the other network costs too much");
    refuelUnits = refuel.units;
    refuelCostUnits = toUnits(q.refuelInSourceMicro, c.src.decimals);
  } else if (q.refuelInSourceMicro !== 0n || (refuel && refuel.units > 0n)) {
    throw refuse("it adds gas that wasn't asked for");
  }
  const spent = q.receiveMicro + q.refuelInSourceMicro;
  if (spent > asked) throw refuse("its amounts don't add up");
  const cost = asked - spent;
  if (cost > (asked * MAX_COST_BPS) / 10_000n + (c.dst.evm ? MAX_COST_FLAT_MICRO : MAX_COST_FLAT_SOLANA_MICRO)) throw refuse("it costs more than Bitdrum allows");
  return { receiveUnits: toUnits(q.receiveMicro, c.dst.decimals), costUnits: toUnits(cost, c.src.decimals), ...(refuelUnits ? { refuelUnits, refuelCostUnits } : {}) };
}

export interface CreatedCheck extends QuoteCheck {
  wallet: string;
  minReceiveUnits: bigint;
}

/**
 * Refuses the swap Layerswap created unless it's the move the human approved,
 * and returns the deposit's call data. That call is a plain USDT transfer of
 * exactly the approved amount to Layerswap's known deposit address, followed
 * by Layerswap's tag for this swap, which is how it matches the deposit.
 */
export function checkCreated(created: LayerswapCreated, c: CreatedCheck): string {
  const refuse = (why: string) => new UserError(`Layerswap's answer failed Bitdrum's check (${why}). Nothing was sent.`);
  const s = created.swap;
  if (s.status !== "user_transfer_pending") throw refuse("it isn't waiting for the deposit");
  if (s.sourceNetwork !== NETWORKS[c.src.id] || s.destinationNetwork !== c.dst.network) throw refuse("it's for other networks");
  if (!same(s.sourceToken.contract, c.src.usdt) || !sameThere(c.dst, s.destinationToken.contract, c.dst.usdt)) throw refuse("it's for another token");
  if (s.requestedMicro !== toMicro(c.units, c.src.decimals)) throw refuse("it's for a different amount");
  if (!sameThere(c.dst, s.destinationAddress, c.dst.address)) throw refuse("it pays a different address");
  if (s.sourceAddress !== null && !same(s.sourceAddress, c.wallet)) throw refuse("it expects the deposit from a different address");
  const { receiveUnits } = checkQuote(created.quote, created.refuel, c);
  if (receiveUnits < c.minReceiveUnits) throw refuse("it delivers less than you approved");

  const due = created.deposits.filter((d) => d.status === "action_required");
  if (due.length !== 1) throw refuse("its deposit steps aren't a single transfer");
  const d = due[0]!;
  if (d.step !== "deposit" || d.type !== "transfer") throw refuse("its deposit isn't a plain transfer");
  if (d.chainId !== String(c.src.chainId)) throw refuse("its deposit is on another network");
  if (!same(d.to, c.src.usdt) || !same(d.tokenContract, c.src.usdt)) throw refuse("its deposit isn't in this USDT");
  if (d.amountInBaseUnits !== null && !/^0+$/.test(d.amountInBaseUnits)) throw refuse("its deposit would send coins with the call");

  const data = d.callData ?? "";
  if (!HEX.test(data) || (data.length - 2) / 2 !== 4 + 64 + TAG_BYTES) throw refuse("its deposit isn't a plain transfer");
  let to: string;
  let amount: bigint;
  try {
    [to, amount] = ERC20.decodeFunctionData("transfer", data.slice(0, 2 + 2 * (4 + 64))) as unknown as [string, bigint];
  } catch {
    throw refuse("its deposit isn't a plain transfer");
  }
  if (amount !== c.units) throw refuse("its deposit is for a different amount");
  const recipient = getAddress(to);
  if (recipient === ZeroAddress || recipient === getAddress(c.wallet)) throw refuse("its deposit address is invalid");
  if (!DEPOSIT_ADDRESSES.has(recipient)) throw refuse("its deposit address isn't the one Bitdrum knows for Layerswap");
  // The tag's last 8 bytes are the swap's sequence number: a deposit tagged for another swap would fund that one instead.
  if (s.sequenceNumber === null || BigInt(`0x${data.slice(-16)}`) !== s.sequenceNumber) throw refuse("its deposit isn't tagged for this move");
  return data.toLowerCase();
}

/**
 * Refuses a quote from Stellar that isn't for this move, or costs more than
 * Bitdrum allows, and returns what it delivers.
 */
export function checkStellarQuote(q: LayerswapQuote, dst: Arrival, units: bigint): { receiveUnits: bigint; costUnits: bigint } {
  const refuse = (why: string) => new UserError(`Layerswap's quote failed Bitdrum's check (${why}). Nothing was sent.`);
  if (q.sourceNetwork !== STELLAR_NETWORK || q.destinationNetwork !== dst.network) throw refuse("it's for other networks");
  if (q.sourceToken.contract !== USDC_ISSUER || !same(q.destinationToken.contract, dst.usdt)) throw refuse("it's for another token");
  if (q.sourceToken.decimals !== STELLAR_DECIMALS || q.destinationToken.decimals !== dst.decimals) throw refuse("its token details don't match");
  const asked = toMicro(units, STELLAR_DECIMALS);
  if (q.requestedMicro !== asked) throw refuse("it's for a different amount");
  if (q.receiveMicro === 0n || q.receiveMicro > asked) throw refuse("its amounts don't add up");
  if (q.refuelInSourceMicro !== 0n) throw refuse("it adds gas that wasn't asked for");
  const cost = asked - q.receiveMicro;
  if (cost > (asked * MAX_COST_BPS) / 10_000n + MAX_COST_FLAT_STELLAR_MICRO) throw refuse("it costs more than Bitdrum allows");
  return { receiveUnits: toUnits(q.receiveMicro, dst.decimals), costUnits: toUnits(cost, STELLAR_DECIMALS) };
}

/**
 * Refuses the swap Layerswap created from Stellar unless it's the move the
 * human approved, and returns the deposit call to sign: Layerswap's known
 * Stellar contract, paying exactly the approved USDC to Layerswap's known
 * receiving account, tagged with this swap's sequence number.
 */
export function checkStellarCreated(created: LayerswapCreated, c: { dst: Arrival; units: bigint; from: string; minReceiveUnits: bigint }): StellarDepositCall {
  const refuse = (why: string) => new UserError(`Layerswap's answer failed Bitdrum's check (${why}). Nothing was sent.`);
  const s = created.swap;
  if (s.status !== "user_transfer_pending") throw refuse("it isn't waiting for the deposit");
  if (s.sourceNetwork !== STELLAR_NETWORK || s.destinationNetwork !== c.dst.network) throw refuse("it's for other networks");
  if (s.sourceToken.contract !== USDC_ISSUER || !same(s.destinationToken.contract, c.dst.usdt)) throw refuse("it's for another token");
  if (s.requestedMicro !== toMicro(c.units, STELLAR_DECIMALS)) throw refuse("it's for a different amount");
  if (!same(s.destinationAddress, c.dst.address)) throw refuse("it pays a different address");
  if (s.sourceAddress !== null && s.sourceAddress !== c.from) throw refuse("it expects the deposit from a different address");
  const { receiveUnits } = checkStellarQuote(created.quote, c.dst, c.units);
  if (receiveUnits < c.minReceiveUnits) throw refuse("it delivers less than you approved");

  const due = created.deposits.filter((d) => d.status === "action_required");
  if (due.length !== 1) throw refuse("its deposit steps aren't a single transfer");
  const d = due[0]!;
  if (d.step !== "deposit" || d.type !== "transfer") throw refuse("its deposit isn't a plain transfer");
  if (d.chainId !== STELLAR_PASSPHRASE) throw refuse("its deposit is on another network");
  if (d.to !== LAYERSWAP_STELLAR_DEPOSITORY) throw refuse("its deposit contract isn't the one Bitdrum knows for Layerswap");
  if (d.tokenContract !== USDC_ISSUER) throw refuse("its deposit isn't in this USDC");
  if (d.amountInBaseUnits !== c.units.toString()) throw refuse("its deposit is for a different amount");
  const args = d.encodedArgs;
  if (!args || args.length !== 4) throw refuse("its deposit isn't the call Bitdrum knows");
  const [idHex, token, receiver, amount] = args as [string, string, string, string];
  if (s.sequenceNumber === null || !/^[0-9a-f]{64}$/.test(idHex) || BigInt(`0x${idHex}`) !== s.sequenceNumber) throw refuse("its deposit isn't tagged for this move");
  if (token !== USDC_CONTRACT) throw refuse("its deposit isn't in this USDC");
  if (receiver !== LAYERSWAP_STELLAR_RECEIVER) throw refuse("its deposit account isn't the one Bitdrum knows for Layerswap");
  if (amount !== c.units.toString()) throw refuse("its deposit is for a different amount");
  return { depository: LAYERSWAP_STELLAR_DEPOSITORY, id: Uint8Array.from(Buffer.from(idHex, "hex")), token: USDC_CONTRACT, receiver: LAYERSWAP_STELLAR_RECEIVER, amount: c.units };
}

const ceilTo = (n: bigint, step: bigint) => ((n + step - 1n) / step) * step;
/** BNB sent after a move from Stellar is rounded up to a millionth of a BNB. */
const TOPUP_STEP_WEI = 1_000_000_000_000n;
/** Its price in USDC is rounded up to a thousandth of a USDC (Stellar units). */
const TOPUP_PRICE_STEP = 10_000n;

export class LayerswapBridge implements BridgeApi {
  private readonly pollMs: number;
  private readonly depositWaitMs: number;
  private readonly log?: (msg: string) => void;
  private readonly wallets: "all" | readonly string[];
  private readonly solana?: SolanaArrival;
  private readonly stellar?: StellarSource;
  /** Bitdrum's own BNB account, for moves from Stellar to BNB Smart Chain. */
  private readonly bscGas?: GasSponsor;
  /** Bitdrum's fee on moves from Stellar, in basis points of what Layerswap moves. */
  private readonly stellarFeeBps: bigint;

  constructor(
    private readonly evm: EvmUsdt,
    private readonly client: LayerswapClient,
    opts: { wallets: "all" | readonly string[]; pollMs?: number; depositWaitMs?: number; log?: (msg: string) => void; solana?: SolanaArrival; stellar?: StellarSource; stellarFeePct?: number; bscGas?: GasSponsor },
  ) {
    this.stellarFeeBps = BigInt(Math.round((opts.stellarFeePct ?? 0) * 100));
    this.wallets = opts.wallets;
    this.pollMs = opts.pollMs ?? 1_500;
    this.depositWaitMs = opts.depositWaitMs ?? DEPOSIT_WAIT_MS;
    this.log = opts.log;
    this.solana = opts.solana;
    this.stellar = opts.stellar;
    this.bscGas = opts.bscGas;
  }

  private with(more: { solana?: SolanaArrival; stellar?: StellarSource; bscGas?: GasSponsor }): LayerswapBridge {
    return new LayerswapBridge(this.evm, this.client, {
      wallets: this.wallets,
      pollMs: this.pollMs,
      depositWaitMs: this.depositWaitMs,
      stellarFeePct: Number(this.stellarFeeBps) / 100,
      ...(this.log ? { log: this.log } : {}),
      ...(this.solana ? { solana: this.solana } : {}),
      ...(this.stellar ? { stellar: this.stellar } : {}),
      ...(this.bscGas ? { bscGas: this.bscGas } : {}),
      ...more,
    });
  }

  /** The same moves, plus moves to this wallet's own Solana address. */
  toSolana(arrival: SolanaArrival): LayerswapBridge {
    return this.with({ solana: arrival });
  }

  /** The same moves, plus moves from this wallet's own Stellar address to Celo, and to BNB Smart Chain with BNB from `gas`. */
  fromStellar(source: StellarSource, gas?: GasSponsor): LayerswapBridge {
    return this.with({ stellar: source, ...(gas ? { bscGas: gas } : {}) });
  }

  /**
   * A move from Stellar arrives at this same wallet's address on Celo, where
   * the Paycrest payout starts, or on BNB Smart Chain, where Busha's does.
   */
  private stellarRoute(to: string): Arrival {
    if (!this.stellar) throw new UserError("Moving USDC from Stellar isn't available on this wallet.");
    const t = to.trim().toLowerCase();
    if (t !== "celo" && t !== "bsc") throw new UserError("Moves from Stellar go to BNB Smart Chain (bsc), where the Busha payout starts, or to Celo (celo), where the Paycrest payout starts.");
    const chain = this.evm.chains.find((c) => c.id === t);
    if (!chain) throw new UserError(`Moving USDC from Stellar to ${t === "bsc" ? "BNB Smart Chain" : "Celo"} needs that network, and this server doesn't have it on.`);
    return evmArrival(chain, this.evm.address);
  }

  /**
   * The BNB a move from Stellar to BNB Smart Chain needs Bitdrum to send, for
   * the Busha route's swap and payout, and what it costs in USDC at
   * CoinGecko's price, with the cost of sending it. None when the wallet
   * already holds enough BNB there.
   */
  private async stellarGas(dst: Arrival): Promise<{ wei: bigint; units: bigint }> {
    if (!dst.evm || dst.evm.feeCurrency) return { wei: 0n, units: 0n };
    const [held, budget] = await Promise.all([
      this.evm.rpcFor(dst.evm).balance(this.evm.address),
      this.evm.gasBudget(dst.evm.id, ARRIVAL_GAS, "native"),
    ]);
    if (held >= budget.maxFee) return { wei: 0n, units: 0n };
    const gas = this.bscGas;
    if (!gas) {
      throw new UserError(`This wallet holds too little ${dst.evm.gas} on ${dst.name} for the payout's network fees, and Bitdrum can't send it any on this server. Send a little ${dst.evm.gas} to ${this.evm.address} there, or move to Celo (celo) instead. Nothing was sent.`);
    }
    const wei = ceilTo(budget.maxFee - held, TOPUP_STEP_WEI);
    if (wei > MAX_TOPUP_WEI) throw new UserError(`${dst.name}'s network fees are unusually high right now. Nothing was sent. Try again later.`);
    const [price, cost] = await Promise.all([gas.usdPrice().catch(() => undefined), gas.sendCost()]);
    if (price === undefined) throw new UserError(`Bitdrum can't price ${dst.evm.gas} right now, so it can't charge for the network fees on ${dst.name}. Nothing was sent. Try again in a few minutes.`);
    // Stellar USDC has 7 decimals: units = BNB × price × 10^7, rounded up.
    const microUsd = BigInt(Math.ceil(price * 1e6));
    const units = ceilTo(((wei + cost) * microUsd * 10n + 10n ** 18n - 1n) / 10n ** 18n, TOPUP_PRICE_STEP);
    return { wei, units };
  }

  /**
   * `amount` is all the USDC that leaves the Stellar address: what Bitdrum's
   * sponsor spends on the move (and on opening the address, once) is paid
   * back from it, with any BNB Bitdrum sends on BNB Smart Chain and
   * Bitdrum's fee on what's moved, and Layerswap moves the rest.
   */
  private async stellarPriced(input: BridgeQuoteInput) {
    this.allowed();
    const dst = this.stellarRoute(input.to);
    const total = moveUnits(input.amount, STELLAR_DECIMALS);
    const [costs, gas] = await Promise.all([this.stellar!.sponsorCosts(), this.stellarGas(dst)]);
    if (total <= costs.units + gas.units) {
      throw new UserError(
        `That's no more than the ${decimalText(costs.units + gas.units, STELLAR_DECIMALS)} USDC this move pays back to Bitdrum for Stellar's fees${costs.opening ? " and opening the address" : ""}${gas.units ? ` and the BNB for fees on BNB Smart Chain` : ""}. Nothing was sent.`,
      );
    }
    // The fee is a share of what Layerswap moves: fee = rest × bps / (10,000 + bps), rounded up to a millionth of a USDC.
    const rest = total - costs.units - gas.units;
    const fee = this.stellarFeeBps > 0n ? ceilTo((rest * this.stellarFeeBps + 10_000n + this.stellarFeeBps - 1n) / (10_000n + this.stellarFeeBps), 10n) : 0n;
    const units = rest - fee;
    if (units <= 0n) throw new UserError("That's too little to move from Stellar after its fees. Nothing was sent.");
    const checked = checkStellarQuote(await this.client.quoteStellar(dst, units), dst, units);
    return { dst, total, units, costs, gas, fee, ...checked };
  }

  private async stellarHeld(): Promise<bigint> {
    const held = await this.stellar!.usdc();
    if (held === null) throw new UserError("This wallet's Stellar address isn't open yet. Call fund_wallet with method stellar to open it, then send USDC there. Nothing was sent.");
    return held;
  }

  private async quoteStellar(input: BridgeQuoteInput): Promise<BridgeQuoteResult> {
    const p = await this.stellarPriced(input);
    const held = await this.stellarHeld();
    if (held < p.total) {
      throw new UserError(`Not enough USDC on Stellar: this wallet holds ${decimalText(floorMicro(held, STELLAR_DECIMALS), STELLAR_DECIMALS)} USDC there. Nothing was sent.`);
    }
    return {
      from: "stellar",
      to: p.dst.id,
      sendUnits: p.units,
      receiveUnits: p.receiveUnits,
      minReceiveUnits: floorMicro((p.receiveUnits * MIN_RECEIVE_BPS) / 10_000n, p.dst.decimals),
      refuel: false,
      layerswapFeeUnits: p.costUnits,
      // Bitdrum's sponsor account pays Stellar's fee; the wallet pays it back in USDC, in serviceFeeUnits.
      maxFee: 0n,
      feeIn: "native",
      feeAsset: "XLM",
      serviceFeeUnits: p.costs.units + p.gas.units + p.fee,
      serviceFeeOpening: p.costs.opening,
      ...(p.fee > 0n ? { bitdrumFeeUnits: p.fee } : {}),
      ...(p.gas.wei > 0n ? { gasTopUpWei: p.gas.wei, gasTopUpUnits: p.gas.units } : {}),
    };
  }

  private async executeStellar(id: string, plan: BridgePlan, note: (p: BridgeProgress) => void): Promise<BridgeProgress> {
    this.allowed();
    const dst = this.stellarRoute(plan.to);
    const from = this.stellar!.address;
    if ((await this.stellarHeld()) < plan.sendUnits + (plan.serviceFeeUnits ?? 0n)) throw new UserError("This wallet's Stellar address no longer holds enough USDC for this move. Nothing was sent. Quote again.");
    const created = await this.client.createSwap({
      source_network: STELLAR_NETWORK,
      source_token: "USDC",
      destination_network: dst.network,
      destination_token: dst.usdt,
      amount: Number(decimalText(plan.sendUnits, STELLAR_DECIMALS)),
      source_address: from,
      destination_address: dst.address,
      refund_address: from,
      reference_id: id,
      refuel: false,
      use_deposit_address: false,
      // Stellar deposits go through Layerswap's contract, which tags them with the swap's id.
      use_depository: true,
    });
    note({ layerswap_id: created.swap.id });
    let call: StellarDepositCall;
    try {
      call = checkStellarCreated(created, { dst, units: plan.sendUnits, from, minReceiveUnits: plan.minReceiveUnits });
    } catch (err) {
      if (err instanceof UserError) this.log?.(`refused Layerswap swap ${created.swap.id}: ${err.message}`);
      throw err;
    }
    note({ status: "sending" });
    const r = await this.stellar!.deposit(call, (hash) => note({ deposit_tx: hash }));
    if (r.status === "failed") {
      this.log?.(`move ${id}: Stellar refused the deposit: ${r.error ?? "no reason"}`);
      return { status: "failed", deposit_tx: r.hash, error: "Stellar refused the USDC deposit, so your USDC didn't move." };
    }
    const progress = (await this.settle(id, plan, created.swap.id, r.hash, this.depositWaitMs)) ?? { status: "sending" as const, deposit_tx: r.hash };
    const back = await this.payBackSponsor(id, plan, r.hash);
    // The BNB goes out only once the wallet has paid for it.
    const gas = back.service_fee_tx ? await this.sendGas(id, plan, dst) : {};
    return { ...progress, ...back, ...gas };
  }

  /** Sends the BNB the human approved to this wallet on BNB Smart Chain. A send that fails is logged, not retried. */
  private async sendGas(id: string, plan: BridgePlan, dst: Arrival): Promise<BridgeProgress> {
    if (!plan.gasTopUpWei || !dst.evm) return {};
    if (!this.bscGas) {
      this.log?.(`move ${id}: no BNB sent: Bitdrum's BNB account isn't set up`);
      return {};
    }
    try {
      const r = await this.bscGas.send(dst.address, plan.gasTopUpWei, (hash) => this.log?.(`move ${id}: sending BNB for fees in ${hash}`));
      if (r.status === "failed") this.log?.(`move ${id}: sending BNB for fees failed: ${r.error ?? "no reason"}`);
      return r.hash && r.status !== "failed" ? { gas_topup_tx: r.hash } : {};
    } catch (err) {
      this.log?.(`move ${id}: sending BNB for fees failed: ${err instanceof Error ? err.message : String(err)}`);
      return {};
    }
  }

  /**
   * Pays the sponsor back what it spent, only once the deposit has landed: a
   * move that never went out costs the wallet nothing. A pay-back that fails
   * is logged and not retried; the opening part is charged again next move.
   */
  private async payBackSponsor(id: string, plan: BridgePlan, depositTx: string): Promise<BridgeProgress> {
    if (!plan.serviceFeeUnits) return {};
    if ((await this.stellar!.outcome(depositTx).catch(() => undefined)) !== "success") {
      this.log?.(`move ${id}: no pay-back to the Stellar sponsor: the deposit hadn't landed yet`);
      return {};
    }
    try {
      const back = await this.stellar!.payBack(plan.serviceFeeUnits);
      if (back.status === "failed") {
        this.log?.(`move ${id}: the pay-back to the Stellar sponsor failed: ${back.error ?? "no reason"}`);
        return {};
      }
      return { service_fee_tx: back.hash };
    } catch (err) {
      this.log?.(`move ${id}: the pay-back to the Stellar sponsor failed: ${err instanceof Error ? err.message : String(err)}`);
      return {};
    }
  }

  private async settleStellar(plan: BridgePlan, layerswapId: string | null, depositTx: string | null | undefined, waitMs: number): Promise<BridgeProgress | undefined> {
    if (!depositTx || !STELLAR_HASH.test(depositTx)) return undefined;
    const until = Date.now() + waitMs;
    let state = await this.stellar!.outcome(depositTx).catch(() => undefined);
    while (state === undefined && Date.now() < until) {
      await new Promise((r) => setTimeout(r, this.pollMs));
      state = await this.stellar!.outcome(depositTx).catch(() => undefined);
    }
    // Not on the ledger: it's still on its way, or it expired two minutes after it was signed and never will be.
    if (state === undefined) return undefined;
    const tx = { deposit_tx: depositTx };
    if (state === "failed") return { status: "failed", ...tx, error: "The USDC deposit on Stellar didn't go through, so your USDC didn't move." };
    const ls = layerswapId ? await this.client.swap(layerswapId).catch(() => undefined) : undefined;
    if (!ls) return { status: "bridging", ...tx };
    return { ...(await this.progress(ls, plan)), ...tx };
  }

  private allowed(): void {
    if (this.wallets !== "all" && !this.wallets.includes(this.evm.address)) throw new UserError("Moving USDT between networks isn't available on this wallet yet.");
  }

  private route(from: string, to: string): { src: EvmChain; dst: Arrival } {
    const f = from.trim().toLowerCase();
    const t = to.trim().toLowerCase();
    if (t === "solana" || f === "solana") {
      if (!this.solana) throw new UserError("Moving USDT to Solana isn't available on this wallet.");
      if (!NETWORKS[f]) throw new UserError("Moves to Solana start from Celo (celo) or BNB Smart Chain (bsc). Bitdrum doesn't move USDT away from Solana.");
      const src = this.evm.chains.find((c) => c.id === f);
      if (!src) throw new UserError("Moving USDT to Solana from there needs that network, and this server doesn't have it on.");
      return { src, dst: solanaArrival(this.solana) };
    }
    if (!NETWORKS[f] || !NETWORKS[t]) throw new UserError(this.solana ? "USDT moves between Celo (celo) and BNB Smart Chain (bsc), and from either to Solana (solana)." : "USDT moves between Celo (celo) and BNB Smart Chain (bsc).");
    if (f === t) throw new UserError("Moving USDT needs two different networks: celo and bsc.");
    const src = this.evm.chains.find((c) => c.id === f);
    const dst = this.evm.chains.find((c) => c.id === t);
    if (!src || !dst) throw new UserError("Moving USDT needs Celo and BNB Smart Chain, and this server doesn't have both on.");
    return { src, dst: evmArrival(dst, this.evm.address) };
  }

  /**
   * Whether the wallet would be stuck at `dst` without a little of its gas
   * coin. Celo takes USDT for its fees; BNB Smart Chain takes only BNB, and the
   * Busha route spends it on the swap and the payout. Solana takes only SOL,
   * which its swaps spend on fees and on opening token accounts.
   */
  private async needsGas(dst: Arrival): Promise<boolean> {
    if (!dst.evm) {
      const held = await this.solana!.lamports().catch(() => {
        throw new UserError("Couldn't read this wallet's SOL on Solana. Nothing was sent. Try again in a minute.");
      });
      return held < SOLANA_GAS_FLOOR;
    }
    if (dst.evm.feeCurrency) return false;
    const [native, budget] = await Promise.all([this.evm.rpcFor(dst.evm).balance(this.evm.address), this.evm.gasBudget(dst.evm.id, ARRIVAL_GAS, "native")]);
    return native < budget.maxFee;
  }

  private async priced(input: BridgeQuoteInput) {
    this.allowed();
    const { src, dst } = this.route(input.from, input.to);
    const units = moveUnits(input.amount, src.decimals);
    const refuel = await this.needsGas(dst);
    const { quote, refuel: gas } = await this.client.quote(src, dst, units, refuel);
    const checked = checkQuote(quote, gas, { src, dst, units, refuel });
    const refuelWorthUsd = !dst.evm && checked.refuelUnits !== undefined ? await this.refuelWorth(checked.refuelUnits, checked.refuelCostUnits!, src) : undefined;
    return { src, dst, units, refuel, ...checked, refuelWorthUsd };
  }

  /**
   * What the SOL a move buys is worth at CoinGecko's price, refusing SOL worth
   * well under the USDT it costs. Undefined when CoinGecko doesn't answer: the
   * 1 USDT cap on that cost still holds.
   */
  private async refuelWorth(units: bigint, costUnits: bigint, src: EvmChain): Promise<number | undefined> {
    const price = await this.solana!.solPrice().catch(() => undefined);
    if (price === undefined || !Number.isFinite(price) || price <= 0) return undefined;
    const worth = (Number(units) / 1e18) * price;
    const cost = Number(costUnits) / 10 ** src.decimals;
    if (worth < cost * MIN_REFUEL_WORTH) {
      throw new UserError(`Layerswap's quote failed Bitdrum's check (the SOL it adds for fees is worth about $${worth.toFixed(2)} at CoinGecko's price, but costs ${cost.toFixed(2)} USDT). Nothing was sent.`);
    }
    return Math.round(worth * 100) / 100;
  }

  async preview(input: BridgeQuoteInput): Promise<BridgePreview> {
    if (input.from.trim().toLowerCase() === "stellar") {
      const s = await this.stellarPriced(input);
      return { receiveUnits: s.receiveUnits, decimals: s.dst.decimals, refuel: false, layerswapFeeUnits: s.costUnits + s.costs.units };
    }
    const p = await this.priced(input);
    return { receiveUnits: p.receiveUnits, decimals: p.dst.decimals, refuel: p.refuel, layerswapFeeUnits: p.costUnits, ...(p.refuelCostUnits ? { refuelCostUnits: p.refuelCostUnits } : {}) };
  }

  /** The fee for the deposit, in the gas coin when the wallet holds enough, else in USDT where the chain takes it (Celo). */
  private async feePlan(src: EvmChain, units: bigint): Promise<{ feeIn: FeeChoice; maxFee: bigint; feeAsset: string }> {
    const me = this.evm.address;
    const rpc = this.evm.rpcFor(src);
    const [held, native] = await Promise.all([rpc.tokenBalance(src.usdt, me), rpc.balance(me)]);
    let feeIn: FeeChoice = "native";
    let gas = await this.evm.gasBudget(src.id, TRANSFER_GAS, "native");
    if (native < gas.maxFee) {
      if (!src.feeCurrency) throw new UserError(`Not enough ${src.gas} on ${src.name} for the network fee. Send a little ${src.gas} to ${me} on ${src.name}. Nothing was sent.`);
      feeIn = "usdt";
      gas = await this.evm.gasBudget(src.id, TRANSFER_GAS, "usdt");
    }
    const scale = 10n ** BigInt(18 - src.decimals);
    const gasInUsdt = feeIn === "usdt" ? (gas.maxFee + scale - 1n) / scale : 0n;
    if (held < units + gasInUsdt) {
      const most = floorMicro(held > gasInUsdt ? held - gasInUsdt : 0n, src.decimals);
      throw new UserError(
        `Not enough USDT on ${src.name}: this wallet holds ${decimalText(floorMicro(held, src.decimals), src.decimals)} USDT` +
          `${gasInUsdt > 0n ? ` and its network fee takes up to ${decimalText(floorMicro(gasInUsdt + toUnits(1n, src.decimals) - 1n, src.decimals), src.decimals)} USDT` : ""}, ` +
          `so the most it can move is ${decimalText(most, src.decimals)} USDT. Nothing was sent.`,
      );
    }
    return { feeIn, ...gas };
  }

  /** Whether the wallet still holds the approved amount, and the approved network fee in the asset approved to pay it. */
  private async fundable(src: EvmChain, plan: BridgePlan): Promise<void> {
    const me = this.evm.address;
    const rpc = this.evm.rpcFor(src);
    const [held, native] = await Promise.all([rpc.tokenBalance(src.usdt, me), rpc.balance(me)]);
    const scale = 10n ** BigInt(18 - src.decimals);
    const gasInUsdt = plan.feeIn === "usdt" ? (plan.maxFee + scale - 1n) / scale : 0n;
    if (held < plan.sendUnits + gasInUsdt) throw new UserError(`This wallet no longer holds enough USDT on ${src.name} for this move${gasInUsdt > 0n ? " and its network fee" : ""}. Nothing was sent. Quote again.`);
    if (plan.feeIn === "native" && native < plan.maxFee) throw new UserError(`Not enough ${src.gas} on ${src.name} for the network fee you approved. Nothing was sent. Quote again.`);
  }

  async quote(input: BridgeQuoteInput): Promise<BridgeQuoteResult> {
    if (input.from.trim().toLowerCase() === "stellar") return this.quoteStellar(input);
    const p = await this.priced(input);
    const fee = await this.feePlan(p.src, p.units);
    return {
      from: p.src.id,
      to: p.dst.id,
      ...(p.dst.evm ? {} : { toAddress: p.dst.address }),
      sendUnits: p.units,
      receiveUnits: p.receiveUnits,
      minReceiveUnits: floorMicro((p.receiveUnits * MIN_RECEIVE_BPS) / 10_000n, p.dst.decimals),
      refuel: p.refuel,
      layerswapFeeUnits: p.costUnits,
      ...(p.refuelUnits ? { refuelUnits: p.refuelUnits, refuelCostUnits: p.refuelCostUnits } : {}),
      ...(p.refuelWorthUsd !== undefined ? { refuelWorthUsd: p.refuelWorthUsd } : {}),
      maxFee: fee.maxFee,
      feeIn: fee.feeIn,
      feeAsset: fee.feeAsset,
    };
  }

  /**
   * Runs an approved move: creates Layerswap's swap, checks it and its deposit
   * against the approval, then sends the exact deposit once. `note` records
   * each step as it happens.
   */
  async execute(id: string, plan: BridgePlan, note: (p: BridgeProgress) => void): Promise<BridgeProgress> {
    if (plan.from === "stellar") return this.executeStellar(id, plan, note);
    this.allowed();
    const { src, dst } = this.route(plan.from, plan.to);
    // A move to Solana runs only to the address the human saw.
    if (!dst.evm && plan.toAddress !== dst.address) throw new UserError("This move was approved for a different Solana address. Nothing was sent. Quote again.");
    const me = this.evm.address;
    // Checked before anything is created: a wallet that can't fund the deposit as approved gets no swap at Layerswap.
    await this.fundable(src, plan);
    const created = await this.client.createSwap({
      source_network: NETWORKS[src.id],
      source_token: src.usdt,
      destination_network: dst.network,
      destination_token: dst.usdt,
      amount: Number(decimalText(plan.sendUnits, src.decimals)),
      source_address: me,
      destination_address: dst.address,
      refund_address: me,
      reference_id: id,
      refuel: plan.refuel,
      use_deposit_address: false,
    });
    note({ layerswap_id: created.swap.id });
    let data: string;
    try {
      data = checkCreated(created, { src, dst, units: plan.sendUnits, refuel: plan.refuel, wallet: me, minReceiveUnits: plan.minReceiveUnits });
    } catch (err) {
      // What's checked is Bitdrum's to fix, so the server log keeps which part failed. Layerswap's own words stay out of it.
      if (err instanceof UserError) this.log?.(`refused Layerswap swap ${created.swap.id}: ${err.message}`);
      throw err;
    }
    // The gas estimate also simulates the transfer: one that would revert stops here, unsigned.
    const q = await this.evm.quoteCall(src.id, src.usdt, data, plan.feeIn, plan.maxFee);
    if (!q.call || q.call.to !== getAddress(src.usdt) || q.call.data.toLowerCase() !== data) throw new UserError("Bitdrum couldn't build the exact deposit. Nothing was sent.");
    note({ status: "sending" });
    const sent = await this.evm.sendOrKeep(`${id}-deposit`, q);
    if (sent?.txHash) {
      note({ deposit_tx: sent.txHash });
      void this.client.speedUp(created.swap.id, sent.txHash).catch(() => {});
    }
    return (await this.settle(id, plan, created.swap.id, null, this.depositWaitMs)) ?? { status: "sending" };
  }

  async gasOn(chain: string): Promise<bigint> {
    const c = this.evm.chains.find((x) => x.id === chain.trim().toLowerCase() && NETWORKS[x.id]);
    if (!c) throw new UserError("USDT moves between Celo (celo) and BNB Smart Chain (bsc).");
    return this.evm.rpcFor(c).balance(this.evm.address);
  }

  /** How much `token` a transaction on `chain` paid this wallet. Undefined: no receipt yet. Zero: it reverted or paid elsewhere. */
  private async paidHere(chain: EvmChain, hash: string): Promise<bigint | undefined> {
    const r = await this.evm.rpcFor(chain).receipt(hash).catch(() => null);
    if (!r) return undefined;
    if (r.status !== 1) return 0n;
    const me = zeroPadValue(this.evm.address, 32).toLowerCase();
    return (r.logs ?? [])
      .filter((l) => same(l.address, chain.usdt) && l.topics[0] === TRANSFER_TOPIC && l.topics[2]?.toLowerCase() === me)
      .reduce((sum, l) => sum + BigInt(l.data), 0n);
  }

  /** How much USDT a delivery paid this wallet at `dst`, read from that chain. Undefined: no record of it yet. Zero: it failed or paid elsewhere. */
  private async arrived(dst: Arrival, tx: string): Promise<bigint | undefined> {
    if (dst.evm) return TX_HASH.test(tx) ? this.paidHere(dst.evm, tx) : undefined;
    if (!SOLANA_SIGNATURE.test(tx)) return undefined;
    return (await this.solana!.received(tx).catch(() => undefined))?.usdt;
  }

  /** Where a move stands. Undefined: its deposit never had a transaction, so no USDT left. */
  async settle(id: string, plan: BridgePlan, layerswapId: string | null, depositTx?: string | null, waitMs = 0): Promise<BridgeProgress | undefined> {
    if (plan.from === "stellar") return this.stellar ? this.settleStellar(plan, layerswapId, depositTx, waitMs) : undefined;
    const key = `${id}-deposit`;
    if (!this.evm.has(key)) return undefined;
    const s = await this.evm.settled(key, waitMs, this.pollMs);
    const tx = s.txHash ? { deposit_tx: s.txHash } : {};
    const fee = s.feePaid ? { fee_paid: s.feePaid.toString() } : {};
    if (s.status === "failed" && !s.nonceTaken) return { status: "failed", ...tx, ...fee, error: "The USDT transfer didn't go through, so your USDT didn't move." };
    if (s.status === "pending" && !s.nonceTaken) return { status: "sending", ...tx };
    const ls = layerswapId ? await this.client.swap(layerswapId).catch(() => undefined) : undefined;
    const seen = ls !== undefined && ls.status !== "user_transfer_pending" && ls.status !== "expired";
    if (s.nonceTaken && !seen) {
      // No receipt either way: only Layerswap having the money settles it.
      return s.status === "failed"
        ? { status: "failed", ...tx, error: "Bitdrum can't confirm this USDT transfer: another transaction took its place. Check your USDT balance before moving it again." }
        : { status: "sending", ...tx };
    }
    if (!ls) return { status: "bridging", ...tx, ...fee };
    if (ls.status === "user_transfer_pending" && s.txHash) void this.client.speedUp(ls.id, s.txHash).catch(() => {});
    return { ...(await this.progress(ls, plan)), ...tx, ...fee };
  }

  private async progress(ls: LayerswapSwap, plan: BridgePlan): Promise<BridgeProgress> {
    const fromStellar = plan.from === "stellar";
    const routed = fromStellar ? undefined : this.route(plan.from, plan.to);
    const dst = routed ? routed.dst : this.stellarRoute(plan.to);
    const src = { name: fromStellar ? "Stellar" : routed!.src.name };
    const coin = fromStellar ? "USDC" : "USDT";
    const hashOf = (type: string) => ls.transactions.find((t) => t.type === type && t.hash)?.hash ?? undefined;
    if (ls.status === "completed") {
      const out = hashOf("output");
      if (!out) return { status: "bridging" };
      const got = await this.arrived(dst, out);
      if (got === undefined) return { status: "bridging", output_tx: out };
      if (got === 0n) {
        return { status: "stuck", output_tx: out, error: `Layerswap says it delivered, but its transaction paid this wallet nothing on ${dst.name}. Ask Layerswap's support about it, with the Layerswap id and the deposit transaction.` };
      }
      const refuel = hashOf("refuel");
      return {
        status: "completed",
        output_tx: out,
        received_units: got.toString(),
        ...(refuel ? { refuel_tx: refuel } : {}),
        ...(got < plan.minReceiveUnits ? { error: "This delivered less than the minimum you approved." } : {}),
      };
    }
    if (ls.status === "refunded") {
      const back = hashOf("refund");
      const got = !back
        ? undefined
        : fromStellar
          ? STELLAR_HASH.test(back)
            ? await this.stellar!.received(back).catch(() => undefined)
            : undefined
          : TX_HASH.test(back)
            ? await this.paidHere(routed!.src, back)
            : undefined;
      if (!back || got === undefined) return { status: "refund_pending", ...(back ? { refund_tx: back } : {}), error: `Layerswap couldn't deliver this and is returning the ${coin} to this wallet on ${src.name}.` };
      return { status: "refunded", refund_tx: back, refunded_units: got.toString(), error: `Layerswap couldn't deliver this and returned the ${coin} to this wallet on ${src.name}, minus its network fee.` };
    }
    if (ls.status === "pending_refund") return { status: "refund_pending", error: `Layerswap couldn't deliver this and is returning the ${coin} to this wallet on ${src.name}.` };
    if (ls.status === "failed" || ls.status === "expired") {
      return { status: "stuck", error: `Layerswap has the ${coin} but reports this move as failed. Ask Layerswap's support to return it, with the Layerswap id and the deposit transaction.` };
    }
    return { status: "bridging" };
  }
}
