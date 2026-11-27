/**
 * The server's side of browser signing. For a self-custodial wallet the
 * server holds no key: when a payment it is carrying out needs a signature,
 * it sends the unsigned transaction to the page that approved that payment,
 * and accepts only exactly that transaction back, signed by this wallet.
 * Outside an approved payment there is no page to ask, so nothing is signed.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Transaction, TypedDataEncoder, getAddress, recoverAddress } from "ethers";
import { UserError } from "../errors.js";
import { CIP64_TYPE, parseCip64 } from "../wallet/celo-tx.js";
import type { EvmSigner, EvmTx } from "../wallet/evm.js";
import { tronAddressFromEvm } from "./keys.js";
import { evmTxToJson, tronPermitDigest, type EvmTxJson, type SignableEvmTx, type TronPermit, type TypedData } from "./sign.js";

/** Which approval a payment step is carried out under, and the page holding that approval's keys. */
export interface SigningScope {
  planId: string;
  /** The bridge group of the page that approved it: only that page holds the keys. */
  group: string;
}

/** Payment code runs its steps inside `signingScope.run(scope, …)`; a signer reads it here. */
export const signingScope = new AsyncLocalStorage<SigningScope>();

export type SignJob =
  | { kind: "evm"; planId: string; tx: EvmTxJson }
  | { kind: "typed"; planId: string; data: TypedData }
  | { kind: "tron"; planId: string; permit: TronPermit; use: number };

/** Delivers a job to the page holding the keys and resolves with what it signed. */
export interface PageSigner {
  sign(group: string, job: SignJob): Promise<string>;
}

function currentScope(): SigningScope {
  const s = signingScope.getStore();
  if (!s) throw new UserError("This wallet signs only in your browser, after you approve on your Bitdrum page. Nothing was sent.");
  return s;
}

const refuse = (why: string) => new UserError(`The Bitdrum page's answer was refused (${why}). Nothing was sent.`);

/** An EVM signer whose key never leaves the human's browser. */
export class RemoteEvmSigner implements EvmSigner {
  readonly address: string;

  constructor(
    address: string,
    private readonly page: PageSigner,
  ) {
    this.address = getAddress(address);
  }

  async signTransaction(tx: EvmTx): Promise<string> {
    const s = currentScope();
    const raw = await this.page.sign(s.group, { kind: "evm", planId: s.planId, tx: evmTxToJson(tx as SignableEvmTx) });
    checkSignedAsAsked(raw, tx as SignableEvmTx, this.address);
    return raw;
  }

  async signTypedData(data: TypedData): Promise<string> {
    const s = currentScope();
    const sig = await this.page.sign(s.group, { kind: "typed", planId: s.planId, data });
    let signer: string;
    try {
      signer = recoverAddress(TypedDataEncoder.hash(data.domain, data.types, data.message), sig);
    } catch {
      throw refuse("its signature can't be read");
    }
    if (signer !== this.address) throw refuse("it isn't this wallet's signature");
    return sig;
  }

  dispose(): void {}
}

/** Asks the page to sign a GasFree permit for Tron USDT, and checks it's this wallet's signature. */
export async function signTronPermitRemotely(page: PageSigner, tronAddress: string, permit: TronPermit, use: number): Promise<string> {
  const s = currentScope();
  const sig = await page.sign(s.group, { kind: "tron", planId: s.planId, permit, use });
  let signer: string;
  try {
    signer = tronAddressFromEvm(recoverAddress(tronPermitDigest(permit), sig));
  } catch {
    throw refuse("its signature can't be read");
  }
  if (signer !== tronAddress) throw refuse("it isn't this wallet's signature");
  return sig;
}

/** The page must return exactly the transaction asked for, signed by this wallet. */
export function checkSignedAsAsked(raw: string, tx: SignableEvmTx, address: string): void {
  let got: { type: number | null; chainId: bigint; nonce: number; to: string | null; value: bigint; data: string; gasLimit: bigint; from: string | null; gasPrice?: bigint | null; maxFeePerGas?: bigint | null; maxPriorityFeePerGas?: bigint | null; feeCurrency?: string };
  try {
    got = (typeof raw === "string" && raw.startsWith("0x7b") ? parseCip64(raw) : Transaction.from(raw)) as typeof got;
  } catch {
    throw refuse("it isn't a signed transaction");
  }
  const want: Record<string, unknown> = { ...tx };
  const differs =
    got.type !== tx.type ||
    got.chainId !== BigInt(tx.chainId) ||
    got.nonce !== tx.nonce ||
    !got.to ||
    getAddress(got.to) !== getAddress(tx.to) ||
    got.value !== tx.value ||
    got.data.toLowerCase() !== tx.data.toLowerCase() ||
    got.gasLimit !== tx.gasLimit ||
    (tx.type === 0 && got.gasPrice !== want.gasPrice) ||
    (tx.type !== 0 && (got.maxFeePerGas !== want.maxFeePerGas || got.maxPriorityFeePerGas !== want.maxPriorityFeePerGas)) ||
    (tx.type === CIP64_TYPE && (!got.feeCurrency || getAddress(got.feeCurrency) !== getAddress(tx.feeCurrency)));
  if (differs) throw refuse("it signed a different transaction than the one asked for");
  if (!got.from || getAddress(got.from) !== getAddress(address)) throw refuse("it isn't signed by this wallet");
}
