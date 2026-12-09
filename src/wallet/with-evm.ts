import { classifyDestination } from "../destinations.js";
import { UserError } from "../errors.js";
import { usdToSats } from "../units.js";
import { EVM_USDT_PROVIDER } from "./evm-chains.js";
import { EvmUsdt, checksumAddress, feeChoice, gasText, gasToWei, type EvmChainBalance, type EvmQuote, type EvmSendStatus, type GasUsdPrices } from "./evm.js";
import type {
  Balance,
  BridgeApi,
  FundingMethod,
  FundingRequest,
  IncomingPayment,
  NairaPayoutApi,
  UsdtNairaApi,
  ParsedDestination,
  PaymentRef,
  PayoutRoute,
  PayoutTarget,
  PreparedSend,
  SentPayment,
  SwapApi,
  WalletPaymentUpdate,
  WalletProvider,
} from "./types.js";

const EVM_PREFIX = "evm:";
const QUOTE_SECS = 300;
/** Nothing pushes EVM settlements to us: pending sends are polled and reported like the base wallet's events. */
const POLL_MS = 5_000;
const POLL_FOR_MS = 30 * 60_000;

type EvmHandle = { kind: "evm-usdt"; quote: EvmQuote };

/**
 * The wallet plus a USDT balance on EVM chains: EVM addresses gain a
 * `<chain>`/`USDT` route per enabled chain with provider EVM_USDT_PROVIDER,
 * paid from that chain's balance. Everything else is the base wallet's.
 */
export class WithEvmUsdt implements WalletProvider {
  readonly name: string;
  private readonly listeners: Array<(u: WalletPaymentUpdate) => void> = [];
  private readonly timers = new Set<NodeJS.Timeout>();
  private closed = false;

  constructor(
    private readonly base: WalletProvider,
    readonly evm: EvmUsdt,
    private readonly prices?: GasUsdPrices,
    readonly swaps?: SwapApi,
    readonly nairaPayouts?: NairaPayoutApi,
    readonly usdtNairaPayouts?: UsdtNairaApi,
    readonly bridges?: BridgeApi,
  ) {
    this.name = `${base.name}+evm-usdt`;
  }

  async publicAddresses(): Promise<{ evm?: string; tron?: string }> {
    return { ...((await this.base.publicAddresses?.()) ?? {}), evm: this.evm.address };
  }

  async getBalance(opts?: { ownBalances?: boolean }): Promise<Balance> {
    if (opts?.ownBalances === false) return this.base.getBalance(opts);
    const [bal, chains] = await Promise.all([this.base.getBalance(opts), this.evm.balances().catch((): EvmChainBalance[] | null => null)]);
    return { ...bal, evmUsdt: chains === null ? null : { address: this.evm.address, chains } };
  }

  btcUsdRate(): Promise<number> {
    return this.base.btcUsdRate();
  }

  async parseDestination(input: string): Promise<ParsedDestination> {
    const c = classifyDestination(input);
    if (c.family !== "evm") return this.base.parseDestination(input);
    checksumAddress(c.value);
    // The base wallet may not route EVM addresses at all (e.g. off mainnet); this balance always can.
    return this.base.parseDestination(input).catch(() => ({ type: "crosschain_address" as const, value: c.value, family: "evm" as const }));
  }

  async listPayoutRoutes(dest: ParsedDestination): Promise<PayoutRoute[]> {
    const base = await this.base.listPayoutRoutes(dest).catch((err) => {
      if (dest.family === "evm") return [];
      throw err;
    });
    if (dest.family !== "evm") return base;
    const held = await this.evm.heldVariants();
    const own = [...this.evm.chains.filter((c) => !c.variantOf), ...held].map((c): PayoutRoute => ({ chain: c.id, asset: "USDT", provider: EVM_USDT_PROVIDER, decimals: c.decimals }));
    return [...own, ...base];
  }

