/**
 * The few Solana JSON-RPC calls Bitdrum needs, over fetch. The public
 * mainnet endpoint by default (it limits requests, so busy wallets should set
 * SOLANA_RPC_URL to their own provider).
 */
import { base64 } from "@scure/base";
import { base58 } from "@scure/base";
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM, u64le } from "./tx.js";

export const PUBLIC_SOLANA_RPC = "https://api.mainnet-beta.solana.com";

export class SolanaRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    message: string,
  ) {
    super(`Solana's network refused ${method}: ${message}`);
    this.name = "SolanaRpcError";
  }
}

/** A mint account, read from its bytes: the facts a token check relies on. */
export interface MintAccount {
  program: string;
  decimals: number;
  supply: bigint;
  /** Who can still create more of the token. Null: nobody, ever. */
  mintAuthority: string | null;
  /** Who can freeze holders' accounts so they can't move the token. Null: nobody. */
  freezeAuthority: string | null;
}

export interface TokenBalance {
  /** The token account. */
  account: string;
  mint: string;
  amount: bigint;
  decimals: number;
  program: string;
}

export interface SignatureStatus {
  confirmationStatus?: "processed" | "confirmed" | "finalized";
  err: unknown;
  slot: number;
}

export interface SimulatedAccount {
  lamports: bigint;
  owner: string;
  data: Uint8Array;
}

export interface Simulation {
  err: unknown;
  logs: string[];
  /** In the order asked for. Null: the account doesn't exist after the transaction. */
  accounts: Array<SimulatedAccount | null>;
  unitsConsumed?: number;
}

/** What a landed transaction did to one wallet, from the chain's own record. */
export interface LandedTransaction {
  err: unknown;
  /** Lamports. */
  fee: bigint;
  /** The wallet's SOL before and after, in lamports. */
  solBefore: bigint;
  solAfter: bigint;
  /** The wallet's balance of each token before and after, in base units, by mint. */
  tokensBefore: Map<string, bigint>;
  tokensAfter: Map<string, bigint>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The calls swaps and token checks make. Tests stand in a fake chain. */
export type SolanaChain = Pick<SolanaRpc, "balance" | "tokenBalances" | "account" | "exist" | "mint" | "rentExempt" | "blockHeight" | "send" | "statuses" | "simulate" | "landed" | "latestBlockhash">;

export class SolanaRpc {
  constructor(
    readonly url: string = PUBLIC_SOLANA_RPC,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly timeoutMs = 15_000,
  ) {}

  async call<T>(method: string, params: unknown[]): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let status: number;
      let body: { result?: T; error?: { code?: number; message?: string } } | undefined;
      try {
        const res = await this.fetchFn(this.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        status = res.status;
        // Read inside the timeout's reach: a body that stalls or can't be read is no answer either.
        body = res.ok ? ((await res.json()) as NonNullable<typeof body>) : undefined;
      } catch (err) {
        if (attempt < 2) {
          await sleep(400 * 2 ** attempt);
          continue;
        }
        throw new Error(`Solana's network didn't answer ${method}: ${err instanceof Error ? err.message : String(err)}`);
      }
      // The public endpoint limits requests: back off a little, then give up. Under load it has also answered 413 (2026-12-06).
      if ((status === 429 || status === 413 || status >= 500) && attempt < 3) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (!body) throw new Error(`Solana's network answered ${status} to ${method}.`);
      if (body.error) throw new SolanaRpcError(method, body.error.code, body.error.message ?? "unknown error");
      return body.result as T;
    }
  }

  /** Lamports at a confirmed commitment. */
  async balance(address: string): Promise<bigint> {
    const r = await this.call<{ value: number }>("getBalance", [address, { commitment: "confirmed" }]);
    return BigInt(r.value);
  }

