import crypto from "node:crypto";
import type { Network } from "../config.js";
import { classifyDestination } from "../destinations.js";
import { UserError } from "../errors.js";
import type {
  Balance,
  DepositClaimQuote,
  FundingMethod,
  FundingRequest,
  ParsedDestination,
  PaymentRef,
  PayoutRoute,
  PendingDeposit,
  PreparedSend,
  SentPayment,
  WalletPaymentStatus,
  WalletPaymentUpdate,
  WalletProvider,
  WalletSeed,
} from "./types.js";

/**
 * Experimental backend on Tether's Wallet Development Kit
 * (`@tetherto/wdk-wallet-spark`), selected with BITDRUM_WALLET=wdk.
 *
 * A spike, deliberately narrow: regtest only, Lightning invoices and Spark
 * addresses only. Anything it can't do as safely as the Breez backend it
 * refuses with a plain error rather than approximating. The package is not a
 * dependency (its Bare-runtime addon fails to install under Node, which would
 * break every install), so it is loaded on demand:
 *
 *   npm i --no-save --ignore-scripts @tetherto/wdk-wallet-spark@1.0.0-beta.32 light-bolt11-decoder@3.2.0
 *
 * The same seed derives a different wallet here than in Breez (WDK uses
 * m/44'/998'/…), which is why WDK wallets keep their own data directory.
 */

const WDK_PACKAGE = "@tetherto/wdk-wallet-spark";
const BOLT11_PACKAGE = "light-bolt11-decoder";
const RATE_URL = "https://mempool.space/api/v1/prices";
const RATE_CACHE_MS = 60_000;

/** The parts of WDK's WalletAccountSpark this backend uses. */
interface WdkSparkAccount {
  getAddress(): Promise<string>;
  getBalance(): Promise<bigint>;
  sendTransaction(tx: { to: string; value: number | bigint }): Promise<{ hash: string; fee: bigint }>;
  getTransactionReceipt(hash: string): Promise<{ id: string; status: number; totalValue: number } | null>;
  quotePayLightningInvoice(o: { encodedInvoice: string; amountSats?: number }): Promise<bigint>;
  payLightningInvoice(o: { invoice: string; maxFeeSats: number; amountSatsToSend?: number; transferId?: string }): Promise<LightningSend>;
  getLightningSendRequest(id: string): Promise<LightningSend | null>;
  createLightningInvoice(o: { amountSats?: number; memo?: string }): Promise<{ invoice: { encodedInvoice: string } }>;
  dispose(): void;
}

interface LightningSend {
  id: string;
  status: string;
  fee?: { originalValue: number; originalUnit: string };
  paymentPreimage?: string;
}

interface WdkModule {
  default: new (seed: string | Uint8Array, config: { network: string; syncAndRetry: boolean }) => { getAccount(i?: number): Promise<WdkSparkAccount>; dispose?(): void };
}

interface Bolt11Module {
  decode(invoice: string): { sections: Array<{ name: string; value?: unknown }>; expiry?: number };
}

type Handle = { kind: "lightning"; maxFeeSats: number; amountSatsToSend?: number } | { kind: "spark" };

export interface WdkWalletOptions {
  network: Network;
  seed: WalletSeed;
  log?: (msg: string) => void;
}

async function load<T>(name: string): Promise<T> {
  try {
    // A variable specifier: TypeScript doesn't resolve it, so the build works without the package.
    return (await import(name)) as T;
  } catch (err) {
    throw new Error(
      `BITDRUM_WALLET=wdk needs ${name}, which isn't installed. Run: ` +
        `npm i --no-save --ignore-scripts ${WDK_PACKAGE}@1.0.0-beta.32 ${BOLT11_PACKAGE}@3.2.0`,
      { cause: err },
    );
  }
}

/** What WDK accepts as a seed: a BIP39 phrase, or raw seed bytes (16-64), which is what a passkey's PRF gives. */
export function wdkSeed(seed: WalletSeed): string | Uint8Array {
  if (seed.type === "mnemonic") {
    if (seed.passphrase) throw new Error("The WDK backend doesn't support BIP39 passphrases.");
    return seed.mnemonic;
  }
  const bytes = Uint8Array.from(seed as unknown as number[]);
  if (bytes.length < 16 || bytes.length > 64) throw new Error(`A WDK seed must be 16-64 bytes (got ${bytes.length}).`);
  return bytes;
}

/**
 * A Spark transfer id (a UUID) fixed by our idempotency key, so a retried
 * Lightning payment reuses it and settles once.
 */
