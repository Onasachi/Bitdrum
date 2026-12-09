import type { NairaSender } from "../naira-sender.js";
import type { PageReply } from "../passkey/bridge.js";
import type { EvmUsdt } from "./evm.js";
import type { SolanaBalance, SolanaSwaps } from "../solana/swap.js";
/**
 * Wallet key material, from a passkey or the encrypted mnemonic. Same shape
 * as the Breez SDK's `Seed`, defined here so no backend's types leak into the
 * runtime: `entropy` is the raw seed bytes a passkey's PRF derives.
 */
export type WalletSeed = { type: "mnemonic"; mnemonic: string; passphrase?: string } | ({ type: "entropy" } & number[]);

export type DestinationType = "lightning_address" | "lnurl" | "bolt11" | "spark_address" | "crosschain_address";

/** Address family of a cross-chain (stablecoin) payout address. */
export type ChainFamily = "evm" | "solana" | "tron";

/** Where a cross-chain payout lands: a chain and asset, e.g. base / USDC. */
export interface PayoutTarget {
  chain: string;
  asset: string;
  /**
   * Set to pay from a specific route's own balance, e.g. TRON_USDT_PROVIDER
   * for the Tron USDT balance. Unset: the default route, funded from sats.
   */
  provider?: string;
  /** Exact amount the recipient gets, in the asset, for routes that pay a set amount. */
  amountOut?: number;
  /** BNB (wei) Bitdrum sends the wallet before this payment, for its network fee: counted as held when quoting. */
  gasArriving?: bigint;
  /**
   * Own-balance routes, when sending: the network fee the human approved, in
   * the route's fee asset. The payment is built to cost at most this.
   */
  maxFee?: number;
  /** With `maxFee`: the asset it was approved in. The fee is charged in this asset or not at all. */
  feeAsset?: string;
  /** When quoting, on a chain that charges fees either way (Celo). Unset: the wallet's cheapest way. */
  feeIn?: FeeChoice;
}

/** What pays a network fee: the chain's gas coin, or USDT where the chain allows it. */
export type FeeChoice = "native" | "usdt";

export interface PayoutRoute extends PayoutTarget {
  provider: string;
  decimals: number;
  /** Bounds on the sats we send, when the provider publishes them. */
  minSats?: number;
  maxSats?: number;
  minUsd?: number;
  maxUsd?: number;
}

/** Provider estimate for a cross-chain payout, in the destination asset's units (e.g. 19.87 USDC). */
export interface PayoutQuote extends PayoutTarget {
  provider: string;
  estimatedOut: number;
  /** Provider fee plus the partner (Bitdrum) fee, in `serviceFeeAsset` units. */
  serviceFee: number;
  serviceFeeAsset: string;
  /** Provider quote expiry, unix seconds. */
  expiresAt: number;
}

export type PayoutStatus = "pending" | "completed" | "failed" | "refundNeeded" | "refunded";

export interface PayoutUpdate {
  status: PayoutStatus;
  /** Transaction on the destination chain. */
  txHash?: string;
  /** Amount delivered, in the destination asset's units. */
  delivered?: number;
  /** Network fee actually paid by a payment from an own USDT balance, in 18-decimal units of its fee asset. */
  feePaid?: string;
}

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
  /** For cross-chain addresses. */
  family?: ChainFamily;
}

export interface Balance {
  sats: number;
  /** Dollars held as USD Stable Balance (USDB), if any. */
  stableUsd: number;
  stableBalanceActive: boolean;
  stableBalanceSupported: boolean;
  /** Spendable USDT on Tron (GasFree), when that balance is enabled. Null: enabled but couldn't be read. */
  tronUsdt?: number | null;
  /** USDT on EVM chains, one address on all of them, when that balance is enabled. Null: couldn't be read. */
  evmUsdt?: { address: string; chains: EvmUsdtChainBalance[] } | null;
  /** SOL and tokens on Solana, at the wallet's Solana address, when that layer is on. Null: Solana didn't answer. */
  solana?: SolanaBalance | null;
  /** USDC at the wallet's Stellar address, when that layer is on. Null: Stellar didn't answer. */
  stellar?: { address: string; open: boolean; usdc: number } | null;
  /** Opened on empty storage and hasn't finished its first sync: these amounts may be too low. */
  syncing?: boolean;
}

