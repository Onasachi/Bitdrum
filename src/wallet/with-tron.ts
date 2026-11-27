import { classifyDestination } from "../destinations.js";
import { UserError } from "../errors.js";
import { usdToSats } from "../units.js";
import { TRON_USDT_PROVIDER, TronUsdt, isTronAddress, type TronSendStatus } from "./tron.js";
import type {
  Balance,
  FundingMethod,
  FundingRequest,
  IncomingPayment,
  ParsedDestination,
  PaymentRef,
  PayoutRoute,
  PayoutTarget,
  PreparedSend,
  SentPayment,
  WalletPaymentUpdate,
  WalletProvider,
} from "./types.js";

const TRON_PREFIX = "tron:";
/** A quote's GasFree fee is current for this long; GasFree authorizations live 300 s. */
const QUOTE_SECS = 300;
/** GasFree sends no events: pending sends are polled and reported like the base wallet's events. */
const POLL_MS = 10_000;
const POLL_FOR_MS = 40 * 60_000;

type TronHandle = { kind: "tron-usdt"; recipient: string; amount: number; fee: number };

/**
 * The wallet plus a Tron USDT balance: Tron addresses gain a `tron`/`USDT`
 * route with provider TRON_USDT_PROVIDER, paid from that balance. Everything
 * else, including the default sats-funded routes, is the base wallet's.
 */
export class WithTronUsdt implements WalletProvider {
  readonly name: string;
  private readonly listeners: Array<(u: WalletPaymentUpdate) => void> = [];
  private readonly timers = new Set<NodeJS.Timeout>();
  private closed = false;

  constructor(
    private readonly base: WalletProvider,
    readonly tron: TronUsdt,
  ) {
    this.name = `${base.name}+tron-usdt`;
  }

  async publicAddresses(): Promise<{ evm?: string; tron?: string }> {
    return { ...((await this.base.publicAddresses?.()) ?? {}), tron: await this.tron.ownerAddress() };
  }

  async getBalance(opts?: { ownBalances?: boolean }): Promise<Balance> {
    if (opts?.ownBalances === false) return this.base.getBalance(opts);
    const [bal, tronUsdt] = await Promise.all([this.base.getBalance(opts), this.tron.balance().catch(() => null)]);
    return { ...bal, tronUsdt };
  }

  btcUsdRate(): Promise<number> {
    return this.base.btcUsdRate();
  }

  async parseDestination(input: string): Promise<ParsedDestination> {
    const c = classifyDestination(input);
    if (c.family !== "tron") return this.base.parseDestination(input);
    if (!isTronAddress(c.value)) throw new UserError(`${c.value} isn't a valid Tron address (bad checksum).`);
    // The base wallet may not route Tron at all (e.g. off mainnet); this balance always can.
    return this.base.parseDestination(input).catch(() => ({ type: "crosschain_address" as const, value: c.value, family: "tron" as const }));
  }

  async listPayoutRoutes(dest: ParsedDestination): Promise<PayoutRoute[]> {
    const base = await this.base.listPayoutRoutes(dest).catch((err) => {
      if (dest.family === "tron") return [];
      throw err;
    });
    if (dest.family !== "tron") return base;
    return [{ chain: "tron", asset: "USDT", provider: TRON_USDT_PROVIDER, decimals: 6 }, ...base];
  }

  async prepareSend(dest: ParsedDestination, amountSats: number, memo?: string, payout?: PayoutTarget): Promise<PreparedSend> {
    if (payout?.provider !== TRON_USDT_PROVIDER) return this.base.prepareSend(dest, amountSats, memo, payout);
    if (dest.type !== "crosschain_address" || dest.family !== "tron") throw new UserError("The Tron USDT balance only pays Tron addresses.");
    if (payout.chain.trim().toLowerCase() !== "tron" || payout.asset.trim().toUpperCase() !== "USDT") {
      throw new UserError("The Tron USDT balance pays USDT on Tron only (chain tron, asset USDT).");
    }
    const amount = payout.amountOut;
    if (amount === undefined || !(amount > 0)) throw new UserError("Paying from the Tron USDT balance needs a dollar amount (currency usd).");
    const { fee } = await this.tron.quoteFee();
    await this.tron.assertFunds(amount, fee);
    const rate = await this.base.btcUsdRate();
    const handle: TronHandle = { kind: "tron-usdt", recipient: dest.value, amount, fee };
    return {
      destination: dest,
      // Sats equivalent, for spending limits: the payment service counts every payment in sats.
      amountSats,
      feeSats: fee > 0 ? Math.max(1, usdToSats(fee, rate)) : 0,
      payout: {
        chain: "tron",
        asset: "USDT",
        provider: TRON_USDT_PROVIDER,
        estimatedOut: amount,
        serviceFee: fee,
        serviceFeeAsset: "USDT",
        expiresAt: Math.floor(Date.now() / 1000) + QUOTE_SECS,
      },
      handle,
    };
  }

