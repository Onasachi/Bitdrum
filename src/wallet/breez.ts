import fs from "node:fs";
import path from "node:path";
import { connect, defaultConfig } from "@breeztech/breez-sdk-spark";
import type {
  BreezSdk,
  CrossChainAddressDetails,
  CrossChainRoutePair,
  InputType,
  LnurlPayRequestDetails,
  Payment,
  PrepareLnurlPayResponse,
  PrepareSendPaymentResponse,
  SdkEvent,
  Seed,
} from "breez-types";
import type { Network } from "../config.js";
import { classifyDestination, lnurlToUrl } from "../destinations.js";
import { UserError } from "../errors.js";
import { assertPaymentServer } from "../net.js";
import type {
  Balance,
  DepositClaimQuote,
  FundingMethod,
  IncomingPayment,
  PendingDeposit,
  FundingRequest,
  ParsedDestination,
  PayoutRoute,
  PayoutTarget,
  PayoutUpdate,
  PaymentRef,
  PreparedSend,
  SentPayment,
  WalletPaymentStatus,
  WalletPaymentUpdate,
  WalletProvider,
} from "./types.js";

/** Breez's USD Stable Balance token (USDB on Spark). Mainnet only. */
const USDB = {
  label: "USDB",
  tokenIdentifier: "btkn1xgrvjwey5ngcagvap2dzzvsy4uk8ua9x69k82dwvt5e7ef9drm9qztux87",
};
const RATE_CACHE_MS = 60_000;
/** Max price movement accepted on a cross-chain swap. */
const PAYOUT_SLIPPAGE_BPS = 100;

type Handle =
  | { kind: "lnurl"; prepared: PrepareLnurlPayResponse }
  | { kind: "send"; prepared: PrepareSendPaymentResponse; isBolt11: boolean };

export interface BreezWalletOptions {
  network: Network;
  /** From passkey login or the encrypted mnemonic. */
  seed: Seed;
  dataDir: string;
  apiKey?: string;
  log?: (msg: string) => void;
}

export class BreezWallet implements WalletProvider {
  readonly name = "breez-spark";
  private listeners: Array<(u: WalletPaymentUpdate) => void> = [];
  private rateCache?: { value: number; at: number };

  private constructor(
    private readonly sdk: BreezSdk,
    private readonly network: Network,
    /** Storage was empty at connect (a new or reconnected wallet): it reads 0 until its first sync, which took 10 to 30 seconds when measured. */
    private awaitingFirstSync = false,
  ) {}

  static async connect(opts: BreezWalletOptions): Promise<BreezWallet> {
    if (opts.network === "mainnet" && !opts.apiKey) {
      throw new Error("BREEZ_API_KEY is required on mainnet. Request one at https://breez.technology/request-api-key/");
    }
    const config = defaultConfig(opts.network);
    if (opts.apiKey) config.apiKey = opts.apiKey;
    if (opts.network === "mainnet") {
      // Sats stay the default; the user opts into Bitcoin USD (USDB) with set_bitcoin_usd.
      config.stableBalanceConfig = { tokens: [USDB] };
      // Stablecoin payouts to other chains. Partner fees are set in the Breez partner portal, not here.
      config.crossChainConfig = { defaultSlippageBps: PAYOUT_SLIPPAGE_BPS };
    }
    const storageDir = path.join(opts.dataDir, "breez");
    const emptyStorage = !fs.existsSync(storageDir);
    const sdk = (await connect({ config, seed: opts.seed, storageDir })) as BreezSdk;
    const wallet = new BreezWallet(sdk, opts.network, emptyStorage);
    await sdk.addEventListener({ onEvent: (e: SdkEvent) => wallet.handleEvent(e) });
    opts.log?.(`Breez SDK connected (${opts.network})`);
    return wallet;
  }

  private handleEvent(e: SdkEvent): void {
    if (e.type === "synced") this.awaitingFirstSync = false;
    if (e.type !== "paymentSucceeded" && e.type !== "paymentPending" && e.type !== "paymentFailed" && e.type !== "paymentMetadataUpdated") return;
    const update: WalletPaymentUpdate = {
      walletPaymentId: e.payment.id,
      status: e.payment.status as WalletPaymentStatus,
      amountSats: sourceAmount(e.payment),
      preimage: preimageOf(e.payment),
      feeSats: Number(e.payment.fees),
      payout: payoutOf(e.payment),
    };
    for (const l of this.listeners) l(update);
  }

  onPaymentUpdate(listener: (u: WalletPaymentUpdate) => void): void {
    this.listeners.push(listener);
  }

