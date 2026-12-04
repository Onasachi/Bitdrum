/**
 * Checks a swap transaction Jupiter built before this wallet signs it. Jupiter
 * is a third party, so nothing it returns is trusted: the transaction must do
 * the approved swap and nothing else, or it isn't signed.
 *
 * What passes:
 * - This wallet is the only signer and pays the fee.
 * - Compute-budget instructions, with a priority fee at most the approved cap.
 * - Creating this wallet's own token accounts for the two tokens, paid by it.
 * - Selling SOL: one transfer of exactly the amount sold into this wallet's
 *   wrapped-SOL account, and syncing that account.
 * - Closing this wallet's wrapped-SOL account back into this wallet.
 * - Exactly one Jupiter route that spends exactly the approved amount from
 *   this wallet's account for the sold token, pays this wallet's account for
 *   the bought token, takes no platform fee, and whose own on-chain minimum
 *   is at least the approved one. Jupiter's program enforces that minimum, so
 *   the swap either pays at least that much or fails whole.
 *
 * Every other program or instruction is refused. Pure, like tx.ts, so the
 * passkey page can run the same check.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import {
  ATA_PROGRAM,
  COMPUTE_BUDGET_PROGRAM,
  JUPITER_PROGRAM,
  SYSTEM_PROGRAM,
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  WSOL_MINT,
  associatedTokenAddress,
  parseTransaction,
  staticKey,
  u16le,
  u32le,
  u64le,
  type CompiledInstruction,
  type SolanaMessage,
} from "./tx.js";

/** One side of a swap: a token by its mint, or SOL itself, which trades as wrapped SOL inside the transaction. */
export interface SwapSide {
  mint: string;
  /** SOL itself: `mint` is then WSOL_MINT. */
  native: boolean;
  /** The token's program: TOKEN_PROGRAM or TOKEN_2022_PROGRAM. */
  program: string;
}

/** What the human approved. */
export interface SolanaSwapTerms {
  owner: string;
  sell: SwapSide;
  buy: SwapSide;
  /** Exactly this much leaves the wallet's sold token, in its base units (lamports for SOL). */
  sellUnits: bigint;
  /** The wallet must receive at least this much of the bought token, in its base units. */
  minBuyUnits: bigint;
  /** The most the priority fee may cost, in lamports. */
  maxPriorityLamports: bigint;
}

export interface CheckedSwap {
  /** What the transaction's compute budget lets the priority fee reach, in lamports. */
  priorityLamports: bigint;
  /** Token accounts it may create for this wallet, each costing the rent to open it. */
  creates: string[];
  quotedOut: bigint;
  /** The least Jupiter's program lets the swap pay. */
  minOut: bigint;
  slippageBps: number;
}

export class UnsafeSolanaTransaction extends Error {
  constructor(why: string) {
    super(`Bitdrum checked the transaction Jupiter built and refused it: ${why}. Nothing was signed or swapped.`);
    this.name = "UnsafeSolanaTransaction";
  }
}

const discriminator = (name: string) => sha256(new TextEncoder().encode(`global:${name}`)).subarray(0, 8);
const ROUTE = discriminator("route");
const SHARED_ROUTE = discriminator("shared_accounts_route");
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length >= b.length && b.every((x, i) => a[i] === x);

/** Jupiter's route arguments end with in_amount u64, quoted_out_amount u64, slippage_bps u16 and platform_fee_bps u8. */
const ROUTE_TAIL = 19;
/** Solana's default compute limit per instruction when a transaction sets none, and the most any transaction gets. */
const DEFAULT_UNITS_PER_IX = 200_000;
const MAX_UNITS = 1_400_000;

export function sideOf(mint: string, program: string = TOKEN_PROGRAM): SwapSide {
  return { mint, native: mint === WSOL_MINT, program: mint === WSOL_MINT ? TOKEN_PROGRAM : program };
}