  async send(prepared: PreparedSend, idempotencyKey: string): Promise<SentPayment> {
    const h = prepared.handle as TronHandle | undefined;
    if (h?.kind !== "tron-usdt") return this.base.send(prepared, idempotencyKey);
    const s = await this.tron.send(idempotencyKey, h.recipient, h.amount, h.fee);
    if (s.status === "pending") this.watch(idempotencyKey);
    return toSent(idempotencyKey, s, prepared.amountSats, prepared.feeSats);
  }

  async findPayment(ref: PaymentRef): Promise<SentPayment | undefined> {
    const key = ref.walletPaymentId?.startsWith(TRON_PREFIX) ? ref.walletPaymentId.slice(TRON_PREFIX.length) : ref.idempotencyKey;
    if (!this.tron.has(key)) {
      if (ref.walletPaymentId?.startsWith(TRON_PREFIX)) throw new Error("This Tron USDT payment isn't in this wallet's journal.");
      return this.base.findPayment(ref);
    }
    const s = await this.tron.status(key);
    // Refused before submission: it didn't leave, which is what undefined means here.
    if (s.status === "failed" && !s.txHash && this.tron.notSent(key)) return undefined;
    return toSent(key, s);
  }

  receivedSince(since: number): Promise<IncomingPayment[]> {
    return this.base.receivedSince ? this.base.receivedSince(since) : Promise.resolve([]);
  }

  receive(method: FundingMethod, amountSats?: number, description?: string): Promise<FundingRequest> {
    if (method !== "tron_usdt") return this.base.receive(method, amountSats, description);
    return this.tron.depositAddress().then((addr) => ({ method, paymentRequest: addr, feeSats: 0 }));
  }

  setStableBalance(enabled: boolean) {
    return this.base.setStableBalance(enabled);
  }
  listDeposits() {
    return this.base.listDeposits();
  }
  quoteDepositClaim(txid: string, vout: number) {
    return this.base.quoteDepositClaim(txid, vout);
  }
  claimDeposit(txid: string, vout: number, maxFeeSats: number) {
    return this.base.claimDeposit(txid, vout, maxFeeSats);
  }
  onPaymentUpdate(listener: (u: WalletPaymentUpdate) => void): void {
    this.listeners.push(listener);
    this.base.onPaymentUpdate(listener);
  }

  /** Polls a pending Tron send until it settles, reporting each change as a payment update. */
  private watch(key: string, startedAt = Date.now()): void {
    if (this.closed || Date.now() - startedAt > POLL_FOR_MS) return;
    const timer = setTimeout(async () => {
      this.timers.delete(timer);
      let s: TronSendStatus | undefined;
      try {
        s = await this.tron.status(key);
      } catch {
        // Unknown for now: keep looking; reconciliation also asks on payment_status.
      }
      if (this.closed) return;
      if (s && s.status !== "pending") {
        const u = toSent(key, s);
        for (const l of this.listeners) l({ walletPaymentId: u.walletPaymentId, status: u.status, payout: u.payout });
        return;
      }
      this.watch(key, startedAt);
    }, POLL_MS);
    timer.unref();
    this.timers.add(timer);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.tron.close();
    await this.base.close();
  }
}

/** The whole payment is one Tron transfer: the source leg and the payout settle together. */
function toSent(key: string, s: TronSendStatus, amountSats?: number, feeSats?: number): SentPayment {
  return {
    walletPaymentId: TRON_PREFIX + key,
    status: s.status,
    amountSats,
    feeSats: feeSats ?? 0,
    payout: { status: s.status, txHash: s.txHash, delivered: s.delivered },
  };
}
