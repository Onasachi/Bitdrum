import crypto from "node:crypto";
import { bolt11AmountSats, classifyDestination } from "../destinations.js";
import { UserError } from "../errors.js";
import { usdToSats } from "../units.js";
import type {
  Balance,
  FundingMethod,
  FundingRequest,
  ParsedDestination,
  PreparedSend,
  SentPayment,
  WalletPaymentUpdate,
  WalletProvider,
} from "./types.js";

export interface FakeWalletOptions {
  balanceSats?: number;
  btcUsdRate?: number;
  /** Flat fee charged on every send. */
  feeSats?: number;
}

/**
 * In-memory wallet for tests and offline demos (LIGHTPAY_WALLET=fake).
 * Payments settle instantly with a random preimage. No real money moves.
 */
export class FakeWallet implements WalletProvider {
  readonly name = "fake";
  sats: number;
  stableUsd = 0;
  stableActive = false;
  rate: number;
  feeSats: number;
  readonly sent: Array<{ destination: string; amountSats: number; idempotencyKey: string }> = [];
  private readonly byKey = new Map<string, SentPayment>();
  private listeners: Array<(u: WalletPaymentUpdate) => void> = [];

  constructor(opts: FakeWalletOptions = {}) {
    this.sats = opts.balanceSats ?? 100_000;
    this.rate = opts.btcUsdRate ?? 100_000;
    this.feeSats = opts.feeSats ?? 3;
  }

  async getBalance(): Promise<Balance> {
    return { sats: this.sats, stableUsd: this.stableUsd, stableBalanceActive: this.stableActive, stableBalanceSupported: true };
  }

  async btcUsdRate(): Promise<number> {
    return this.rate;
  }

  async parseDestination(input: string): Promise<ParsedDestination> {
    const { type, value } = classifyDestination(input);
    if (type === "bolt11") return { type, value, amountSats: bolt11AmountSats(value) };
    if (type === "lightning_address" || type === "lnurl") return { type, value, minSats: 1, maxSats: 10_000_000 };
    return { type, value };
  }

  async prepareSend(destination: ParsedDestination, amountSats: number): Promise<PreparedSend> {
    return { destination, amountSats: destination.amountSats ?? amountSats, feeSats: this.feeSats, handle: null };
  }

  async send(prepared: PreparedSend, idempotencyKey: string): Promise<SentPayment> {
    const existing = this.byKey.get(idempotencyKey);
    if (existing) return existing;
    const total = prepared.amountSats + prepared.feeSats;
    const available = this.sats + (this.stableActive ? usdToSats(this.stableUsd, this.rate) : 0);
    if (total > available) throw new UserError(`insufficient balance: need ${total} sats, have ${available}`);
    if (total > this.sats) {
      // Mirror Stable Balance: convert just enough USD back to sats.
      const shortfall = total - this.sats;
      this.stableUsd -= (shortfall / 1e8) * this.rate;
      this.sats += shortfall;
    }
    this.sats -= total;
    const result: SentPayment = {
      walletPaymentId: `fake_${crypto.randomUUID()}`,
      status: "completed",
      feeSats: prepared.feeSats,
      preimage: crypto.randomBytes(32).toString("hex"),
    };
    this.byKey.set(idempotencyKey, result);
    this.sent.push({ destination: prepared.destination.value, amountSats: prepared.amountSats, idempotencyKey });
    for (const l of this.listeners) l({ ...result });
    return result;
  }

  async receive(method: FundingMethod, amountSats?: number): Promise<FundingRequest> {
    const tag = crypto.randomBytes(20).toString("hex");
    const paymentRequest =
      method === "lightning"
        ? `lnbcrt${amountSats ?? ""}fake1${tag}`
        : method === "onchain"
          ? `bcrt1qfake${tag.slice(0, 30)}`
          : `sparkrt1fake${tag}`;
    return { method, paymentRequest, feeSats: 0, lightningAddress: method === "lightning" ? "you@fake.lightpay" : undefined };
  }

  async setStableBalance(enabled: boolean): Promise<void> {
    if (enabled && !this.stableActive) {
      this.stableUsd += (this.sats / 1e8) * this.rate;
      this.sats = 0;
    } else if (!enabled && this.stableActive) {
      this.sats += usdToSats(this.stableUsd, this.rate);
      this.stableUsd = 0;
    }
    this.stableActive = enabled;
  }

  onPaymentUpdate(listener: (u: WalletPaymentUpdate) => void): void {
    this.listeners.push(listener);
  }

  async close(): Promise<void> {}
}
