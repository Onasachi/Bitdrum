import type { SolanaSwaps } from "./swap.js";
import type {
  Balance,
  BridgeApi,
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
  SolanaArrival,
  WalletProvider,
} from "../wallet/types.js";

/**
 * The wallet plus its Solana address: SOL and tokens there, swaps through
 * Jupiter, and the address to fund it. Everything else is the base wallet's.
 */
export class WithSolana implements WalletProvider {
  readonly name: string;
  /** The base wallet's moves between networks, which can also arrive at this Solana address. */
  private readonly moves: BridgeApi | undefined;

  constructor(
    private readonly base: WalletProvider,
    readonly solana: SolanaSwaps,
    private readonly forget: () => void,
    arrival?: SolanaArrival,
  ) {
    this.name = `${base.name}+solana`;
    this.moves = arrival && base.bridges?.toSolana ? base.bridges.toSolana(arrival) : base.bridges;
  }

  get swaps() {
    return this.base.swaps;
  }
  get nairaPayouts() {
    return this.base.nairaPayouts;
  }
  get usdtNairaPayouts() {
    return this.base.usdtNairaPayouts;
  }
  get bridges() {
    return this.moves;
  }
  get evm() {
    return this.base.evm;
  }

  async publicAddresses(): Promise<{ evm?: string; tron?: string; solana?: string }> {
    return { ...((await this.base.publicAddresses?.()) ?? {}), solana: this.solana.address };
  }

  async getBalance(opts?: { ownBalances?: boolean }): Promise<Balance> {
    if (opts?.ownBalances === false) return this.base.getBalance(opts);
    const [bal, solana] = await Promise.all([this.base.getBalance(opts), this.solana.balance().catch(() => null)]);
    return { ...bal, solana };
  }

  receive(method: FundingMethod, amountSats?: number, description?: string): Promise<FundingRequest> {
    if (method !== "solana") return this.base.receive(method, amountSats, description);
    return Promise.resolve({ method, paymentRequest: this.solana.address, feeSats: 0 });
  }

  btcUsdRate(): Promise<number> {
    return this.base.btcUsdRate();
  }
  parseDestination(input: string): Promise<ParsedDestination> {
    return this.base.parseDestination(input);
  }
  listPayoutRoutes(destination: ParsedDestination): Promise<PayoutRoute[]> {
    return this.base.listPayoutRoutes(destination);
  }
  prepareSend(destination: ParsedDestination, amountSats: number, memo?: string, payout?: PayoutTarget): Promise<PreparedSend> {
    return this.base.prepareSend(destination, amountSats, memo, payout);
  }
  send(prepared: PreparedSend, idempotencyKey: string): Promise<SentPayment> {
    return this.base.send(prepared, idempotencyKey);
  }
  findPayment(ref: PaymentRef): Promise<SentPayment | undefined> {
    return this.base.findPayment(ref);
  }
  setStableBalance(enabled: boolean): Promise<void> {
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
  onPaymentUpdate(listener: (update: WalletPaymentUpdate) => void): void {
    this.base.onPaymentUpdate(listener);
  }
  receivedSince(since: number): Promise<IncomingPayment[]> {
    return this.base.receivedSince ? this.base.receivedSince(since) : Promise.resolve([]);
  }

  async close(): Promise<void> {
    this.forget();
    await this.base.close();
  }
}
