/**
 * Holds a Textile swap transaction to what the human approved. Pure: no
 * network or storage, so the passkey page runs the same check before it signs
 * a swap that the server runs before it asks for a signature.
 */
import { AbiCoder, Interface, getAddress } from "ethers";
import { UserError } from "../errors.js";
import type { RfqFirm } from "./textile.js";

/** The most Textile's fee contract can charge, by its own `MAX_FEE_BPS`. */
export const MAX_PROTOCOL_FEE_BPS = 5n;
export const MAX_ORDERS = 8;

export const REACTOR = new Interface(["function executeBatch((bytes order, bytes sig)[] orders)", "function feeController() view returns (address)"]);
export const ORDER =
  "tuple(tuple(address reactor,address swapper,uint256 nonce,uint256 deadline,address additionalValidationContract,bytes additionalValidationData) info," +
  "tuple(address token,uint256 amount,uint256 maxAmount) input,tuple(address token,uint256 amount,address recipient)[] outputs)";

export interface DecodedOrder {
  info: { reactor: string; swapper: string; nonce: bigint; deadline: bigint; additionalValidationContract: string; additionalValidationData: string };
  input: { token: string; amount: bigint; maxAmount: bigint };
  outputs: Array<{ token: string; amount: bigint; recipient: string }>;
}

export const same = (a: string, b: string): boolean => {
  try {
    return getAddress(a) === getAddress(b);
  } catch {
    return false;
  }
};

export interface SwapCheck {
  chainId: number;
  reactor: string;
  /** The validation contract Textile's orders must name. */
  validator: string;
  sell: string;
  buy: string;
  taker: string;
  /** The most the human approved leaving the wallet, fee included. */
  maxSell: bigint;
  /** The least the human approved receiving. */
  minBuy: bigint;
  /** The protocol fee, read from the pinned fee controller. */
  feeBps: bigint;
  /** Unix seconds. */
  now: number;
}

/**
 * Refuses a Textile quote unless its transaction does what the human
 * approved: it calls the pinned reactor, every order is reserved for this
 * wallet and pays it the bought token, and everything this wallet pays is the
 * sold token, within the approved amount with the on-chain fee counted.
 * Vault-routed quotes call another contract, so they're refused too.
 * Returns the makers, which the caller checks are plain wallets.
 */
export function checkSwapTx(c: SwapCheck, firm: Pick<RfqFirm, "reactor" | "buyAmount" | "takerPays" | "swap">): { makers: string[] } {
  const refuse = (why: string) => new UserError(`Textile's quote failed Bitdrum's check (${why}). Nothing was swapped.`);
  if (!same(firm.reactor, c.reactor) || !same(firm.swap.to, c.reactor)) throw refuse("it doesn't use the expected contract");
  if (firm.swap.chainId !== c.chainId) throw refuse("wrong chain");
  if (!/^(0|0x0*)$/.test(firm.swap.value)) throw refuse("it would send coins with the call");
  if (firm.takerPays > c.maxSell) throw refuse("it would spend more than you approved");
  if (firm.buyAmount < c.minBuy) throw refuse("it pays less than the minimum you approved");
  if (c.feeBps > MAX_PROTOCOL_FEE_BPS) throw refuse("its fee is higher than expected");

  let orders: Array<{ order: string; sig: string }>;
  try {
    const call = REACTOR.parseTransaction({ data: firm.swap.data });
    if (!call || call.name !== "executeBatch") throw new Error("not executeBatch");
    orders = (call.args[0] as Array<{ order: string; sig: string }>).map((o) => ({ order: o.order, sig: o.sig }));
    // Canonical encoding only, so no bytes hide after what was decoded.
    if (REACTOR.encodeFunctionData("executeBatch", [orders.map((o) => [o.order, o.sig])]).toLowerCase() !== firm.swap.data.toLowerCase()) throw new Error("not canonical");
  } catch {
    throw refuse("its transaction isn't a plain swap");
  }
  if (orders.length === 0 || orders.length > MAX_ORDERS) throw refuse("unexpected number of orders");

  const coder = AbiCoder.defaultAbiCoder();
  const seen = new Set<string>();
  const makers = new Set<string>();
  let received = 0n;
  let paid = 0n;
  let fee = 0n;
  for (const { order } of orders) {
    let o: DecodedOrder;
    try {
      [o] = coder.decode([ORDER], order) as unknown as [DecodedOrder];
      if (coder.encode([ORDER], [o]).toLowerCase() !== order.toLowerCase()) throw new Error("not canonical");
    } catch {
      throw refuse("an order can't be read");
    }
    if (!same(o.info.reactor, c.reactor)) throw refuse("an order is for another contract");
    if (same(o.info.swapper, c.taker)) throw refuse("an order would spend from this wallet");
    if (o.info.deadline <= BigInt(c.now)) throw refuse("an order has expired");
    const once = `${getAddress(o.info.swapper)}:${o.info.nonce}`;
    if (seen.has(once)) throw refuse("an order appears twice");
    seen.add(once);
    makers.add(getAddress(o.info.swapper));

    if (!same(o.info.additionalValidationContract, c.validator)) throw refuse("an order uses an unknown validator");
    let fillers: string[];
    try {
      const [list] = coder.decode(["address[]", "uint256"], o.info.additionalValidationData) as unknown as [string[]];
      fillers = [...list];
    } catch {
      throw refuse("an order's reservation can't be read");
    }
    if (!fillers.some((f) => same(f, c.taker))) throw refuse("an order isn't reserved for this wallet");

    // The maker's input is what this wallet receives.
    if (!same(o.input.token, c.buy)) throw refuse("it pays the wrong token");
    if (o.input.amount !== o.input.maxAmount) throw refuse("an order's amount can change");
    received += o.input.amount;
    // The maker's output is what this wallet pays, and the reactor charges its fee on top of it.
    if (o.outputs.length !== 1) throw refuse("an order has unexpected payments");
    const out = o.outputs[0]!;
    if (!same(out.token, c.sell)) throw refuse("it would spend the wrong token");
    paid += out.amount;
    fee += (out.amount * c.feeBps) / 10_000n;
  }
  if (received !== firm.buyAmount) throw refuse("its orders don't add up to the quote");
  if (received < c.minBuy) throw refuse("it pays less than the minimum you approved");
  if (paid + fee > c.maxSell || paid + fee > firm.takerPays) throw refuse("it would spend more than you approved");
  return { makers: [...makers] };
}