  async prepareSend(dest: ParsedDestination, amountSats: number, memo?: string, payout?: PayoutTarget): Promise<PreparedSend> {
    if (payout?.provider !== EVM_USDT_PROVIDER) return this.base.prepareSend(dest, amountSats, memo, payout);
    if (dest.type !== "crosschain_address" || dest.family !== "evm") throw new UserError("The EVM USDT balance only pays EVM (0x…) addresses.");
    if (payout.asset.trim().toUpperCase() !== "USDT") throw new UserError("The EVM USDT balance pays USDT only (asset USDT).");
    const amount = payout.amountOut;
    if (amount === undefined || !(amount > 0)) throw new UserError("Paying from the EVM USDT balance needs a dollar amount (currency usd).");
    const chain = this.evm.chain(payout.chain);
    // Sending: build it to cost at most what the human approved, in the asset they approved it in.
    const feeIn = payout.feeAsset === undefined ? payout.feeIn : feeChoice(chain, payout.feeAsset);
    const q = await this.evm.quote(chain.id, dest.value, amount, payout.maxFee === undefined ? undefined : gasToWei(payout.maxFee), feeIn, payout.gasArriving ?? 0n);
    const fee = Number(gasText(q.maxFee));
    const rate = await this.base.btcUsdRate();
    // Only labels the fee in dollars and counts it toward limits; without a price the fee counts as 0.
    const priceId = q.feeCurrency ? "usd" : chain.gasPriceId;
    const gasUsd = this.prices ? (await this.prices([priceId]).catch(() => ({}) as Record<string, number>))[priceId] : undefined;
    return {
      destination: dest,
      // Sats equivalents, for spending limits: the payment service counts every payment in sats.
      amountSats,
      feeSats: gasUsd === undefined ? 0 : Math.max(1, usdToSats(fee * gasUsd, rate)),
      payout: {
        chain: chain.id,
        asset: "USDT",
        provider: EVM_USDT_PROVIDER,
        estimatedOut: amount,
        serviceFee: fee,
        serviceFeeAsset: q.feeAsset,
        expiresAt: Math.floor(Date.now() / 1000) + QUOTE_SECS,
      },
      handle: { kind: "evm-usdt", quote: q } satisfies EvmHandle,
    };
  }

  async send(prepared: PreparedSend, idempotencyKey: string): Promise<SentPayment> {
    const h = prepared.handle as EvmHandle | undefined;
    if (h?.kind !== "evm-usdt") return this.base.send(prepared, idempotencyKey);
    const s = await this.evm.send(idempotencyKey, h.quote);
    if (s.status === "pending") this.watch(idempotencyKey);
    return toSent(idempotencyKey, s, prepared.amountSats, prepared.feeSats);
  }

  async findPayment(ref: PaymentRef): Promise<SentPayment | undefined> {
    const key = ref.walletPaymentId?.startsWith(EVM_PREFIX) ? ref.walletPaymentId.slice(EVM_PREFIX.length) : ref.idempotencyKey;
    if (!this.evm.has(key)) {
      if (ref.walletPaymentId?.startsWith(EVM_PREFIX)) throw new Error("This EVM USDT payment isn't in this wallet's journal.");
      return this.base.findPayment(ref);
    }
    const s = await this.evm.status(key);
    // Refused on broadcast: it didn't leave, which is what undefined means here.
    if (s.status === "failed" && this.evm.notSent(key)) return undefined;
    return toSent(key, s);
  }

  receivedSince(since: number): Promise<IncomingPayment[]> {
    return this.base.receivedSince ? this.base.receivedSince(since) : Promise.resolve([]);
  }

  receive(method: FundingMethod, amountSats?: number, description?: string): Promise<FundingRequest> {
    if (method !== "evm_usdt") return this.base.receive(method, amountSats, description);
    return Promise.resolve({ method, paymentRequest: this.evm.address, feeSats: 0, chains: this.evm.chains.filter((c) => !c.variantOf).map((c) => c.id) });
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

  /** Polls a pending send until it settles, reporting the change as a payment update. */
  private watch(key: string, startedAt = Date.now()): void {
    if (this.closed || Date.now() - startedAt > POLL_FOR_MS) return;
    const timer = setTimeout(async () => {
      this.timers.delete(timer);
      let s: EvmSendStatus | undefined;
      try {
        s = await this.evm.status(key);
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
    this.evm.close();
    await this.base.close();
  }
}

/** The whole payment is one transfer: the source leg and the payout settle together. */
function toSent(key: string, s: EvmSendStatus, amountSats?: number, feeSats?: number): SentPayment {
  return {
    walletPaymentId: EVM_PREFIX + key,
    status: s.status,
    amountSats,
    feeSats: feeSats ?? 0,
    payout: { status: s.status, txHash: s.txHash, delivered: s.delivered, ...(s.feePaid !== undefined ? { feePaid: s.feePaid.toString() } : {}) },
  };
}
