/**
 * Signs what a wallet's own keys sign, byte for byte the way WDK does, so a
 * payment signed in the browser is indistinguishable from one signed by the
 * server today. Pure functions: no network, no storage, safe to bundle.
 */
import { signAsync } from "@noble/secp256k1";
import { Signature, Transaction, TypedDataEncoder, getBytes, toBeHex } from "ethers";
import { CIP64_TYPE, signCip64, type Cip64Tx } from "../wallet/celo-tx.js";
import { tronAddressToHex } from "./keys.js";

interface EvmTxBase {
  chainId: number;
  nonce: number;
  to: string;
  value: bigint;
  data: string;
  gasLimit: bigint;
}

/** The transactions Bitdrum's EVM adapter signs (`EvmTx` in src/wallet/evm.ts). */
export type SignableEvmTx =
  | (EvmTxBase & { type: 0; gasPrice: bigint })
  | (EvmTxBase & { type: 2; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint })
  | (Cip64Tx & { type: typeof CIP64_TYPE });

export interface TypedData {
  domain: Record<string, unknown>;
  types: Record<string, Array<{ name: string; type: string }>>;
  message: Record<string, unknown>;
}

async function sign(digest: string, privateKey: Uint8Array): Promise<{ r: bigint; s: bigint; recovery: number }> {
  const sig = await signAsync(getBytes(digest), privateKey, { lowS: true });
  if (sig.recovery === undefined) throw new Error("The signature has no recovery id.");
  return { r: sig.r, s: sig.s, recovery: sig.recovery };
}

const ethSignature = (s: { r: bigint; s: bigint; recovery: number }) => Signature.from({ r: toBeHex(s.r, 32), s: toBeHex(s.s, 32), v: 27 + s.recovery });

/** The signed, serialized transaction, ready to broadcast. */
export async function signEvmTransaction(tx: SignableEvmTx, privateKey: Uint8Array): Promise<string> {
  if (tx.type === CIP64_TYPE) return signCip64(tx, privateKey);
  const base = { chainId: tx.chainId, nonce: tx.nonce, to: tx.to, value: tx.value, data: tx.data, gasLimit: tx.gasLimit };
  const t = Transaction.from(
    tx.type === 2
      ? { ...base, type: 2, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas }
      : { ...base, type: 0, gasPrice: tx.gasPrice },
  );
  t.signature = ethSignature(await sign(t.unsignedHash, privateKey));
  return t.serialized;
}

/** An EIP-712 signature, as ethers' `Wallet.signTypedData` gives it. */
export async function signEvmTypedData(data: TypedData, privateKey: Uint8Array): Promise<string> {
  return ethSignature(await sign(TypedDataEncoder.hash(data.domain, data.types, data.message), privateKey)).serialized;
}

/** GasFree's permit: what a Tron USDT payment signs instead of a transaction. */
export const TRON_PERMIT_TYPES = {
  PermitTransfer: [
    { name: "token", type: "address" },
    { name: "serviceProvider", type: "address" },
    { name: "user", type: "address" },
    { name: "receiver", type: "address" },
    { name: "value", type: "uint256" },
    { name: "maxFee", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "version", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};

/** Exactly what WDK's GasFree account signs (domain "GasFreeController" V1.0.0), Tron addresses in base58. */
export interface TronPermit {
  domain: { name: string; version: string; chainId: string; verifyingContract: string };
  message: {
    token: string;
    serviceProvider: string;
    user: string;
    receiver: string;
    value: string;
    maxFee: string;
    deadline: number;
    version: number;
    nonce: number;
  };
}

/** TIP-712 is EIP-712 over the 20 address bytes of each Tron address. */
export function tronPermitDigest(p: TronPermit): string {
  const hex = tronAddressToHex;
  const domain = { name: p.domain.name, version: p.domain.version, chainId: BigInt(p.domain.chainId), verifyingContract: hex(p.domain.verifyingContract) };
  const m = p.message;
  const message = { ...m, token: hex(m.token), serviceProvider: hex(m.serviceProvider), user: hex(m.user), receiver: hex(m.receiver) };
  return TypedDataEncoder.hash(domain, TRON_PERMIT_TYPES, message);
}

/** The permit's signature as GasFree takes it: 0x, r, s, then v as 27 or 28. */
export async function signTronPermit(p: TronPermit, privateKey: Uint8Array): Promise<string> {
  const s = await sign(tronPermitDigest(p), privateKey);
  return "0x" + s.r.toString(16).padStart(64, "0") + s.s.toString(16).padStart(64, "0") + (27 + s.recovery).toString(16).padStart(2, "0");
}