/** Throws UnsafeSolanaTransaction unless `bytes` is exactly the approved swap. */
export function checkSwapTransaction(bytes: Uint8Array, terms: SolanaSwapTerms): CheckedSwap {
  const refuse = (why: string): never => {
    throw new UnsafeSolanaTransaction(why);
  };
  let tx;
  try {
    tx = parseTransaction(bytes);
  } catch (err) {
    return refuse(`it couldn't be read (${err instanceof Error ? err.message : String(err)})`);
  }
  const m = tx.message;
  const { owner, sell, buy } = terms;
  if (m.requiredSignatures !== 1 || m.readonlySigned !== 0) refuse("it needs a signature other than this wallet's");
  if (m.staticKeys[0] !== owner) refuse("this wallet doesn't pay its fee");
  if (sell.mint === buy.mint) refuse("it sells and buys the same token");
  for (const side of [sell, buy]) if (side.program !== TOKEN_PROGRAM && side.program !== TOKEN_2022_PROGRAM) refuse("one of its tokens isn't an SPL token");

  const wsolAccount = associatedTokenAddress(owner, WSOL_MINT, TOKEN_PROGRAM);
  const account = (side: SwapSide) => (side.native ? wsolAccount : associatedTokenAddress(owner, side.mint, side.program));
  const source = account(sell);
  const destination = account(buy);
  const own = new Set([source, destination]);
  const key = (ix: CompiledInstruction, i: number): string | undefined => {
    const index = ix.accounts[i];
    return index === undefined ? undefined : staticKey(m, index);
  };

  let units: number | undefined;
  let microLamportsPerUnit: bigint | undefined;
  let sizeLimitSet = false;
  let wrapped = false;
  let route: CheckedSwap | undefined;
  const creates: string[] = [];
  let others = 0;

  for (const ix of m.instructions) {
    const program = staticKey(m, ix.programIndex);
    if (program === undefined) refuse("it calls a program through a lookup table, which can't be checked");
    const d = ix.data;
    if (program !== COMPUTE_BUDGET_PROGRAM) others++;
    switch (program) {
      case COMPUTE_BUDGET_PROGRAM: {
        if (d[0] === 2 && d.length === 5 && units === undefined) units = u32le(d, 1);
        else if (d[0] === 3 && d.length === 9 && microLamportsPerUnit === undefined) microLamportsPerUnit = u64le(d, 1);
        else if (d[0] === 4 && d.length === 5 && !sizeLimitSet) sizeLimitSet = true;
        else refuse("it sets its compute budget in a way Bitdrum doesn't allow");
        break;
      }
      case ATA_PROGRAM: {
        // Create (empty data or 0) and CreateIdempotent (1): payer, account, wallet, mint, system, token program.
        if (!(d.length === 0 || (d.length === 1 && (d[0] === 0 || d[0] === 1)))) refuse("it uses the token-account program for something other than opening an account");
        if (key(ix, 0) !== owner || key(ix, 2) !== owner) refuse("it opens a token account for someone else");
        const opened = key(ix, 1);
        if (opened === undefined || !own.has(opened)) refuse("it opens a token account Bitdrum didn't expect");
        creates.push(opened!);
        break;
      }
      case SYSTEM_PROGRAM: {
        // Only selling SOL needs the system program: one transfer of the amount sold, into this wallet's wrapped-SOL account.
        if (d.length !== 12 || u32le(d, 0) !== 2) refuse("it uses the system program for something other than wrapping the SOL it sells");
        if (!sell.native || wrapped) refuse("it moves SOL that isn't the SOL being sold");
        if (key(ix, 0) !== owner || key(ix, 1) !== wsolAccount) refuse("it sends SOL somewhere other than this wallet's wrapped-SOL account");
        if (u64le(d, 4) !== terms.sellUnits) refuse("it wraps a different amount of SOL than was approved");
        wrapped = true;
        break;
      }
      case TOKEN_PROGRAM:
      case TOKEN_2022_PROGRAM: {
        if (d.length !== 1) refuse("it calls the token program in a way Bitdrum doesn't allow");
        if (d[0] === 17) {
          // SyncNative: makes the wrapped-SOL account count the SOL just sent to it.
          if (!sell.native && !buy.native) refuse("it wraps SOL in a swap that has none");
          if (key(ix, 0) !== wsolAccount) refuse("it syncs an account that isn't this wallet's wrapped SOL");
        } else if (d[0] === 9) {
          // CloseAccount: account, where its SOL goes, its owner. Only the wrapped-SOL account, back into this wallet.
          if (key(ix, 0) !== wsolAccount || key(ix, 1) !== owner || key(ix, 2) !== owner) refuse("it closes a token account other than this wallet's wrapped SOL, or pays it elsewhere");
        } else refuse("it calls the token program in a way Bitdrum doesn't allow");
        break;
      }
      case JUPITER_PROGRAM: {
        if (route) refuse("it holds more than one Jupiter route");
        route = checkRoute(m, ix, terms, source, destination, refuse);
        break;
      }
      default:
        refuse(`it calls a program Bitdrum doesn't allow (${program})`);
    }
  }
  if (!route) return refuse("it holds no Jupiter route");
  if (sell.native && !wrapped) refuse("it sells SOL without wrapping exactly the amount approved");

  const limit = BigInt(units ?? Math.min(MAX_UNITS, DEFAULT_UNITS_PER_IX * others));
  const priorityLamports = microLamportsPerUnit === undefined ? 0n : (limit * microLamportsPerUnit + 999_999n) / 1_000_000n;
  if (priorityLamports > terms.maxPriorityLamports) refuse(`its priority fee could reach ${priorityLamports} lamports, more than the ${terms.maxPriorityLamports} approved`);
  return { ...route, priorityLamports, creates };
}