export interface EvmUsdtChainBalance {
  chain: string;
  name: string;
  /** Null: the chain didn't answer. */
  usdt: number | null;
  /** The chain's gas coin, which pays its network fees. */
  gas: number | null;
  gasAsset: string;
  /** Fees come out of the USDT balance itself (Stable). */
  gasFromUsdt?: boolean;
  /** Fees can be paid in the gas coin or in USDT (Celo). */
  gasOrUsdt?: boolean;
  /** A second USDT contract: the chain whose network and gas coin it shares. */
  variantOf?: string;
  /** Other tokens this wallet can swap on the chain. Null amount: it didn't answer. */
  tokens?: Array<{ symbol: string; amount: number | null }>;
}

export interface SwapQuoteInput {
  chain: string;
  sell: string;
  buy: string;
  /** In units of the sold token. */
  amount: number;
}

/** Where a swap trades: Textile's market makers, or Uniswap when Textile has no usable price. */
export type SwapVenueName = "textile" | "uniswap";

/** What a swap needs before it can run, with the price it would get right now. */
export interface SwapShortfall {
  chain: string;
  chainName: string;
  sell: string;
  buy: string;
  sellUnits: bigint;
  sellDecimals: number;
  buyUnits: bigint;
  buyDecimals: number;
  venue: SwapVenueName;
  /** The sold token this wallet holds now. */
  heldUnits: bigint;
  /** Set when the wallet can't pay the network fee: the most it could cost, in 18-decimal units of each asset that can pay it. */
  fee?: { gasCoin: string; inGasCoin: bigint; inUsdt?: bigint };
  /** Where to send what's missing. */
  address: string;
}

/** What a human approves: the swap can spend at most `sellUnits`, must pay at least `minBuyUnits`, and costs at most `maxFee` in network fees. */
export interface SwapPlan {
  chain: string;
  sell: string;
  buy: string;
  sellUnits: bigint;
  minBuyUnits: bigint;
  /** 18-decimal units of the fee asset. */
  maxFee: bigint;
  feeIn: FeeChoice;
  /** Textile when absent. */
  venue?: SwapVenueName;
  /** Uniswap only: the packed route that was priced and approved. */
  route?: string;
}

export interface SwapQuoteResult extends SwapPlan {
  chainName: string;
  buyUnits: bigint;
  /** Textile's fee, in the sold token, already inside the price. Zero on Uniswap, whose pool fees are inside the route's price. */
  textileFeeUnits: bigint;
  feeAsset: string;
  venue: SwapVenueName;
  /** What the independent market rate would give for the same amount, in units of the bought token. */
  marketBuyUnits?: bigint;
}

/** Fields of a swap's record as it moves along. */
export interface SwapProgress {
  status?: "approving" | "swapping" | "completed" | "failed";
  rfq_id?: string;
  approve_tx?: string;
  swap_tx?: string;
  sold_units?: string;
  bought_units?: string;
  fee_paid?: string;
  error?: string;
}

/** What an independent market rate says this swap should pay. */
export interface SwapMarket {
  marketBuyUnits: bigint;
  sources: string[];
}

/** Swaps between tokens this wallet holds, when enabled. */
export interface SwapApi {
  /** Prices first, so it works before the tokens arrive. Throws SwapNotReady, with the price, when the wallet lacks the token or the fee. */
  quote(input: SwapQuoteInput): Promise<SwapQuoteResult>;
  /** Textile's live price for a swap, in units of the bought token. Needs no balance and creates nothing. */
  previewBuy(input: SwapQuoteInput): Promise<bigint>;
  /**
   * Prices a swap whose tokens haven't arrived yet: the price now, the least to
   * accept and the most its network fee may cost, in the gas coin. Reads no
   * balance and creates nothing.
   */
  plan(input: SwapQuoteInput): Promise<SwapQuoteResult>;
  /** Refuses a floor too far below the independent market rate. */
  marketCheck(plan: SwapPlan): Promise<SwapMarket>;
  execute(id: string, plan: SwapPlan, note: (p: SwapProgress) => void): Promise<SwapProgress>;
  settle(id: string, plan: SwapPlan): Promise<SwapProgress | undefined>;
}

export interface BridgeQuoteInput {
  /** Bitdrum chain ids: celo or bsc. `to` may also be solana, this wallet's own Solana address, when it has one; `from` may be stellar, this wallet's own Stellar address (USDC), to celo or bsc. */
  from: string;
  to: string;
  /** USDT leaving `from`. */
  amount: number;
  /** BNB (wei) Bitdrum sends the wallet on `from` before the deposit, for its network fee: counted as held when quoting. */
  gasArriving?: bigint;
}

