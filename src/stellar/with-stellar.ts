import type {
  Balance,
  BridgeApi,
  FundingMethod,
  GasSponsor,
  FundingRequest,
  IncomingPayment,
  ParsedDestination,
  PaymentRef,
  PayoutRoute,
  PayoutTarget,
  PreparedSend,
  SentPayment,
  StellarWallet,
  WalletPaymentUpdate,
  WalletProvider,
} from "../wallet/types.js";

/**
 * The wallet plus its own Stellar address: USDC there, and moves from it to
 * Celo or BNB Smart Chain through Layerswap. Everything else is the base wallet's.
 */
export class WithStellar implements WalletProvider {
  readonly name: string;
  private readonly moves: BridgeApi | undefined;

  constructor(
    private readonly base: WalletProvider,
    readonly stellar: StellarWallet,
    private readonly forget: () => void,
    gas?: GasSponsor,
  ) {
    this.name = `${base.name}+stellar`;
    this.moves = base.bridges?.fromStellar ? base.bridges.fromStellar(stellar, gas) : base.bridges;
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
  get solana() {
    return this.base.solana;
  }

  async publicAddresses(): Promise<{ evm?: string; tron?: string; solana?: string; stellar?: string }> {
    return { ...((await this.base.publicAddresses?.()) ?? {}), stellar: this.stellar.address };
  }

  async getBalance(opts?: { ownBalances?: boolean }): Promise<Balance> {
    if (opts?.ownBalances === false) return this.base.getBalance(opts);
    const [bal, stellar] = await Promise.all([
      this.base.getBalance(opts),
      this.stellar
        .state()
        .then((s) => ({ address: this.stellar.address, open: s.open, usdc: Number(s.usdc) / 1e7 }))
        .catch(() => null),
    ]);
    return { ...bal, stellar };
  }

  receive(method: FundingMethod, amountSats?: number, description?: string): Promise<FundingRequest> {
    if (method !== "stellar") return this.base.receive(method, amountSats, description);
    return Promise.resolve({ method, paymentRequest: this.stellar.address, feeSats: 0 });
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
