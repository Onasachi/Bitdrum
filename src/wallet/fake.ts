import crypto from "node:crypto";
import { bolt11AmountSats, classifyDestination } from "../destinations.js";
import { UserError } from "../errors.js";
import { usdToSats } from "../units.js";
import type {
  Balance,
  FundingMethod,
  FundingRequest,
  IncomingPayment,
  DepositClaimQuote,
  ParsedDestination,
  PayoutRoute,
  PendingDeposit,
  PayoutTarget,
  PaymentRef,
  PreparedSend,
  SentPayment,
  WalletPaymentUpdate,
  WalletProvider,
} from "./types.js";

const FAKE_ROUTES: Record<string, Array<{ chain: string; asset: string }>> = {
  evm: [
    { chain: "base", asset: "USDC" },
    { chain: "ethereum", asset: "USDC" },
    { chain: "polygon", asset: "USDT" },
  ],
  solana: [
    { chain: "solana", asset: "USDC" },
    { chain: "solana", asset: "USDT" },
  ],
  tron: [{ chain: "tron", asset: "USDT" }],
};

/** Provider fee + partner fee taken from cross-chain payouts in the fake (0.3% + 0.5%). */
export const FAKE_PAYOUT_FEE_RATE = 0.008;

export interface FakeWalletOptions {
  balanceSats?: number;
  btcUsdRate?: number;
  /** Flat fee charged on every send. */
  feeSats?: number;
}

/**
 * In-memory wallet for tests and offline demos (BITDRUM_WALLET=fake).
 * Payments settle instantly with a random preimage. No real money moves.
 */
export class FakeWallet implements WalletProvider {
  readonly name = "fake";
  sats: number;
  /** Deposits the wallet has seen, for tests: `receivedSince` returns those at or after its time. */
  received: IncomingPayment[] = [];
  stableUsd = 0;
  stableActive = false;
  rate: number;
  feeSats: number;
  readonly sent: Array<{ destination: string; amountSats: number; idempotencyKey: string }> = [];
  /** On-chain deposits waiting to be claimed; tests add to this. */
  deposits: PendingDeposit[] = [];
  depositClaimFee = 500;
  /**
   * Make the next sends fail, for tests: "before" fails without sending,
   * "after" sends and then fails, as a lost connection would.
   */
  failSends: Array<"before" | "after"> = [];
  /** Make findPayment fail, as when the wallet can't be reached. */
  lookupFails = false;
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
    const { type, value, family } = classifyDestination(input);
    if (type === "crosschain_address") return { type, value, family };
    if (type === "bolt11") return { type, value, amountSats: bolt11AmountSats(value) };
    if (type === "lightning_address" || type === "lnurl") return { type, value, minSats: 1, maxSats: 10_000_000 };
    return { type, value };
  }

  async listPayoutRoutes(destination: ParsedDestination): Promise<PayoutRoute[]> {
    const routes = FAKE_ROUTES[destination.family ?? ""] ?? [];
    return routes.map((r) => ({ ...r, provider: "fake", decimals: 6, minUsd: 1, maxUsd: 10_000 }));
  }

  async prepareSend(destination: ParsedDestination, amountSats: number, _memo?: string, payout?: PayoutTarget): Promise<PreparedSend> {
    if (destination.type === "crosschain_address") {
      const route = (await this.listPayoutRoutes(destination)).find(
        (r) => r.chain === payout?.chain.toLowerCase() && r.asset === payout?.asset.toUpperCase(),
      );
      if (!route) throw new UserError(`No route for ${payout?.asset} on ${payout?.chain} to this address.`);
      const usd = (amountSats / 1e8) * this.rate;
      return {
        destination,
        amountSats,
        feeSats: this.feeSats,
        payout: {
          chain: route.chain,
          asset: route.asset,
          provider: "fake",
          estimatedOut: round6(usd * (1 - FAKE_PAYOUT_FEE_RATE)),
          serviceFee: round6(usd * FAKE_PAYOUT_FEE_RATE),
          serviceFeeAsset: route.asset,
          expiresAt: Math.floor(Date.now() / 1000) + 120,
        },
        handle: null,
      };
    }
    return { destination, amountSats: destination.amountSats ?? amountSats, feeSats: this.feeSats, handle: null };
  }

  async send(prepared: PreparedSend, idempotencyKey: string): Promise<SentPayment> {
    const failure = this.failSends.shift();
    if (failure === "before") throw new Error("connection reset before sending");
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
      amountSats: prepared.amountSats,
      feeSats: prepared.feeSats,
      preimage: prepared.payout ? undefined : crypto.randomBytes(32).toString("hex"),
      payout: prepared.payout
        ? { status: "completed", txHash: `0x${crypto.randomBytes(32).toString("hex")}`, delivered: prepared.payout.estimatedOut }
        : undefined,
    };
    this.byKey.set(idempotencyKey, result);
    this.sent.push({ destination: prepared.destination.value, amountSats: prepared.amountSats, idempotencyKey });
    for (const l of this.listeners) l({ ...result });
    if (failure === "after") throw new Error("connection lost after sending");
    return result;
  }

  async findPayment(ref: PaymentRef): Promise<SentPayment | undefined> {
    if (this.lookupFails) throw new Error("wallet unreachable");
    return this.byKey.get(ref.idempotencyKey);
  }

  async receivedSince(since: number): Promise<IncomingPayment[]> {
    return this.received.filter((p) => p.at >= since).sort((a, b) => a.at - b.at);
  }

  async receive(method: FundingMethod, amountSats?: number): Promise<FundingRequest> {
    if (method === "tron_usdt") throw new UserError("The Tron USDT balance isn't enabled on this server.");
    if (method === "evm_usdt") throw new UserError("The EVM USDT balance isn't enabled on this server.");
    if (method === "solana") throw new UserError("Solana isn't enabled on this wallet.");
    const tag = crypto.randomBytes(20).toString("hex");
    const paymentRequest =
      method === "lightning"
        ? `lnbcrt${amountSats ?? ""}fake1${tag}`
        : method === "onchain"
          ? `bcrt1qfake${tag.slice(0, 30)}`
          : `sparkrt1fake${tag}`;
    return { method, paymentRequest, feeSats: 0, lightningAddress: method === "lightning" ? "you@fake.bitdrum" : undefined };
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

  async listDeposits(): Promise<PendingDeposit[]> {
    return [...this.deposits];
  }

  async quoteDepositClaim(txid: string, vout: number): Promise<DepositClaimQuote> {
    const d = this.deposits.find((x) => x.txid === txid && x.vout === vout);
    if (!d) throw new UserError(`No unclaimed deposit ${txid}:${vout}.`);
    return { amountSats: d.amountSats, feeSats: this.depositClaimFee, creditSats: d.amountSats - this.depositClaimFee, confirmations: 3, confirmationsRequired: 3 };
  }

  async claimDeposit(txid: string, vout: number, maxFeeSats: number): Promise<"settled" | "submitted" | "deferred"> {
    const d = this.deposits.find((x) => x.txid === txid && x.vout === vout);
    if (!d) throw new UserError(`No unclaimed deposit ${txid}:${vout}.`);
    if (this.depositClaimFee > maxFeeSats) throw new UserError(`claim fee ${this.depositClaimFee} exceeds ${maxFeeSats}`);
    this.deposits = this.deposits.filter((x) => x !== d);
    this.sats += d.amountSats - this.depositClaimFee;
    return "settled";
  }

  onPaymentUpdate(listener: (u: WalletPaymentUpdate) => void): void {
    this.listeners.push(listener);
  }

  async close(): Promise<void> {}
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