  /** Every token account the owner holds, under both token programs. */
  async tokenBalances(owner: string): Promise<TokenBalance[]> {
    type Parsed = { pubkey: string; account: { data: { parsed?: { info?: { mint?: string; tokenAmount?: { amount?: string; decimals?: number } } } } } };
    const lists = await Promise.all(
      [TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map(async (program) => {
        const r = await this.call<{ value: Parsed[] }>("getTokenAccountsByOwner", [owner, { programId: program }, { encoding: "jsonParsed", commitment: "confirmed" }]);
        return r.value.flatMap((a): TokenBalance[] => {
          const info = a.account.data.parsed?.info;
          if (!info?.mint || info.tokenAmount?.amount === undefined || info.tokenAmount.decimals === undefined) return [];
          return [{ account: a.pubkey, mint: info.mint, amount: BigInt(info.tokenAmount.amount), decimals: info.tokenAmount.decimals, program }];
        });
      }),
    );
    return lists.flat();
  }

  /** An account's raw bytes and owner program. Undefined: it doesn't exist. */
  async account(address: string): Promise<{ owner: string; lamports: bigint; data: Uint8Array } | undefined> {
    const r = await this.call<{ value: { owner: string; lamports: number; data: [string, string] } | null }>("getAccountInfo", [address, { encoding: "base64", commitment: "confirmed" }]);
    if (!r.value) return undefined;
    return { owner: r.value.owner, lamports: BigInt(r.value.lamports), data: base64.decode(r.value.data[0]) };
  }

  /** Whether each account exists, in order. */
  async exist(addresses: string[]): Promise<boolean[]> {
    const r = await this.call<{ value: Array<unknown | null> }>("getMultipleAccounts", [addresses, { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" }]);
    return r.value.map((v) => v !== null);
  }

  /** A mint's decimals and authorities, read from the chain itself. Undefined: no such token. */
  async mint(address: string): Promise<MintAccount | undefined> {
    const a = await this.account(address);
    if (!a) return undefined;
    if (a.owner !== TOKEN_PROGRAM && a.owner !== TOKEN_2022_PROGRAM) throw new Error(`${address} isn't a token mint.`);
    return parseMint(a.owner, a.data);
  }

  async rentExempt(size: number): Promise<bigint> {
    return BigInt(await this.call<number>("getMinimumBalanceForRentExemption", [size, { commitment: "confirmed" }]));
  }

  /** A recent blockhash for a new transaction, and the last block height it's valid at. */
  async latestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    const r = await this.call<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
    return r.value;
  }

  async blockHeight(): Promise<number> {
    return this.call<number>("getBlockHeight", [{ commitment: "confirmed" }]);
  }

  /** Broadcasts a signed transaction. Preflight is skipped: Bitdrum simulates it itself first. */
  async send(tx: Uint8Array): Promise<string> {
    return this.call<string>("sendTransaction", [base64.encode(tx), { encoding: "base64", skipPreflight: true, maxRetries: 0 }]);
  }

  async statuses(signatures: string[]): Promise<Array<SignatureStatus | null>> {
    const r = await this.call<{ value: Array<SignatureStatus | null> }>("getSignatureStatuses", [signatures, { searchTransactionHistory: true }]);
    return r.value;
  }

  /** Runs a transaction against the current state without sending it, and returns `addresses` as they'd be after. */
  async simulate(tx: Uint8Array, addresses: string[]): Promise<Simulation> {
    type Raw = { value: { err: unknown; logs: string[] | null; accounts: Array<{ lamports: number; owner: string; data: [string, string] } | null> | null; unitsConsumed?: number } };
    const r = await this.call<Raw>("simulateTransaction", [
      base64.encode(tx),
      { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses } },
    ]);
    return {
      err: r.value.err,
      logs: r.value.logs ?? [],
      accounts: (r.value.accounts ?? addresses.map(() => null)).map((a) => (a ? { lamports: BigInt(a.lamports), owner: a.owner, data: base64.decode(a.data[0]) } : null)),
      unitsConsumed: r.value.unitsConsumed,
    };
  }

  /** What a landed transaction did to `wallet`. Undefined: the chain has no record of it (yet). */
  async landed(signature: string, wallet: string): Promise<LandedTransaction | undefined> {
    type TokenBal = { accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string } };
    type Raw = {
      meta: { err: unknown; fee: number; preBalances: number[]; postBalances: number[]; preTokenBalances?: TokenBal[]; postTokenBalances?: TokenBal[]; loadedAddresses?: { writable: string[]; readonly: string[] } } | null;
      transaction: { message: { accountKeys: string[] } };
    } | null;
    const r = await this.call<Raw>("getTransaction", [signature, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
    if (!r?.meta) return undefined;
    const keys = [...r.transaction.message.accountKeys, ...(r.meta.loadedAddresses?.writable ?? []), ...(r.meta.loadedAddresses?.readonly ?? [])];
    const at = keys.indexOf(wallet);
    const tokens = (list: TokenBal[] | undefined) => {
      const out = new Map<string, bigint>();
      for (const b of list ?? []) if (b.owner === wallet) out.set(b.mint, (out.get(b.mint) ?? 0n) + BigInt(b.uiTokenAmount.amount));
      return out;
    };
    return {
      err: r.meta.err,
      fee: BigInt(r.meta.fee),
      solBefore: at < 0 ? 0n : BigInt(r.meta.preBalances[at] ?? 0),
      solAfter: at < 0 ? 0n : BigInt(r.meta.postBalances[at] ?? 0),
      tokensBefore: tokens(r.meta.preTokenBalances),
      tokensAfter: tokens(r.meta.postTokenBalances),
    };
  }
}

const pubkeyAt = (data: Uint8Array, offset: number) => base58.encode(data.subarray(offset, offset + 32));
const optionAt = (data: Uint8Array, offset: number) => new DataView(data.buffer, data.byteOffset + offset, 4).getUint32(0, true) === 1;

/**
 * An SPL mint's first 82 bytes, the same under both token programs:
 * mint_authority COption<Pubkey> (4+32), supply u64, decimals u8,
 * is_initialized u8, freeze_authority COption<Pubkey> (4+32).
 */
export function parseMint(program: string, data: Uint8Array): MintAccount {
  if (data.length < 82) throw new Error("That account is too short to be a token mint.");
  return {
    program,
    mintAuthority: optionAt(data, 0) ? pubkeyAt(data, 4) : null,
    supply: u64le(data, 36),
    decimals: data[44]!,
    freezeAuthority: optionAt(data, 46) ? pubkeyAt(data, 50) : null,
  };
}

/** A token account's balance: the u64 after its mint and owner. */
export function tokenAccountAmount(data: Uint8Array): bigint {
  if (data.length < 72) throw new Error("That account is too short to be a token account.");
  return u64le(data, 64);
}

/** A token account's owner: the 32 bytes after its mint. */
export function tokenAccountOwner(data: Uint8Array): string {
  if (data.length < 64) throw new Error("That account is too short to be a token account.");
  return pubkeyAt(data, 32);
}