/**
 * What a human approves: exactly `sendUnits` of USDT leave `from` and at
 * least `minReceiveUnits` arrive at this same wallet on `to`. The network fee
 * on `from` is at most `maxFee`.
 */
export interface BridgePlan {
  from: string;
  to: string;
  /** Base units of `from`'s USDT. */
  sendUnits: bigint;
  /** Base units of `to`'s USDT. */
  minReceiveUnits: bigint;
  /** Part of the amount buys `to`'s gas coin, because the wallet holds too little of it there. */
  refuel: boolean;
  /** 18-decimal units of the fee asset. */
  maxFee: bigint;
  feeIn: FeeChoice;
  /** Where it arrives when that isn't this same address: the wallet's own Solana address. */
  toAddress?: string;
  /** From Stellar: base units of USDC paid to Bitdrum's sponsor account once the deposit lands, on top of `sendUnits`: what the sponsor spent, plus Bitdrum's fee. */
  serviceFeeUnits?: bigint;
  /** From Stellar: Bitdrum's own fee, the part of `serviceFeeUnits` that isn't paying the sponsor back. */
  bitdrumFeeUnits?: bigint;
  /** From Stellar to BNB Smart Chain: the BNB (18-decimal units) Bitdrum sends this wallet there for the Busha route's fees, once the pay-back is in. */
  gasTopUpWei?: bigint;
  /** What that BNB and its sending cost, in Stellar USDC units: part of `serviceFeeUnits`. */
  gasTopUpUnits?: bigint;
}

export interface BridgeQuoteResult extends BridgePlan {
  receiveUnits: bigint;
  /** Layerswap's fee, in base units of `from`'s USDT. Already taken off `receiveUnits`. */
  layerswapFeeUnits: bigint;
  /** With refuel: the gas coin that arrives on `to` (18-decimal units), and the USDT it costs. */
  refuelUnits?: bigint;
  refuelCostUnits?: bigint;
  /** With SOL bought for fees: what it's worth in dollars at CoinGecko's price, when CoinGecko answered. */
  refuelWorthUsd?: number;
  feeAsset: string;
  /** From Stellar: the pay-back includes the reserve the sponsor locked to open the address. */
  serviceFeeOpening?: boolean;
}

/** Fields of a move's record as it goes along. */
export interface BridgeProgress {
  status?: "sending" | "bridging" | "completed" | "refund_pending" | "refunded" | "stuck" | "failed";
  layerswap_id?: string;
  deposit_tx?: string;
  output_tx?: string;
  refuel_tx?: string;
  refund_tx?: string;
  received_units?: string;
  refunded_units?: string;
  fee_paid?: string;
  service_fee_tx?: string;
  /** The transaction that sent Bitdrum's BNB to this wallet on BNB Smart Chain. */
  gas_topup_tx?: string;
  error?: string;
}

/** A move's price now. Amounts are base units: `receiveUnits` of the destination's USDT, the rest of the source's. */
export interface BridgePreview {
  receiveUnits: bigint;
  /** The destination USDT's decimals. */
  decimals: number;
  refuel: boolean;
  layerswapFeeUnits: bigint;
  refuelCostUnits?: bigint;
}

/** Moves this wallet's own USDT between networks, when enabled. */
export interface BridgeApi {
  quote(input: BridgeQuoteInput): Promise<BridgeQuoteResult>;
  /** What would arrive now, with gas for the far side when the wallet needs it there. Needs no balance and creates nothing. */
  preview(input: BridgeQuoteInput): Promise<BridgePreview>;
  execute(id: string, plan: BridgePlan, note: (p: BridgeProgress) => void): Promise<BridgeProgress>;
  /** Where a move stands. Undefined: its deposit never had a transaction, so no USDT left. */
  settle(id: string, plan: BridgePlan, layerswapId: string | null, depositTx?: string | null): Promise<BridgeProgress | undefined>;
  /** This wallet's gas coin on a network moves reach, in 18-decimal units: the gas a move buys can land after its USDT. */
  gasOn(chain: string): Promise<bigint>;
  /** The same moves, plus moves to this wallet's own Solana address. */
  toSolana?(arrival: SolanaArrival): BridgeApi;
  /** The same moves, plus moves from this wallet's own Stellar address to Celo, and to BNB Smart Chain with BNB from `gas` for fees there. */
  fromStellar?(source: StellarSource, gas?: GasSponsor): BridgeApi;
}

