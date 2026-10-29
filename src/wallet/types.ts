export type DestinationType = "lightning_address" | "lnurl" | "bolt11" | "spark_address";

export interface ParsedDestination {
  type: DestinationType;
  /** The destination string the wallet will pay, with any `lightning:` prefix removed. */
  value: string;
  /** Fixed amount encoded in the destination (BOLT11 invoices with an amount). */
  amountSats?: number;
  /** Unix seconds; set for invoices. */
  expiresAt?: number;
  description?: string;
  /** Allowed range for LNURL-pay / Lightning address payments. */
  minSats?: number;
  maxSats?: number;
}

export interface Balance {
  sats: number;
  /** Dollars held as USD Stable Balance (USDB), if any. */
  stableUsd: number;
  stableBalanceActive: boolean;
  stableBalanceSupported: boolean;
}

export interface PreparedSend {
  destination: ParsedDestination;
  amountSats: number;
  feeSats: number;
  /** Backend-specific prepared request; only meaningful to the provider that made it. */
  handle: unknown;
}

export type WalletPaymentStatus = "completed" | "pending" | "failed";

export interface SentPayment {
  walletPaymentId: string;
  status: WalletPaymentStatus;
  feeSats: number;
  /** Lightning preimage: proof that the recipient was paid. */
  preimage?: string;
}

export interface WalletPaymentUpdate {
  walletPaymentId: string;
  status: WalletPaymentStatus;
  preimage?: string;
  feeSats?: number;
}

export type FundingMethod = "lightning" | "onchain" | "spark";

export interface FundingRequest {
  method: FundingMethod;
  /** Invoice, address or Spark address the payer should send to. */
  paymentRequest: string;
  feeSats: number;
  lightningAddress?: string;
}

/**
 * The wallet backend behind the MCP tools. Breez SDK Spark in production,
 * an in-memory fake for tests and offline demos.
 */
export interface WalletProvider {
  readonly name: string;
  getBalance(): Promise<Balance>;
  /** USD per BTC. */
  btcUsdRate(): Promise<number>;
  parseDestination(input: string): Promise<ParsedDestination>;
  prepareSend(destination: ParsedDestination, amountSats: number, memo?: string): Promise<PreparedSend>;
  /** Moves money. `idempotencyKey` must be stable across retries of the same payment. */
  send(prepared: PreparedSend, idempotencyKey: string): Promise<SentPayment>;
  receive(method: FundingMethod, amountSats?: number, description?: string): Promise<FundingRequest>;
  setStableBalance(enabled: boolean): Promise<void>;
  onPaymentUpdate(listener: (update: WalletPaymentUpdate) => void): void;
  close(): Promise<void>;
}