export function transferIdFor(idempotencyKey: string): string {
  const h = crypto.createHash("sha256").update(`bitdrum/wdk-transfer/v1\n${idempotencyKey}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x40;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Lightning send request status → ours. Unknown or ambiguous states stay pending: never report money as unsent when it might have gone. */
export function lightningStatus(status: string): WalletPaymentStatus {
  switch (status) {
    case "LIGHTNING_PAYMENT_SUCCEEDED":
    case "PREIMAGE_PROVIDED":
    case "TRANSFER_COMPLETED":
      return "completed";
    case "USER_TRANSFER_VALIDATION_FAILED":
    case "LIGHTNING_PAYMENT_FAILED":
    case "USER_SWAP_RETURNED":
      return "failed";
    default:
      return "pending";
  }
}

/** Spark TransferStatus (numeric enum) → ours, from the sender's side. */
export function transferStatus(status: number): WalletPaymentStatus {
  // 2 SENDER_KEY_TWEAKED onward: the receiver holds the funds.
  if ([2, 3, 4, 5, 9, 10].includes(status)) return "completed";
  if (status === 6 || status === 7) return "failed"; // EXPIRED, RETURNED
  return "pending";
}

const LN_PREFIX = "ln:";
const SPARK_PREFIX = "spark:";

export class WdkWallet implements WalletProvider {
  readonly name = "wdk-spark";
  private rateCache?: { value: number; at: number };

  private constructor(
    private readonly account: WdkSparkAccount,
    private readonly bolt11: Bolt11Module,
    private readonly network: Network,
  ) {}

  static async connect(opts: WdkWalletOptions): Promise<WdkWallet> {
    if (opts.network === "mainnet") {
      throw new Error("BITDRUM_WALLET=wdk is an experimental backend and runs on regtest only. Use BITDRUM_WALLET=breez for real money.");
    }
    const [wdk, bolt11] = await Promise.all([load<WdkModule>(WDK_PACKAGE), load<Bolt11Module>(BOLT11_PACKAGE)]);
    // syncAndRetry: a send whose response is lost is reconciled, not paid twice.
    const manager = new wdk.default(wdkSeed(opts.seed), { network: "REGTEST", syncAndRetry: true });
    const account = await manager.getAccount(0);
    opts.log?.(`WDK Spark wallet connected (${opts.network})`);
    return new WdkWallet(account, bolt11, opts.network);
  }

  // WDK emits no payment events; the payment service reconciles pending payments through findPayment.
  onPaymentUpdate(_listener: (u: WalletPaymentUpdate) => void): void {}

  async getBalance(): Promise<Balance> {
    const sats = Number(await this.account.getBalance());
    return { sats, stableUsd: 0, stableBalanceActive: false, stableBalanceSupported: false };
  }

  async btcUsdRate(): Promise<number> {
    if (this.rateCache && Date.now() - this.rateCache.at < RATE_CACHE_MS) return this.rateCache.value;
    const res = await fetch(RATE_URL, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`The price service answered ${res.status}.`);
    const usd = Number(((await res.json()) as { USD?: unknown }).USD);
    if (!Number.isFinite(usd) || usd <= 0) throw new Error("The price service returned an invalid USD rate.");
    this.rateCache = { value: usd, at: Date.now() };
    return usd;
  }

  async parseDestination(input: string): Promise<ParsedDestination> {
    const { type, value } = classifyDestination(input);
    switch (type) {
      case "bolt11":
        return this.decodeInvoice(value);
      case "spark_address":
        return { type, value };
      case "crosschain_address":
        throw new UserError("Stablecoin payouts to other chains aren't available on the WDK backend yet.");
      default:
        throw new UserError("The WDK backend pays Lightning invoices and Spark addresses only so far. Ask for an invoice.");
    }
  }

  private decodeInvoice(value: string): ParsedDestination {
    let decoded: ReturnType<Bolt11Module["decode"]>;
    try {
      decoded = this.bolt11.decode(value);
    } catch (err) {
      throw new UserError(`"${value}" isn't a valid Lightning invoice: ${err instanceof Error ? err.message : String(err)}`);
    }
    const section = (name: string) => decoded.sections.find((s) => s.name === name)?.value;
    const msat = section("amount");
    const timestamp = Number(section("timestamp"));
    const expiry = Number(decoded.expiry ?? 3600);
    return {
      type: "bolt11",
      value,
      amountSats: msat === undefined ? undefined : Math.ceil(Number(msat) / 1000),
      expiresAt: Number.isFinite(timestamp) ? timestamp + expiry : undefined,
      description: typeof section("description") === "string" ? (section("description") as string) : undefined,
    };
  }

  private paymentHash(invoice: string): string | undefined {
    const hash = this.bolt11.decode(invoice).sections.find((s) => s.name === "payment_hash")?.value;
    return typeof hash === "string" ? hash : undefined;
  }

  async listPayoutRoutes(_dest: ParsedDestination): Promise<PayoutRoute[]> {
    return [];
  }

  async prepareSend(dest: ParsedDestination, amountSats: number): Promise<PreparedSend> {
    if (dest.type === "spark_address") {
      const handle: Handle = { kind: "spark" };
      return { destination: dest, amountSats, feeSats: 0, handle };
    }
    if (dest.type !== "bolt11") throw new UserError("The WDK backend pays Lightning invoices and Spark addresses only so far.");
    // Invoices that carry an amount must be paid exactly; don't override it.
    const amountSatsToSend = dest.amountSats === undefined ? amountSats : undefined;
    const fee = Number(await this.account.quotePayLightningInvoice({ encodedInvoice: dest.value, amountSats: amountSatsToSend }));
    if (!Number.isSafeInteger(fee) || fee < 0) throw new Error("WDK returned an invalid Lightning fee estimate.");
    const handle: Handle = { kind: "lightning", maxFeeSats: fee, amountSatsToSend };
    return { destination: dest, amountSats: dest.amountSats ?? amountSats, feeSats: fee, paymentHash: this.paymentHash(dest.value), handle };
  }

  async send(prepared: PreparedSend, idempotencyKey: string): Promise<SentPayment> {
    const handle = prepared.handle as Handle;
    if (handle.kind === "spark") {
      const { hash } = await this.account.sendTransaction({ to: prepared.destination.value, value: prepared.amountSats });
      return { walletPaymentId: SPARK_PREFIX + hash, status: "completed", amountSats: prepared.amountSats, feeSats: 0 };
    }
    const req = await this.account.payLightningInvoice({
      invoice: prepared.destination.value,
      // The fee the human approved is the most this payment may cost.
      maxFeeSats: handle.maxFeeSats,
      amountSatsToSend: handle.amountSatsToSend,
      transferId: transferIdFor(idempotencyKey),
    });
    return this.lightningSent(req, prepared.amountSats);
  }

  private lightningSent(req: LightningSend, amountSats?: number): SentPayment {
    const fee = req.fee && req.fee.originalUnit === "SATOSHI" ? req.fee.originalValue : undefined;
    return {
      walletPaymentId: LN_PREFIX + req.id,
      status: lightningStatus(req.status),
      amountSats,
      feeSats: fee ?? 0,
      preimage: req.paymentPreimage,
    };
  }

  async findPayment(ref: PaymentRef): Promise<SentPayment | undefined> {
    const id = ref.walletPaymentId;
    if (id?.startsWith(LN_PREFIX)) {
      const req = await this.account.getLightningSendRequest(id.slice(LN_PREFIX.length));
      if (req) return this.lightningSent(req);
    } else if (id?.startsWith(SPARK_PREFIX)) {
      const t = await this.account.getTransactionReceipt(id.slice(SPARK_PREFIX.length));
      if (t) return { walletPaymentId: id, status: transferStatus(t.status), amountSats: Number(t.totalValue), feeSats: 0 };
    } else {
      // A Lightning send whose response was lost went out under the transfer id we chose.
      const t = await this.account.getTransactionReceipt(transferIdFor(ref.idempotencyKey));
      if (t) return { walletPaymentId: SPARK_PREFIX + t.id, status: transferStatus(t.status), amountSats: Number(t.totalValue), feeSats: 0 };
    }
    // No record isn't proof that nothing was sent: keep the payment reserved.
    throw new Error("The WDK wallet could not confirm this payment's outcome.");
  }

  async receive(method: FundingMethod, amountSats?: number, description = "Bitdrum wallet top-up"): Promise<FundingRequest> {
    switch (method) {
      case "spark":
        return { method, paymentRequest: await this.account.getAddress(), feeSats: 0 };
      case "lightning": {
        const req = await this.account.createLightningInvoice({ amountSats: amountSats ?? 0, memo: description });
        return { method, paymentRequest: req.invoice.encodedInvoice, feeSats: 0 };
      }
      case "tron_usdt":
        throw new UserError("The Tron USDT balance isn't enabled on this server.");
      case "evm_usdt":
        throw new UserError("The EVM USDT balance isn't enabled on this server.");
      case "solana":
        throw new UserError("Solana isn't enabled on this wallet.");
      case "stellar":
        throw new UserError("Stellar isn't enabled on this wallet.");
      case "onchain":
        // See listDeposits: an on-chain deposit couldn't be claimed from here yet.
        throw new UserError("On-chain funding isn't supported on the WDK backend yet. Fund over Spark (method \"spark\") instead.");
    }
  }

  async setStableBalance(_enabled: boolean): Promise<void> {
    throw new UserError("Bitcoin USD isn't available on the WDK backend.");
  }

  // WDK's claimStaticDeposit claims at whatever credit the operator quotes and
  // doesn't report the deposit's value, so the fee can't be shown or capped.
  // Until it can, deposits are left for the Breez backend's claim flow.
  async listDeposits(): Promise<PendingDeposit[]> {
    return [];
  }

  async quoteDepositClaim(_txid: string, _vout: number): Promise<DepositClaimQuote> {
    throw new UserError("Claiming on-chain deposits isn't supported on the WDK backend yet: it can't cap the claim fee. Fund over Spark instead.");
  }

  async claimDeposit(_txid: string, _vout: number, _maxFeeSats: number): Promise<"settled" | "submitted" | "deferred"> {
    throw new UserError("Claiming on-chain deposits isn't supported on the WDK backend yet: it can't cap the claim fee. Fund over Spark instead.");
  }

  async close(): Promise<void> {
    this.account.dispose();
  }
}