/**
 * Bitdrum's own account on BNB Smart Chain, which sends a wallet the little
 * BNB its Busha payout needs after a move from Stellar, where Layerswap adds
 * none. The wallet pays it back, in USDC, before any is sent.
 */
export interface GasSponsor {
  readonly address: string;
  /** BNB's price in dollars. Undefined: none to be had now. */
  usdPrice(): Promise<number | undefined>;
  /** The most one send costs the sponsor in network fees, in 18-decimal units. */
  sendCost(): Promise<bigint>;
  /** Sends `wei` BNB to `to`. `signed` gets the hash before it goes out. */
  send(to: string, wei: bigint, signed: (hash: string) => void): Promise<{ status: "success" | "failed" | "pending"; hash?: string; error?: string }>;
}

/**
 * This wallet's own Solana address, as the far end of a move from Celo or BNB
 * Smart Chain: Layerswap delivers Solana USDT there, and SOL for its fees.
 */
export interface SolanaArrival {
  readonly address: string;
  /** Solana USDT's mint. */
  readonly usdt: string;
  /** SOL this wallet holds, in lamports. */
  lamports(): Promise<bigint>;
  /** What a transaction paid this wallet: USDT base units and lamports. Undefined: no record of it yet. Zeros: it failed or paid elsewhere. */
  received(signature: string): Promise<{ usdt: bigint; lamports: bigint } | undefined>;
  /** SOL's price in dollars at CoinGecko. Undefined when it can't be had. */
  solPrice(): Promise<number | undefined>;
}

/**
 * This wallet's own Stellar address, as the start of a move to Celo: it holds
 * USDC, and pays Layerswap with one contract call whose network fee Bitdrum's
 * sponsor account pays.
 */
export interface StellarSource {
  readonly address: string;
  /** USDC held, in 7-decimal units. Null: the address isn't open yet, or has no USDC trustline. */
  usdc(): Promise<bigint | null>;
  /**
   * Signs Layerswap's deposit with exactly these values, after checking on the
   * network that it moves only `amount` USDC to `receiver`. `signed` gets its
   * hash before it's sent, so the record knows it even if the server stops.
   */
  deposit(call: StellarDepositCall, signed: (hash: string) => void): Promise<{ status: "success" | "failed" | "pending"; hash: string; error?: string }>;
  /** Whether a transaction landed, and whether it succeeded. Undefined: no record of it. */
  outcome(hash: string): Promise<"success" | "failed" | undefined>;
  /** USDC a transaction paid this address, in 7-decimal units. Undefined: not in a ledger yet. */
  received(hash: string): Promise<bigint | undefined>;
  /**
   * What Bitdrum's sponsor spends on one move from this address, in USDC
   * (7-decimal units) at Stellar's own XLM price: its network fees, plus the
   * reserve it locked to open the address until that has been paid back once.
   */
  sponsorCosts(): Promise<{ units: bigint; opening: boolean }>;
  /** Pays `units` of USDC back to the sponsor account, the sponsor paying that transaction's fee too. */
  payBack(units: bigint): Promise<{ status: "success" | "failed" | "pending"; hash: string; error?: string }>;
}

/** The wallet's own Stellar address, which Bitdrum's sponsor opens on request. */
export interface StellarWallet extends StellarSource {
  /** Opens the address with a USDC trustline when it isn't yet. */
  open(): Promise<"opened" | "already_open">;
  state(): Promise<{ open: boolean; usdc: bigint }>;
}

/** Layerswap's Stellar deposit: its contract's `deposit(from, id, token, receiver, amount)`. */
export interface StellarDepositCall {
  depository: string;
  /** Layerswap's 32-byte id for the swap: its sequence number, big-endian. */
  id: Uint8Array;
  /** The token's contract: USDC's Stellar Asset Contract. */
  token: string;
  receiver: string;
  /** 7-decimal units. */
  amount: bigint;
}

/** A Nigerian bank Busha can pay out to. */
export interface NairaBank {
  code: string;
  name: string;
}

export interface NairaPayoutInput {
  /** cNGN to send, to two decimals. */
  amount: number;
  bankCode: string;
  accountNumber: string;
  /** The least the bank account may receive, in Naira. By default, 97% of the amount. */
  minNaira?: number;
}