function checkRoute(m: SolanaMessage, ix: CompiledInstruction, terms: SolanaSwapTerms, source: string, destination: string, refuse: (why: string) => never): CheckedSwap {
  const d = ix.data;
  const shared = sameBytes(d, SHARED_ROUTE);
  if (!shared && !sameBytes(d, ROUTE)) refuse("its Jupiter instruction isn't a route Bitdrum knows how to check");
  if (d.length < 8 + ROUTE_TAIL) refuse("its Jupiter route is too short");
  const at = (i: number) => {
    const index = ix.accounts[i];
    return index === undefined ? undefined : staticKey(m, index);
  };
  // Accounts, from Jupiter's IDL.
  // route: token_program, user_transfer_authority, user_source, user_destination, destination (or none), destination_mint, platform_fee (or none), …
  // shared_accounts_route: token_program, program_authority, user_transfer_authority, source, program_source, program_destination, destination, source_mint, destination_mint, platform_fee (or none), …
  const [authority, src, dst, platformFee] = shared ? [at(2), at(3), at(6), at(9)] : [at(1), at(2), at(3), at(6)];
  if (authority !== terms.owner) refuse("its Jupiter route spends for someone other than this wallet");
  if (src !== source) refuse("its Jupiter route spends from an account other than this wallet's");
  if (dst !== destination) refuse("its Jupiter route pays an account other than this wallet's");
  if (!shared) {
    const override = at(4);
    if (override !== JUPITER_PROGRAM && override !== destination) refuse("its Jupiter route sends the result to another account");
  }
  if (platformFee !== JUPITER_PROGRAM) refuse("its Jupiter route takes a platform fee");
  const t = d.length - ROUTE_TAIL;
  const inAmount = u64le(d, t);
  const quotedOut = u64le(d, t + 8);
  const slippageBps = u16le(d, t + 16);
  const platformFeeBps = d[t + 18]!;
  if (platformFeeBps !== 0) refuse("its Jupiter route takes a platform fee");
  if (inAmount !== terms.sellUnits) refuse("its Jupiter route sells a different amount than was approved");
  if (slippageBps > 10_000) refuse("its Jupiter route has an impossible slippage");
  const minOut = (quotedOut * BigInt(10_000 - slippageBps)) / 10_000n;
  if (minOut < terms.minBuyUnits) refuse("its Jupiter route accepts less than the minimum that was approved");
  return { priorityLamports: 0n, creates: [], quotedOut, minOut, slippageBps };
}
