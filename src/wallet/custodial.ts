/**
 * The base of a self-custodial wallet (BITDRUM_SELF_CUSTODY): the server holds
 * no seed, so it has no Bitcoin wallet of its own to open. Until Bitcoin and
 * Lightning run on the owner's page, this base answers Bitcoin requests by
 * saying where they happen instead, and never reports a balance it can't see
 * as zero. The EVM layers on top sign through the owner's page.
 */
import { UserError } from "../errors.js";
import type { WalletProfile } from "../db/index.js";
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
  WalletPaymentUpdate,
  WalletProvider,
} from "./types.js";

const NOT_HERE = "Bitcoin and Lightning for this wallet run in your browser, on your Bitdrum page, which this server doesn't hold the keys for. That part isn't connected yet, so nothing was sent.";

export class CustodialBase implements WalletProvider {
  readonly name = "self-custodial";

  constructor(
    private readonly profile: WalletProfile,
    /** USD per BTC from a public price: payments count toward spending limits in sats. */
    private readonly btcUsd: () => Promise<number>,
  ) {}

  async getBalance(): Promise<Balance> {
    // Unknown, not zero: the Bitcoin balance lives where the keys are.
    return { sats: 0, stableUsd: 0, stableBalanceActive: false, stableBalanceSupported: false, syncing: true };
  }

  async btcUsdRate(): Promise<number> {
    const rate = await this.btcUsd();
    if (!(rate > 0)) throw new UserError("Bitdrum can't read the Bitcoin price right now, which it needs to apply your spending limits. Try again in a minute.");
    return rate;
  }

  async parseDestination(input: string): Promise<ParsedDestination> {
    throw new UserError(`Bitdrum can't read ${JSON.stringify(input.slice(0, 40))} as a payment destination for this wallet yet. ${NOT_HERE}`);
  }

  async listPayoutRoutes(): Promise<PayoutRoute[]> {
    return [];
  }

  async prepareSend(): Promise<PreparedSend> {
    throw new UserError(NOT_HERE);
  }

  async send(): Promise<SentPayment> {
    throw new UserError(NOT_HERE);
  }

  async findPayment(_ref: PaymentRef): Promise<SentPayment | undefined> {
    return undefined;
  }

  async receive(method: FundingMethod): Promise<FundingRequest> {
    throw new UserError(`Receiving by ${method} isn't available for this wallet here yet. ${NOT_HERE}`);
  }

  async setStableBalance(): Promise<void> {
    throw new UserError(NOT_HERE);
  }

  async listDeposits(): Promise<PendingDeposit[]> {
    return [];
  }

  async quoteDepositClaim(): Promise<DepositClaimQuote> {
    throw new UserError(NOT_HERE);
  }

  async claimDeposit(): Promise<"settled" | "submitted" | "deferred"> {
    throw new UserError(NOT_HERE);
  }

  onPaymentUpdate(_listener: (update: WalletPaymentUpdate) => void): void {}

  async publicAddresses(): Promise<{ evm?: string; tron?: string }> {
    return { evm: this.profile.evmAddress, ...(this.profile.tronAddress ? { tron: this.profile.tronAddress } : {}) };
  }

  async close(): Promise<void> {}
}