/** Where a payout goes. Held in memory for that one payout: never stored or logged. */
export interface NairaRecipient {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
}

/** What the human approves. */
export interface NairaPayoutPlan {
  sendUnits: bigint;
  minKobo: bigint;
  /** The most one transaction may cost in gas. */
  maxFee: bigint;
  /** Bitdrum's fee in base units of the asset sent, taken only once the bank is paid. */
  feeUnits: bigint;
  /** Paycrest: the chain the order runs on. */
  chain?: string;
  /** Paycrest: the most that may leave the wallet for the order, its fees included. */
  totalUnits?: bigint;
  /** Paycrest: what pays the deposit's gas. */
  feeIn?: FeeChoice;
}

export interface NairaPayoutQuote extends NairaPayoutPlan {
  chain: string;
  feeAsset: string;
  /** For spending limits, from the independent market price. */
  amountUsd: number;
  recipient: NairaRecipient;
  /** Set for a route other than cNGN through Busha. */
  route?: { provider: "paycrest"; asset: "USDT"; decimals: number; totalUnits: bigint; estimateKobo: bigint };
}

export type NairaPayoutProgressStatus = "sending" | "processing" | "refund_pending" | "completed" | "refunded" | "cancelled" | "failed";

/** Fields of a payout's record as it advances. */
export interface NairaPayoutProgress {
  status?: NairaPayoutProgressStatus;
  textile_id?: string;
  target_kobo?: string;
  deposit_tx?: string;
  fee_paid?: string;
  error?: string;
  bitdrum_fee?: string;
  bitdrum_fee_status?: "due" | "sending" | "paid" | "waived" | "unpaid";
  bitdrum_fee_tx?: string;
  total_units?: string;
}

/** Where Busha's check of the sender's identity stands. */
export type NairaIdentityState = "unverified" | "pending" | "verified" | "rejected" | "expired";

/** Bitdrum's fee on a Naira payout: a percentage of it, held between a minimum and a cap, and the wallet that collects it. */
export interface NairaFeePolicy {
  bps: number;
  minKobo: number;
  maxKobo: number;
  address: string;
}

/** What one route would pay a bank for a given spend, before anything is booked. */
export interface NairaRoutePrice {
  /** The token amount that converts once the fees are set aside. */
  sendUnits: bigint;
  sendAmount: number;
  /** What the bank should receive, in kobo. */
  bankKobo: bigint;
  /** The provider's own charge, in words for the human. */
  providerFee: string;
  /** Bitdrum's fee, in kobo. */
  bitdrumKobo: bigint;
}

/** A Busha payout whose cNGN a swap hasn't bought yet. */
export interface NairaRouteInput {
  /** cNGN the swap should buy, and the least it may buy, in base units. */
  cngnUnits: bigint;
  minCngnUnits: bigint;
  bankCode: string;
  accountNumber: string;
  /** The least the bank may receive, in Naira. By default, what Busha pays for the least the swap may buy, less a small margin. */
  minNaira?: number;
  /** BNB the steps before the payout may spend, and BNB arriving before it, in 18-decimal units. */
  gasBefore: bigint;
  gasArriving: bigint;
}

/** What such a payout would do, priced on the swap's expected cNGN. */
export interface NairaRouteQuote {
  chain: string;
  /** cNGN to send to Busha, and Bitdrum's fee in cNGN on top. */
  sendUnits: bigint;
  feeUnits: bigint;
  /** What the bank should receive, and the least it may, in kobo. */
  estimateKobo: bigint;
  minKobo: bigint;
  /** The most one cNGN transfer may cost, in 18-decimal units of the gas coin. */
  maxFee: bigint;
  feeAsset: string;
  providerFee: string;
  bitdrumKobo: bigint;
  recipient: NairaRecipient;
}

/** What running and following an approved payout takes, whichever provider pays the bank. */
export interface NairaSettlementApi {
  /** The most Bitdrum's fee can be on one payout, in base units of the asset sent. */
  feeCeilingUnits?(): bigint;
  execute(id: string, plan: NairaPayoutPlan, to: NairaRecipient, note: (p: NairaPayoutProgress) => void): Promise<NairaPayoutProgress>;
  settle(id: string, plan: NairaPayoutPlan, externalId: string | null): Promise<NairaPayoutProgress | undefined>;
  /** Takes Bitdrum's fee, at most once, for a payout the bank has received. */
  collectFee(id: string, plan: NairaPayoutPlan): Promise<NairaPayoutProgress>;
}