  async getBalance(): Promise<Balance> {
    const info = await this.sdk.getInfo({ ensureSynced: false });
    const supported = this.network === "mainnet";
    let stableUsd = 0;
    let active = false;
    if (supported) {
      const token = info.tokenBalances.get(USDB.tokenIdentifier);
      if (token) stableUsd = Number(token.balance) / 10 ** token.tokenMetadata.decimals;
      const settings = await this.sdk.getUserSettings();
      active = settings.stableBalanceActiveLabel !== undefined;
    }
    return { sats: info.balanceSats, stableUsd, stableBalanceActive: active, stableBalanceSupported: supported, ...(this.awaitingFirstSync ? { syncing: true } : {}) };
  }

  async btcUsdRate(): Promise<number> {
    if (this.rateCache && Date.now() - this.rateCache.at < RATE_CACHE_MS) return this.rateCache.value;
    const { rates } = await this.sdk.listFiatRates();
    const usd = rates.find((r) => r.coin === "USD");
    if (!usd) throw new Error("The Breez fiat rate service returned no USD rate.");
    if (!Number.isFinite(usd.value) || usd.value <= 0) {
      throw new Error("The Breez fiat rate service returned an invalid USD rate.");
    }
    this.rateCache = { value: usd.value, at: Date.now() };
    return usd.value;
  }

  async parseDestination(input: string): Promise<ParsedDestination> {
    const { type, value, family } = classifyDestination(input);
    if (type === "crosschain_address" && this.network !== "mainnet") {
      throw new UserError("Stablecoin payouts to other chains are only available on mainnet.");
    }
    // Resolving these fetches a URL the agent chose: only over https, only to public hosts.
    if (type === "lightning_address") await assertPaymentServer(new URL(`https://${value.split("@")[1]}`));
    if (type === "lnurl") await assertPaymentServer(lnurlToUrl(value));
    const parsed = await this.resolve(value);
    switch (parsed.type) {
      case "crossChainAddress":
        return { type: "crosschain_address", value, family };
      case "bitcoinAddress":
        throw new UserError("On-chain Bitcoin addresses aren't supported as payment destinations in v1.");
      case "lightningAddress":
        return { type, value, ...lnurlRange(parsed.payRequest) };
      case "lnurlPay":
        return { type, value, ...lnurlRange(parsed) };
      case "bolt11Invoice":
        return {
          type,
          value,
          amountSats: parsed.amountMsat === undefined ? undefined : Math.ceil(parsed.amountMsat / 1000),
          expiresAt: parsed.timestamp + parsed.expiry,
          description: parsed.description,
        };
      case "sparkAddress":
        return { type, value };
      case "sparkInvoice":
        if (parsed.tokenIdentifier) throw new UserError("Spark token invoices are not supported. Ask for a Bitcoin invoice or Spark address.");
        return { type, value, amountSats: parsed.amount === undefined ? undefined : Number(parsed.amount), expiresAt: parsed.expiryTime };
      default:
        throw new UserError(`"${value}" resolved to an unsupported payment type (${parsed.type}).`);
    }
  }