export interface UsdtNairaInput {
  amount: number;
  /** A Bitdrum chain id: celo or bsc. */
  chain: string;
  bankCode: string;
  accountNumber: string;
  minNaira?: number;
  /** BNB (wei) Bitdrum sends the wallet before the deposit, for its network fee: counted as held when quoting. */
  gasArriving?: bigint;
}

/** USDT to a Nigerian bank account through Paycrest, when enabled. */
export interface UsdtNairaApi extends NairaSettlementApi {
  banks(search?: string): Promise<NairaBank[]>;
  /** The one bank a name means, or a refusal asking for a clearer one. */
  findBank(name: string): Promise<NairaBank>;
  /** What this route would pay for `amount` USDT leaving the wallet, fees included. */
  price(input: { chain: string; amount: number }): Promise<NairaRoutePrice>;
  quote(input: UsdtNairaInput): Promise<NairaPayoutQuote>;
}

/** cNGN to a Nigerian bank account, when enabled. */
export interface NairaPayoutApi extends NairaSettlementApi {
  banks(search?: string): Promise<NairaBank[]>;
  /** Whether Busha has this wallet's sender on file. */
  senderRegistered(): Promise<boolean>;
  /** Hands the sender to Textile and Busha. Returns what to tell the human if they weren't accepted. */
  registerSender(details: NairaSender): Promise<string | undefined>;
  /** What Busha would pay a bank for this much cNGN, Bitdrum's fee set aside. */
  priceFromCngn(cngnUnits: bigint): Promise<NairaRoutePrice>;
  /** The one bank a name means, or a refusal asking for a clearer one. */
  findBank(name: string): Promise<NairaBank>;
  /**
   * Checks the account, the sender and the gas for a payout whose cNGN a swap
   * will buy, and prices it. Books nothing. Call it only once the wallet is
   * known to hold what pays for the swap, so it can't be used to look up names.
   */
  quoteRoute(input: NairaRouteInput): Promise<NairaRouteQuote>;
  /** What to send to Busha from cNGN a swap bought, with Bitdrum's fee set aside. */
  splitFee(cngnUnits: bigint): { sendUnits: bigint; feeUnits: bigint };
  /** Where Busha's ID check stands. Null: Textile has no sender for this wallet. */
  identityState(): Promise<NairaIdentityState | null>;
  /** Busha's verification page, for the human's page only, or what to tell them if it can't be opened. */
  identityPage(): Promise<PageReply | string>;
  quote(input: NairaPayoutInput): Promise<NairaPayoutQuote>;
}

export interface PreparedSend {
  destination: ParsedDestination;
  amountSats: number;
  feeSats: number;
  /** Set for cross-chain payouts. */
  payout?: PayoutQuote;
  /** Lightning payment hash, known before sending: finds the payment if the send's outcome is lost. */
  paymentHash?: string;
  /** Backend-specific prepared request; only meaningful to the provider that made it. */
  handle: unknown;
}

/** How to find a payment whose send outcome was lost. */
export interface PaymentRef {
  idempotencyKey: string;
  /** SDK id recorded when the original send returned a pending result. */
  walletPaymentId?: string;
  paymentHash?: string;
  /** Unix seconds: only look at payments since then. */
  since?: number;
}

export type WalletPaymentStatus = "completed" | "pending" | "failed";

export interface SentPayment {
  walletPaymentId: string;
  status: WalletPaymentStatus;
  /** Actual principal of the source-wallet transfer in sats, before its transfer fee. */
  amountSats?: number;
  feeSats: number;
  /** Lightning preimage: proof that the recipient was paid. */
  preimage?: string;
  payout?: PayoutUpdate;
}

export interface WalletPaymentUpdate {
  walletPaymentId: string;
  status: WalletPaymentStatus;
  /** Actual principal of the source-wallet transfer in sats, before its transfer fee. */
  amountSats?: number;
  preimage?: string;
  feeSats?: number;
  payout?: PayoutUpdate;
}

export type FundingMethod = "lightning" | "onchain" | "spark" | "tron_usdt" | "evm_usdt" | "solana" | "stellar";

/** Money that came into the wallet from outside: a deposit, never a conversion between its own balances. */
export interface IncomingPayment {
  /** Unique and stable, e.g. "spark:<payment id>" or "evm:celo:<tx hash>:<log index>". */
  key: string;
  via: "lightning" | "spark" | "bitcoin" | "evm";
  /** EVM deposits: the chain, by Bitdrum name. */
  chain?: string;
  /** "sats", "USDB", or a token symbol. */
  asset: string;
  /** In `asset`'s whole units (sats for sats). */
  amount: number;
  /** What it was worth in dollars when it came in, or null when Bitdrum can't tell. */
  usd: number | null;
  /** Unix seconds. */
  at: number;
}

/** An on-chain deposit the wallet hasn't claimed into its balance yet. */
export interface PendingDeposit {
  txid: string;
  vout: number;
  amountSats: number;
  /** Enough confirmations to claim. */
  mature: boolean;
  /** Why automatic claiming didn't happen, in plain words. */
  problem?: string;
}

export interface DepositClaimQuote {
  amountSats: number;
  feeSats: number;
  /** What lands in the balance after the fee. */
  creditSats: number;
  confirmations: number;
  confirmationsRequired: number;
}

export interface FundingRequest {
  method: FundingMethod;
  /** Invoice, address or Spark address the payer should send to. */
  paymentRequest: string;
  feeSats: number;
  lightningAddress?: string;
  /** evm_usdt: the chains (Bitdrum names) the address takes USDT deposits on. */
  chains?: string[];
}

/**
 * The wallet backend behind the MCP tools. Breez SDK Spark in production,
 * an in-memory fake for tests and offline demos.
 */
export interface WalletProvider {
  readonly name: string;
  /** Swaps inside this wallet, when a swap venue is configured. */
  readonly swaps?: SwapApi;
  /** Payouts from cNGN to a Nigerian bank account, when enabled. */
  readonly nairaPayouts?: NairaPayoutApi;
  readonly usdtNairaPayouts?: UsdtNairaApi;
  /** Moves USDT between Celo and BNB Smart Chain, when enabled. */
  readonly bridges?: BridgeApi;
  /** The EVM USDT balance itself, when enabled: bills are paid straight from it. */
  readonly evm?: EvmUsdt;
  /** Swaps on Solana through Jupiter, checked against CoinGecko, when enabled. */
  readonly solana?: SolanaSwaps;
  /** The wallet's own Stellar address, when that layer is on. */
  readonly stellar?: StellarWallet;
  /** `ownBalances: false` skips the separate USDT balances (Tron, EVM chains), which each take network calls. */
  getBalance(opts?: { ownBalances?: boolean }): Promise<Balance>;
  /** USD per BTC. */
  btcUsdRate(): Promise<number>;
  parseDestination(input: string): Promise<ParsedDestination>;
  /** Chains and assets a cross-chain address can be paid on. */
  listPayoutRoutes(destination: ParsedDestination): Promise<PayoutRoute[]>;
  /** `payout` is required for cross-chain destinations. */
  prepareSend(destination: ParsedDestination, amountSats: number, memo?: string, payout?: PayoutTarget): Promise<PreparedSend>;
  /** Moves money. `idempotencyKey` must be stable across retries of the same payment: the wallet sends it at most once. */
  send(prepared: PreparedSend, idempotencyKey: string): Promise<SentPayment>;
  /** The payment sent under `ref`, if the wallet has any record of it. Throws if it can't tell. */
  findPayment(ref: PaymentRef): Promise<SentPayment | undefined>;
  receive(method: FundingMethod, amountSats?: number, description?: string): Promise<FundingRequest>;
  setStableBalance(enabled: boolean): Promise<void>;
  listDeposits(): Promise<PendingDeposit[]>;
  quoteDepositClaim(txid: string, vout: number): Promise<DepositClaimQuote>;
  /** Claims paying at most `maxFeeSats`. Returns whether it settled or was only submitted. */
  claimDeposit(txid: string, vout: number, maxFeeSats: number): Promise<"settled" | "submitted" | "deferred">;
  onPaymentUpdate(listener: (update: WalletPaymentUpdate) => void): void;
  /** Lightning, Spark and on-chain Bitcoin deposits since `since` (unix seconds), oldest first. Conversions to and from Bitcoin USD aren't deposits. */
  receivedSince?(since: number): Promise<IncomingPayment[]>;
  /** Public addresses this wallet's keys control, for its profile. Never a key. */
  publicAddresses?(): Promise<{ evm?: string; tron?: string; solana?: string; stellar?: string }>;
  close(): Promise<void>;
}