  private async resolve(value: string): Promise<InputType> {
    try {
      return await this.sdk.parse(value);
    } catch (err) {
      throw new UserError(`Could not resolve "${value}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async routesFor(dest: ParsedDestination): Promise<CrossChainRoutePair[]> {
    if (this.network !== "mainnet") throw new UserError("Stablecoin payouts to other chains are only available on mainnet.");
    const parsed = await this.resolve(dest.value);
    if (parsed.type !== "crossChainAddress") throw new UserError(`"${dest.value}" isn't a cross-chain address.`);
    const { type: _type, ...addressDetails } = parsed;
    const routes = await this.sdk.getCrossChainRoutes({ type: "send", addressDetails: addressDetails as CrossChainAddressDetails });
    // We fund payouts from the sats balance; Stable Balance converts back to sats when needed.
    return routes.filter((r) => r.acceptedAssets.some((a) => a.asset.type === "bitcoin"));
  }

  async listPayoutRoutes(dest: ParsedDestination): Promise<PayoutRoute[]> {
    return (await this.routesFor(dest)).map((r) => {
      const limits = r.acceptedAssets.find((a) => a.asset.type === "bitcoin")?.limits;
      return {
        chain: r.chain,
        asset: r.asset,
        provider: r.provider,
        decimals: r.decimals,
        minSats: limits?.minAmount === undefined ? undefined : Number(limits.minAmount),
        maxSats: limits?.maxAmount === undefined ? undefined : Number(limits.maxAmount),
        minUsd: limits?.minUsdCents === undefined ? undefined : limits.minUsdCents / 100,
        maxUsd: limits?.maxUsdCents === undefined ? undefined : limits.maxUsdCents / 100,
      };
    });
  }

  async prepareSend(dest: ParsedDestination, amountSats: number, memo?: string, payout?: PayoutTarget): Promise<PreparedSend> {
    if (dest.type === "crosschain_address") return this.preparePayout(dest, amountSats, payout);
    if (dest.type === "lightning_address" || dest.type === "lnurl") {
      const parsed = await this.resolve(dest.value);
      const payRequest = toPayRequest(parsed);
      // The callback comes from the recipient's server; it gets the same checks.
      await assertPaymentServer(new URL(payRequest.callback));
      const comment = memo && payRequest.commentAllowed > 0 ? memo.slice(0, payRequest.commentAllowed) : undefined;
      const prepared = await this.sdk.prepareLnurlPay({ amount: BigInt(amountSats), payRequest, comment });
      const handle: Handle = { kind: "lnurl", prepared };
      return { destination: dest, amountSats: prepared.amountSats, feeSats: prepared.feeSats, paymentHash: prepared.invoiceDetails.paymentHash, handle };
    }

    const isBolt11 = dest.type === "bolt11";
    const prepared = await this.sdk.prepareSendPayment({
      paymentRequest: { type: "input", input: dest.value },
      // Invoices that carry an amount must be paid exactly; don't override it.
      amount: isBolt11 && dest.amountSats !== undefined ? undefined : BigInt(amountSats),
    });
    const handle: Handle = { kind: "send", prepared, isBolt11 };
    assertBitcoinSend(prepared);
    const m = prepared.paymentMethod;
    return { destination: dest, amountSats: Number(prepared.amount), feeSats: sendFee(prepared), paymentHash: m.type === "bolt11Invoice" ? m.invoiceDetails.paymentHash : undefined, handle };
  }

  private async preparePayout(dest: ParsedDestination, amountSats: number, target?: PayoutTarget): Promise<PreparedSend> {
    if (!target) throw new UserError("Paying a stablecoin address needs `chain` and `asset` (e.g. chain base, asset USDC). See list_payout_routes.");
    const routes = await this.routesFor(dest);
    const route = routes.find((r) => sameRoute(r, target));
    if (!route) {
      const available = routes.map((r) => `${r.asset} on ${r.chain}`).join(", ");
      throw new UserError(`No route for ${target.asset} on ${target.chain} to this address. Available: ${available || "none"}.`);
    }
    const prepared = await this.sdk.prepareSendPayment({
      paymentRequest: { type: "crossChain", address: dest.value, route, maxSlippageBps: PAYOUT_SLIPPAGE_BPS },
      amount: BigInt(amountSats),
    });
    const m = prepared.paymentMethod;
    if (m.type !== "crossChainAddress") throw new Error(`Expected a cross-chain quote, got ${m.type}.`);
    // amountIn is what leaves the wallet in sats; anything above the requested amount is fees.
    const totalSats = Math.max(Number(m.amountIn), amountSats) + m.sourceTransferFeeSats;
    const handle: Handle = { kind: "send", prepared, isBolt11: false };
    return {
      destination: dest,
      amountSats,
      feeSats: totalSats - amountSats,
      payout: {
        chain: route.chain,
        asset: route.asset,
        provider: route.provider,
        estimatedOut: Number(m.estimatedOut) / 10 ** route.decimals,
        serviceFee: Number(m.serviceFeeAmount) / 10 ** (m.serviceFeeAssetDecimals ?? route.decimals),
        serviceFeeAsset: m.serviceFeeAsset ?? route.asset,
        expiresAt: Math.floor(Date.parse(m.expiresAt) / 1000),
      },
      handle,
    };
  }

  async send(prepared: PreparedSend, idempotencyKey: string): Promise<SentPayment> {
    const handle = prepared.handle as Handle;
    if (handle.kind === "send" && handle.prepared.paymentMethod.type !== "crossChainAddress") assertBitcoinSend(handle.prepared);
    const payment =
      handle.kind === "lnurl"
        ? (await this.sdk.lnurlPay({ prepareResponse: handle.prepared, idempotencyKey })).payment
        : (
            await this.sdk.sendPayment({
              prepareResponse: handle.prepared,
              idempotencyKey,
              options: handle.isBolt11 ? { type: "bolt11Invoice", preferSpark: false, completionTimeoutSecs: 30 } : undefined,
            })
          ).payment;
    return toSent(payment);
  }

  async findPayment(ref: PaymentRef): Promise<SentPayment | undefined> {
    // The SDK uses the idempotency key as the Spark transfer id, which is usually the payment id.
    let lookupError: unknown;
    try {
      return toSent((await this.sdk.getPayment({ paymentId: ref.walletPaymentId ?? ref.idempotencyKey })).payment);
    } catch (err) {
      lookupError = err;
      // Not under that id; look for the Lightning payment hash instead.
    }
    if (ref.paymentHash) {
      for (let offset = 0; ; offset += 500) {
        const { payments } = await this.sdk.listPayments({ typeFilter: ["send"], assetFilter: { type: "bitcoin" }, fromTimestamp: ref.since, limit: 500, offset });
        const match = payments.find((p) => {
          const d = p.details;
          const hash = d?.type === "lightning" ? d.htlcDetails.paymentHash : d?.type === "spark" ? d.htlcDetails?.paymentHash : undefined;
          if (hash !== ref.paymentHash) return false;
          if (p.id === (ref.walletPaymentId ?? ref.idempotencyKey)) return true;
          // The same invoice can have several failed/pending attempts. Their
          // status says nothing about this send, so it must remain reserved.
          // A completed hash match proves payment only while its SDK id is
          // unknown; never replace an already recorded id with another attempt.
          return !ref.walletPaymentId && p.status === "completed";
        });
        if (match) return toSent(match);
        if (payments.length < 500) break;
      }
    }
    // This SDK exposes no typed not-found error. A failed lookup cannot prove
    // absence, even if a second, possibly stale, listing found no payment.
    throw new Error("The wallet could not confirm this payment's outcome.", { cause: lookupError });
  }

  async receive(method: FundingMethod, amountSats?: number, description = "Bitdrum wallet top-up"): Promise<FundingRequest> {
    if (method === "tron_usdt") throw new UserError("The Tron USDT balance isn't enabled on this server.");
    if (method === "evm_usdt") throw new UserError("The EVM USDT balance isn't enabled on this server.");
    if (method === "solana") throw new UserError("Solana isn't enabled on this wallet.");
    if (method === "lightning" && this.network !== "mainnet") {
      throw new UserError("Lightning isn't available on regtest. Fund with method \"onchain\" (faucet) or \"spark\".");
    }
    const res = await this.sdk.receivePayment({
      paymentMethod:
        method === "lightning"
          ? { type: "bolt11Invoice", description, amountSats }
          : method === "onchain"
            ? { type: "bitcoinAddress" }
            : { type: "sparkAddress" },
    });
    const lnAddress = method === "lightning" ? (await this.sdk.getLightningAddress())?.lightningAddress : undefined;
    return { method, paymentRequest: res.paymentRequest, feeSats: Number(res.fee), lightningAddress: lnAddress };
  }

  async receivedSince(since: number): Promise<IncomingPayment[]> {
    const { payments } = await this.sdk.listPayments({ typeFilter: ["receive"], statusFilter: ["completed"], fromTimestamp: since, sortAscending: true, limit: 100 });
    const rate = payments.length > 0 ? await this.btcUsdRate().catch(() => null) : null;
    return payments.flatMap((p): IncomingPayment[] => {
      // A leg of a conversion between this wallet's own balances (holding Bitcoin USD, or a payout's refund) isn't money coming in.
      if (p.details && "conversionInfo" in p.details && p.details.conversionInfo) return [];
      const at = Number(p.timestamp);
      if (p.method === "token") {
        if (p.details?.type !== "token" || p.details.metadata.identifier !== USDB.tokenIdentifier) return [];
        const usd = Number(p.amount) / 10 ** p.details.metadata.decimals;
        return [{ key: `spark:${p.id}`, via: "spark", asset: "USDB", amount: usd, usd, at }];
      }
      const via = p.method === "lightning" ? "lightning" : p.method === "spark" ? "spark" : p.method === "deposit" ? "bitcoin" : undefined;
      if (!via) return [];
      const sats = Number(p.amount);
      return [{ key: `spark:${p.id}`, via, asset: "sats", amount: sats, usd: rate === null ? null : (sats * rate) / 1e8, at }];
    });
  }

  async setStableBalance(enabled: boolean): Promise<void> {
    if (this.network !== "mainnet") {
      throw new UserError("Bitcoin USD is only available on mainnet.");
    }
    await this.sdk.updateUserSettings({
      stableBalanceActiveLabel: enabled ? { type: "set", label: USDB.label } : { type: "unset" },
    });
  }

  async listDeposits(): Promise<PendingDeposit[]> {
    const { deposits } = await this.sdk.listUnclaimedDeposits({});
    return deposits.map((d) => ({
      txid: d.txid,
      vout: d.vout,
      amountSats: d.amountSats,
      mature: d.isMature,
      problem: describeClaimError(d.claimError),
    }));
  }

  async quoteDepositClaim(txid: string, vout: number): Promise<DepositClaimQuote> {
    const q = await this.sdk.fetchClaimDepositQuote({ txid, vout });
    return {
      amountSats: q.amountSats,
      feeSats: q.mature.feeSats,
      creditSats: q.mature.creditAmountSats,
      confirmations: q.confirmations,
      confirmationsRequired: q.mature.confirmationsRequired,
    };
  }

  async claimDeposit(txid: string, vout: number, maxFeeSats: number): Promise<"settled" | "submitted" | "deferred"> {
    const { outcome } = await this.sdk.claimDeposit({ txid, vout, maxFee: { onchain: { type: "fixed", amount: maxFeeSats } } });
    return outcome.type;
  }

  async close(): Promise<void> {
    await this.sdk.disconnect();
  }
}

function assertBitcoinSend(prepared: PrepareSendPaymentResponse): void {
  const method = prepared.paymentMethod;
  if (prepared.tokenIdentifier || ("tokenIdentifier" in method && method.tokenIdentifier) ||
      (method.type === "sparkInvoice" && method.sparkInvoiceDetails.tokenIdentifier)) {
    throw new UserError("Spark token payments are not supported by the sats payment flow. Nothing was sent.");
  }
}

function toSent(payment: Payment): SentPayment {
  return {
    walletPaymentId: payment.id,
    status: payment.status as WalletPaymentStatus,
    amountSats: sourceAmount(payment),
    feeSats: Number(payment.fees),
    preimage: preimageOf(payment),
    payout: payoutOf(payment),
  };
}

function sourceAmount(payment: Payment): number | undefined {
  const amount = Number(payment.amount);
  return Number.isSafeInteger(amount) && amount >= 0 ? amount : undefined;
}

function lnurlRange(req: LnurlPayRequestDetails): Pick<ParsedDestination, "minSats" | "maxSats" | "description"> {
  return { minSats: Math.ceil(req.minSendable / 1000), maxSats: Math.floor(req.maxSendable / 1000) };
}

function toPayRequest(parsed: InputType): LnurlPayRequestDetails {
  if (parsed.type === "lightningAddress") return parsed.payRequest;
  if (parsed.type === "lnurlPay") {
    const { type: _type, ...details } = parsed;
    return details;
  }
  throw new UserError(`Expected a Lightning address or LNURL-pay, got ${parsed.type}.`);
}

function sendFee(prepared: PrepareSendPaymentResponse): number {
  const m = prepared.paymentMethod;
  switch (m.type) {
    case "bolt11Invoice":
      return m.lightningFeeSats;
    case "sparkAddress":
    case "sparkInvoice":
      return Number(m.fee);
    default:
      throw new UserError(`Unsupported send method: ${m.type}.`);
  }
}

function preimageOf(payment: Payment): string | undefined {
  const d = payment.details;
  if (d?.type === "lightning") return d.htlcDetails.preimage;
  if (d?.type === "spark") return d.htlcDetails?.preimage;
  return undefined;
}

function describeClaimError(e: PendingDepositError): string | undefined {
  if (!e) return undefined;
  switch (e.type) {
    case "maxDepositClaimFeeExceeded":
      return `claiming needs a ${e.requiredFeeSats}-sat fee, above the automatic limit${e.maxFeeSats !== undefined ? ` of ${e.maxFeeSats} sats` : ""}`;
    case "depositTooSmall":
      return "the deposit is too small to claim (fees would exceed it)";
    case "missingUtxo":
      return "the deposit transaction can't be found on-chain yet";
    case "generic":
      return e.message;
  }
}

type PendingDepositError = Awaited<ReturnType<BreezSdk["listUnclaimedDeposits"]>>["deposits"][number]["claimError"];

function sameRoute(r: CrossChainRoutePair, t: PayoutTarget): boolean {
  const chain = t.chain.trim().toLowerCase();
  return r.asset.toLowerCase() === t.asset.trim().toLowerCase() && (r.chain.toLowerCase() === chain || r.chainId === t.chain.trim());
}

/** Status of the cross-chain leg, if this payment had one. */
function payoutOf(payment: Payment): PayoutUpdate | undefined {
  const d = payment.details;
  const info = d && "conversionInfo" in d ? d.conversionInfo : undefined;
  if (!info || info.type === "amm") return undefined;
  return {
    status: info.status,
    txHash: info.type === "orchestra" ? info.externalTxHash : undefined,
    delivered: info.deliveredAmount === undefined ? undefined : Number(info.deliveredAmount) / 10 ** info.assetDecimals,
  };
}
