import Database from "better-sqlite3";
import type { DestinationType, PayoutStatus, WalletPaymentStatus } from "../wallet/types.js";

export type Currency = "sats" | "usd";
export type QuoteStatus = "open" | "used" | "expired";
export type PaymentStatus =
  | "awaiting_confirmation"
  | "sending"
  | "pending"
  | "sent"
  | "failed"
  | "cancelled";

export interface PayeeRow {
  id: string;
  name: string;
  destination: string;
  dest_type: DestinationType;
  note: string | null;
  /** Cross-chain payees: where the stablecoin lands. */
  payout_chain: string | null;
  payout_asset: string | null;
  /**
   * When the human approved this payee to be paid without asking (up to the
   * auto-approve threshold). Null: every payment to it needs their approval.
   */
  approved_at: number | null;
  created_at: number;
}

/** Cross-chain payout estimate, in the destination asset's units. */
export interface QuotePayout {
  payout_chain: string | null;
  payout_asset: string | null;
  payout_provider: string | null;
  payout_estimated_out: number | null;
  payout_service_fee: number | null;
  payout_fee_asset: string | null;
}

export interface QuoteRow extends QuotePayout {
  id: string;
  payee_id: string | null;
  destination: string;
  dest_type: DestinationType;
  amount_sats: number;
  amount_usd: number | null;
  currency: Currency;
  fee_sats: number;
  btc_usd_rate: number | null;
  memo: string | null;
  /** On BNB Smart Chain without enough BNB: what Bitdrum sends (wei) and the USDT the wallet pays for it (18-decimal units). */
  gas_topup_wei?: string | null;
  gas_topup_units?: string | null;
  created_at: number;
  expires_at: number;
  status: QuoteStatus;
}

export interface PaymentRow {
  id: string;
  quote_id: string;
  status: PaymentStatus;
  approval: "auto" | "passkey" | "passphrase" | "elicitation" | "code" | null;
  wallet_payment_id: string | null;
  /** Source-wallet transfer status, independent of delivery on the destination chain. */
  source_status: WalletPaymentStatus | null;
  /** Actual source-wallet principal; a cross-chain provider's debit can exceed the quoted recipient principal. */
  source_amount_sats: number | null;
  preimage: string | null;
  fee_sats: number | null;
  error: string | null;
  payout_status: PayoutStatus | null;
  payout_tx_hash: string | null;
  payout_delivered: number | null;
  /** Network fee a payment from an own USDT balance actually paid, in 18-decimal units of its quote's fee asset. */
  payout_fee_paid: string | null;
  /** Lightning payment hash, saved before sending so a lost outcome can be found. */
  payment_hash: string | null;
  /** Bitdrum's BNB, and the wallet's USDT pay-back for it. */
  gas_topup_tx?: string | null;
  gas_payback_tx?: string | null;
  created_at: number;
  sent_at: number | null;
}

export type SwapStatus = "quoted" | "awaiting_approval" | "approving" | "swapping" | "completed" | "failed" | "expired";
export type SolanaSendStatus = "quoted" | "awaiting_approval" | "approving" | "sending" | "completed" | "failed" | "expired";

/** SOL or a token sent from the wallet's Solana address to someone else's. Amounts are base units as decimal strings. */
export interface SolanaSendRow {
  id: string;
  mint: string;
  symbol: string;
  decimals: number;
  /** 1: SOL itself. */
  native: number;
  units: string;
  to_address: string;
  /** A token's landing account: the recipient's associated token account. */
  to_account: string | null;
  /** 1: this wallet opens the recipient's account for the token, paying `rent_lamports`. */
  opens_account: number;
  rent_lamports: string;
  max_fee_lamports: string;
  status: SolanaSendStatus;
  approval: string | null;
  signature: string | null;
  last_valid_block_height: number | null;
  sent_units: string | null;
  fee_paid: string | null;
  rent_paid: string | null;
  error: string | null;
  created_at: number;
  expires_at: number;
  updated_at: number;
  finished_at: number | null;
}

/**
 * A Remesso payment: quoted, approved, then this wallet's createSchedule
 * (`creating`), the request's answer (`linking`), the allowance (`allowing`)
 * and runNow (`running`), then `paid`. One that can't be finished is
 * cancelled (`cancelling`) and ends `failed`. `active` and `approving` are
 * from before Remesso stopped sending payments itself: their schedules ran
 * on Remesso's executor.
 */
export type RemessoScheduleStatus = "quoted" | "awaiting_approval" | "approving" | "creating" | "linking" | "allowing" | "running" | "cancelling" | "paid" | "active" | "failed" | "expired";

export interface RemessoScheduleRow {
  id: string;
  recipient: string;
  token: string;
  /** Per payment, what leaves the wallet (USDT units). */
  amount_units: string;
  /** Per payment, what the recipient gets after Remesso's fee. */
  receive_units: string;
  fee_bps: number;
  interval_secs: number;
  runs: number;
  /** 0: the first payment is due as soon as the schedule exists. */
  first_run_at: number;
  total_units: string;
  /** What pays the two transactions' network fees: "native" (CELO) or "usdt". */
  fee_in: string;
  fee_asset: string;
  approve_max_fee: string;
  create_max_fee: string;
  run_max_fee: string | null;
  amount_usd: number;
  /** What it counts against the wallet's limits; null on rows from before it was kept. */
  amount_sats: number | null;
  status: RemessoScheduleStatus;
  approval: string | null;
  approve_tx: string | null;
  create_tx: string | null;
  run_tx: string | null;
  cancel_tx: string | null;
  /** The on-chain schedule id, once created. */
  schedule_id: string | null;
  /** The Remesso payment request this schedule answers, and how Remesso took the answer. */
  request_id: string | null;
  request_answer: string | null;
  /** A signed invoice paid through its request: its id (EIP-712 hash) and order. */
  invoice_id: string | null;
  order_id: string | null;
  /** Who asked, and why: the requester's own words. */
  requester: string | null;
  request_note: string | null;
  /** The schedule must expire before this (an invoice's expiry); null: no such limit. */
  expires_by: number | null;
  error: string | null;
  created_at: number;
  expires_at: number;
  updated_at: number;
  finished_at: number | null;
  /** Paid to an agent ID: that ID, the wallet the registry named for it when approved, and the payer's own ID. */
  to_agent_id?: string | null;
  agent_wallet?: string | null;
  from_agent_id?: string | null;
}

export type AgentIdStatus = "quoted" | "awaiting_approval" | "registering" | "registered" | "failed" | "expired";

/**
 * This wallet's ERC-8004 agent ID, from quote to registration. At most one
 * row per wallet may be registering or registered (a unique index), so an ID
 * is never minted twice for the same wallet.
 */
export interface AgentIdRow {
  id: string;
  /** The wallet's Celo address, lower case: the key the agent ID is kept under. */
  wallet: string;
  name: string;
  description: string | null;
  /** Token symbols it accepts, as JSON. */
  accepts: string;
  agent_uri: string;
  fee_in: string;
  fee_asset: string;
  max_fee: string;
  status: AgentIdStatus;
  approval: string | null;
  tx_hash: string | null;
  agent_id: string | null;
  error: string | null;
  created_at: number;
  expires_at: number;
  updated_at: number;
}

/** A payment proved to have come from one agent ID to another, kept so the same proof can't count twice. */
export interface AgentProofRow {
  event_id: string;
  tx_hash: string;
  from_agent_id: string | null;
  to_agent_id: string;
  amount_units: string;
  token: string;
  finality: string;
  block_number: number;
  created_at: number;
}

/** A Remesso payment request (or invoice) this wallet sent, asking to be paid. */
export interface RemessoAskRow {
  /** Remesso's request id. */
  id: string;
  kind: "request" | "invoice";
  payer: string;
  /** What this wallet should receive per payment, in USDT units. */
  amount_units: string;
  interval_secs: number | null;
  runs: number | null;
  link: string;
  /** The signed invoice, JSON, to give the payer. */
  invoice: string | null;
  created_at: number;
}

/** An x402 price paid from Celo USDT: quoted from the service's 402, approved, signed, then the request sent again. */
export type X402Status = "quoted" | "awaiting_approval" | "paying" | "paid" | "failed" | "expired";

export interface X402Row {
  id: string;
  url: string;
  method: string;
  body: string | null;
  version: number;
  /** The 402's chosen entry and resource, as JSON, echoed back in a v2 payment. */
  requirement: string;
  pay_to: string;
  amount_units: string;
  timeout_secs: number;
  description: string | null;
  amount_sats: number;
  amount_usd: number;
  status: X402Status;
  approval: string | null;
  /** The authorization's nonce: USDT's authorizationState says whether it was used. */
  nonce: string | null;
  valid_before: number | null;
  response_status: number | null;
  /** The service's answer, cut down as responseText does, so it can be read again later. */
  response_text: string | null;
  settlement_tx: string | null;
  error: string | null;
  created_at: number;
  expires_at: number;
  updated_at: number;
  finished_at: number | null;
}

/** A payout from USDT is `moving` it to BNB Smart Chain, then `swapping` it to cNGN, before it books. */
export type NairaPayoutStatus = "quoted" | "awaiting_approval" | "moving" | "swapping" | "booking" | "sending" | "processing" | "refund_pending" | "completed" | "refunded" | "cancelled" | "failed" | "expired";

/** A payout from cNGN to a bank. It records amounts and references, and deliberately has no bank fields. */
/** `due` until the bank is paid. `waived`: it was paid less than approved. `unpaid`: the wallet couldn't cover it. */
export type NairaFeeStatus = "due" | "sending" | "paid" | "waived" | "unpaid";

export interface NairaPayoutRow {
  /** On BNB Smart Chain without enough BNB: what Bitdrum sends (wei) and the USDT the wallet pays for it (18-decimal units). */
  gas_topup_wei?: string | null;
  gas_topup_units?: string | null;

  id: string;
  chain: string;
  /** cNGN base units. */
  send_units: string;
  min_kobo: string;
  /** Its value when quoted, counted against the spending limits. */
  amount_sats: number;
  /** 18-decimal units of the chain's gas coin. */
  max_fee: string;
  status: NairaPayoutStatus;
  approval: string | null;
  textile_id: string | null;
  target_kobo: string | null;
  deposit_tx: string | null;
  fee_paid: string | null;
  /** Bitdrum's own fee in cNGN base units, taken only after the bank is paid. "0" when there's none. */
  bitdrum_fee: string;
  bitdrum_fee_status: NairaFeeStatus | null;
  bitdrum_fee_tx: string | null;
  /** Who pays the bank. */
  provider: "busha" | "paycrest";
  /** What leaves the wallet, and its decimals. */
  asset: string;
  asset_decimals: number;
  /** Paycrest: what the wallet pays for the order, its fees included. */
  total_units: string | null;
  /** What pays the gas. Null: the chain's own coin. */
  gas_asset: string | null;
  /** Its dollar value when quoted, fees included. Null on payouts quoted before 24 November 2026. */
  amount_usd: number | null;
  error: string | null;
  created_at: number;
  expires_at: number;
  updated_at: number;
  /** From USDT: the network it leaves from (celo or bsc), and how much, in that USDT's base units. Null on a payout from cNGN. */
  source_chain?: string | null;
  source_units?: string | null;
  /** From USDT: the approved move, swap and price, as JSON. Amounts only. */
  route_plan?: string | null;
  /** From USDT: the move and the swap it ran, once each started. */
  bridge_id?: string | null;
  swap_id?: string | null;
  /** From USDT on BNB Smart Chain without enough BNB: Bitdrum's BNB transfer to the wallet, and the wallet's USDT pay-back for it. */
  gas_topup_tx?: string | null;
  gas_payback_tx?: string | null;
  /** When the bank was paid, for its receipt. Null until then. Bitdrum's fee may go out later. */
  finished_at?: number | null;
}

/**
 * A bill paid through FalconPay (airtime, data, TV or electricity): `paying`
 * while the USDT goes to Cracked Studios, `paid` once it has arrived,
 * `buying` while FalconPay is asked, `processing` while it delivers. A
 * purchase that fails after the USDT arrived is `refund_pending` until the
 * USDT is back.
 */
export type BillOrderStatus = "quoted" | "awaiting_approval" | "paying" | "paid" | "buying" | "processing" | "completed" | "refund_pending" | "refunded" | "failed" | "expired";

/** States an order can't leave. */
export const BILL_FINAL: readonly BillOrderStatus[] = ["completed", "refunded", "failed", "expired"];
/** FalconPay has the purchase, or none will be made: the account and phone numbers are dropped on reaching one of these. */
const BILL_DONE_WITH_ACCOUNT: readonly BillOrderStatus[] = [...BILL_FINAL, "processing", "refund_pending"];

export interface BillRow {
  id: string;
  /** On BNB Smart Chain without enough BNB: what Bitdrum sends (wei) and the USDT the wallet pays for it (18-decimal units). */
  gas_topup_wei?: string | null;
  gas_topup_units?: string | null;
  /** Bitdrum's BNB, and the wallet's USDT pay-back for it. */
  gas_topup_tx?: string | null;
  gas_payback_tx?: string | null;

  /** airtime, data, tv or electricity. */
  product: string;
  /** FalconPay's id for the provider, and the name shown for it. */
  service_id: string;
  provider_name: string;
  /** A data or TV plan's code, or an electricity meter's type (prepaid or postpaid), and the plan's name. */
  variation: string | null;
  plan_name: string | null;
  /** The phone, smartcard or meter number. Kept only until FalconPay has the purchase: null once it has, or the order has ended or is being refunded. */
  account: string | null;
  account_ending: string;
  /** TV and electricity: the customer's mobile number, which FalconPay requires. Kept as long as `account`. */
  contact_phone: string | null;
  /** The bill's face value. */
  naira_kobo: string;
  chain: string;
  /** USDT the wallet pays, in that chain's base units, and its decimals. */
  units: string;
  decimals: number;
  /** Naira per USDT the price was worked out at. */
  rate: string;
  /** Cracked Studios' bills wallet, which receives the USDT. */
  pay_to: string;
  /** This wallet's EVM address, which pays and gets any refund. */
  payer: string;
  /** 18-decimal units of `fee_asset`: the most the payment's network fee may cost. */
  max_fee: string;
  fee_asset: string;
  fee_in: string;
  /** Its value when quoted, counted against the spending limits. */
  amount_sats: number;
  amount_usd: number | null;
  status: BillOrderStatus;
  approval: string | null;
  pay_tx: string | null;
  fee_paid: string | null;
  /** FalconPay's own id for the purchase. */
  falcon_ref: string | null;
  debit_kobo: string | null;
  discount_kobo: string | null;
  /** Prepaid electricity: the token to enter on the meter, and its units (kWh). */
  token: string | null;
  energy: string | null;
  /** Purchase requests made, and when the next may go. */
  attempts: number;
  next_try_at: number | null;
  refund_tx: string | null;
  error: string | null;
  created_at: number;
  expires_at: number;
  updated_at: number;
  finished_at: number | null;
}

/** A swap inside this wallet. Token amounts are base units as decimal strings: they don't fit a double. */
export interface SwapRow {
  id: string;
  chain: string;
  sell_symbol: string;
  buy_symbol: string;
  sell_units: string;
  quoted_buy_units: string;
  min_buy_units: string;
  textile_fee_units: string;
  /** 18-decimal units of `fee_asset`. */
  max_fee: string;
  fee_asset: string;
  fee_in: string;
  status: SwapStatus;
  approval: string | null;
  rfq_id: string | null;
  approve_tx: string | null;
  swap_tx: string | null;
  sold_units: string | null;
  bought_units: string | null;
  fee_paid: string | null;
  error: string | null;
  created_at: number;
  expires_at: number;
  updated_at: number;
  /** "textile" or "uniswap". Older rows are Textile's. */
  venue?: string;
  /** Uniswap only: the packed route the human approved. */
  route?: string | null;
  /** On BNB Smart Chain without enough BNB: what Bitdrum sends (wei), the USDT the wallet pays for it first (18-decimal units), and both transactions. */
  gas_topup_wei?: string | null;
  gas_topup_units?: string | null;
  gas_topup_tx?: string | null;
  gas_payback_tx?: string | null;
  /** When it completed, for its receipt. Null until then. */
  finished_at?: number | null;
}

/**
 * A swap on Solana through Jupiter. Amounts are base units as decimal
 * strings; SOL amounts and fees are lamports. `check` is the bought token's
 * check as the human saw it, as JSON.
 */
export interface SolanaSwapRow {
  id: string;
  sell_mint: string;
  sell_symbol: string;
  sell_decimals: number;
  buy_mint: string;
  buy_symbol: string;
  buy_decimals: number;
  sell_units: string;
  quoted_buy_units: string;
  min_buy_units: string;
  market_buy_units: string;
  venues: string;
  max_fee_lamports: string;
  rent_lamports: string;
  check_json: string | null;
  status: SwapStatus;
  approval: string | null;
  signature: string | null;
  last_valid_block_height: number | null;
  sold_units: string | null;
  bought_units: string | null;
  fee_paid: string | null;
  rent_paid: string | null;
  error: string | null;
  created_at: number;
  expires_at: number;
  updated_at: number;
  finished_at: number | null;
}

export type BridgeStatus = "quoted" | "awaiting_approval" | "starting" | "sending" | "bridging" | "completed" | "refund_pending" | "refunded" | "stuck" | "failed" | "expired";

/** A move of this wallet's own USDT between networks, through Layerswap. Amounts are base units as decimal strings. */
export interface BridgeRow {
  id: string;
  /** From BNB Smart Chain without enough BNB: what Bitdrum sends there first (wei), the USDT the wallet pays for it, and both transactions. */
  src_gas_wei?: string | null;
  src_gas_units?: string | null;
  src_gas_tx?: string | null;
  src_gas_payback_tx?: string | null;
  from_chain: string;
  to_chain: string;
  /** Base units of `from_chain`'s USDT. */
  send_units: string;
  /** Base units of `to_chain`'s USDT. */
  quoted_receive_units: string;
  min_receive_units: string;
  /** Layerswap's fee, in base units of `from_chain`'s USDT. */
  layerswap_fee_units: string;
  /** 1: part of the amount buys `to_chain`'s gas coin. */
  refuel: number;
  /** 18-decimal units of `to_chain`'s gas coin. */
  refuel_units: string | null;
  /** What that costs, in base units of `from_chain`'s USDT. */
  refuel_cost_units: string | null;
  /** SOL bought for fees on Solana: its dollar value at CoinGecko's price when quoted. */
  refuel_worth_usd?: number | null;
  /** Where it arrives when that isn't this same address: the wallet's own Solana address. */
  to_address?: string | null;
  /** 18-decimal units of the fee asset. */
  max_fee: string;
  fee_in: string;
  status: BridgeStatus;
  approval: string | null;
  layerswap_id: string | null;
  deposit_tx: string | null;
  output_tx: string | null;
  refuel_tx: string | null;
  refund_tx: string | null;
  received_units: string | null;
  refunded_units: string | null;
  fee_paid: string | null;
  /** From Stellar: what the wallet pays back Bitdrum's sponsor account (XLM it spent, in USDC base units), paid once the deposit lands. */
  service_fee_units?: string | null;
  /** 1: that includes the reserve the sponsor locked to open the address. */
  service_fee_opening?: number | null;
  service_fee_tx?: string | null;
  /** From Stellar: Bitdrum's fee, the part of service_fee_units that isn't paying the sponsor back. */
  bitdrum_fee_units?: string | null;
  /** From Stellar to BNB Smart Chain: the BNB (wei) Bitdrum sends for the payout's fees, and its price in USDC base units, part of service_fee_units. */
  gas_topup_wei?: string | null;
  gas_topup_units?: string | null;
  gas_topup_tx?: string | null;
  error: string | null;
  created_at: number;
  expires_at: number;
  updated_at: number;
  /** When it completed, for its receipt. Null until then. */
  finished_at?: number | null;
}

export interface LimitsRow {
  per_tx_sats: number;
  daily_sats: number;
  require_confirm_above_sats: number;
}

/**
 * Where a new wallet starts: about $1,000 per payment and per 24 hours at
 * November 2026's Bitcoin price, with room for a small dip. Every payment still
 * asks the human. A wallet that already exists keeps its limits, because
 * raising them takes its owner's passkey.
 */
/** A wallet's public addresses: all a self-custodial wallet's server knows of its keys. */
export interface WalletProfile {
  evmAddress: string;
  tronAddress?: string;
  sparkAddress?: string;
  bitcoinAddress?: string;
  /** Who reported them: the server, from a wallet it opened, or the owner's page, with key proofs. */
  source: "server" | "page";
  updatedAt: number;
}

export const DEFAULT_LIMITS: LimitsRow = { per_tx_sats: 1_700_000, daily_sats: 1_700_000, require_confirm_above_sats: 0 };

/**
 * Hard ceilings no approval can lift: 0.1 BTC per payment and per day, and
 * at most 100,000 sats per payment without asking. One careless approval
 * of absurd numbers must not remove every limit.
 */
export const LIMIT_CAPS: LimitsRow = { per_tx_sats: 10_000_000, daily_sats: 10_000_000, require_confirm_above_sats: 100_000 };

/** A USDT amount in millionths, rounded up, so dust on an 18-decimal chain can't slip under a cap. */
export function microUsdt(units: bigint, decimals: number): bigint {
  const scale = 10n ** BigInt(Math.max(decimals - 6, 0));
  return (units + scale - 1n) / scale;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS payees (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  destination TEXT NOT NULL,
  dest_type   TEXT NOT NULL,
  note        TEXT,
  payout_chain TEXT,
  payout_asset TEXT,
  approved_at INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS quotes (
  id           TEXT PRIMARY KEY,
  payee_id     TEXT REFERENCES payees(id),
  destination  TEXT NOT NULL,
  dest_type    TEXT NOT NULL,
  amount_sats  INTEGER NOT NULL,
  amount_usd   REAL,
  currency     TEXT NOT NULL,
  fee_sats     INTEGER NOT NULL,
  btc_usd_rate REAL,
  memo         TEXT,
  payout_chain         TEXT,
  payout_asset         TEXT,
  payout_provider      TEXT,
  payout_estimated_out REAL,
  payout_service_fee   REAL,
  payout_fee_asset     TEXT,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  status       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS payments (
  id                TEXT PRIMARY KEY,
  quote_id          TEXT NOT NULL UNIQUE REFERENCES quotes(id),
  status            TEXT NOT NULL,
  approval          TEXT,
  wallet_payment_id TEXT,
  source_status     TEXT,
  source_amount_sats INTEGER,
  preimage          TEXT,
  fee_sats          INTEGER,
  error             TEXT,
  payout_status     TEXT,
  payout_tx_hash    TEXT,
  payout_delivered  REAL,
  payout_fee_paid   TEXT,
  payment_hash      TEXT,
  created_at        INTEGER NOT NULL,
  sent_at           INTEGER
);
CREATE INDEX IF NOT EXISTS payments_wallet_id ON payments(wallet_payment_id);
CREATE TABLE IF NOT EXISTS limits (
  id                         INTEGER PRIMARY KEY CHECK (id = 1),
  per_tx_sats                INTEGER NOT NULL,
  daily_sats                 INTEGER NOT NULL,
  require_confirm_above_sats INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tool       TEXT NOT NULL,
  args_json  TEXT NOT NULL,
  ok         INTEGER NOT NULL,
  result     TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tool_calls (
  created_at_ms INTEGER NOT NULL,
  costly        INTEGER NOT NULL CHECK (costly IN (0, 1))
);
CREATE INDEX IF NOT EXISTS tool_calls_created_at ON tool_calls(created_at_ms);
CREATE TABLE IF NOT EXISTS swaps (
  id                TEXT PRIMARY KEY,
  chain             TEXT NOT NULL,
  sell_symbol       TEXT NOT NULL,
  buy_symbol        TEXT NOT NULL,
  sell_units        TEXT NOT NULL,
  quoted_buy_units  TEXT NOT NULL,
  min_buy_units     TEXT NOT NULL,
  textile_fee_units TEXT NOT NULL,
  max_fee           TEXT NOT NULL,
  fee_asset         TEXT NOT NULL,
  fee_in            TEXT NOT NULL,
  status            TEXT NOT NULL,
  approval          TEXT,
  rfq_id            TEXT,
  approve_tx        TEXT,
  swap_tx           TEXT,
  sold_units        TEXT,
  bought_units      TEXT,
  fee_paid          TEXT,
  error             TEXT,
  created_at        INTEGER NOT NULL,
  expires_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  venue             TEXT NOT NULL DEFAULT 'textile',
  route             TEXT,
  finished_at       INTEGER
);
CREATE INDEX IF NOT EXISTS swaps_status ON swaps(status);
CREATE TABLE IF NOT EXISTS solana_swaps (
  id                      TEXT PRIMARY KEY,
  sell_mint               TEXT NOT NULL,
  sell_symbol             TEXT NOT NULL,
  sell_decimals           INTEGER NOT NULL,
  buy_mint                TEXT NOT NULL,
  buy_symbol              TEXT NOT NULL,
  buy_decimals            INTEGER NOT NULL,
  sell_units              TEXT NOT NULL,
  quoted_buy_units        TEXT NOT NULL,
  min_buy_units           TEXT NOT NULL,
  market_buy_units        TEXT NOT NULL,
  venues                  TEXT NOT NULL,
  max_fee_lamports        TEXT NOT NULL,
  rent_lamports           TEXT NOT NULL,
  check_json              TEXT,
  status                  TEXT NOT NULL,
  approval                TEXT,
  signature               TEXT,
  last_valid_block_height INTEGER,
  sold_units              TEXT,
  bought_units            TEXT,
  fee_paid                TEXT,
  rent_paid               TEXT,
  error                   TEXT,
  created_at              INTEGER NOT NULL,
  expires_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL,
  finished_at             INTEGER
);
CREATE INDEX IF NOT EXISTS solana_swaps_status ON solana_swaps(status);
CREATE TABLE IF NOT EXISTS solana_sends (
  id                      TEXT PRIMARY KEY,
  mint                    TEXT NOT NULL,
  symbol                  TEXT NOT NULL,
  decimals                INTEGER NOT NULL,
  native                  INTEGER NOT NULL,
  units                   TEXT NOT NULL,
  to_address              TEXT NOT NULL,
  to_account              TEXT,
  opens_account           INTEGER NOT NULL,
  rent_lamports           TEXT NOT NULL,
  max_fee_lamports        TEXT NOT NULL,
  status                  TEXT NOT NULL,
  approval                TEXT,
  signature               TEXT,
  last_valid_block_height INTEGER,
  sent_units              TEXT,
  fee_paid                TEXT,
  rent_paid               TEXT,
  error                   TEXT,
  created_at              INTEGER NOT NULL,
  expires_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL,
  finished_at             INTEGER
);
CREATE INDEX IF NOT EXISTS solana_sends_status ON solana_sends(status);
CREATE TABLE IF NOT EXISTS remesso_schedules (
  id              TEXT PRIMARY KEY,
  recipient       TEXT NOT NULL,
  token           TEXT NOT NULL,
  amount_units    TEXT NOT NULL,
  receive_units   TEXT NOT NULL,
  fee_bps         INTEGER NOT NULL,
  interval_secs   INTEGER NOT NULL,
  runs            INTEGER NOT NULL,
  first_run_at    INTEGER NOT NULL,
  total_units     TEXT NOT NULL,
  fee_in          TEXT NOT NULL,
  fee_asset       TEXT NOT NULL,
  approve_max_fee TEXT NOT NULL,
  create_max_fee  TEXT NOT NULL,
  run_max_fee     TEXT,
  amount_usd      REAL NOT NULL,
  amount_sats     INTEGER,
  status          TEXT NOT NULL,
  approval        TEXT,
  approve_tx      TEXT,
  create_tx       TEXT,
  run_tx          TEXT,
  cancel_tx       TEXT,
  schedule_id     TEXT,
  request_id      TEXT,
  request_answer  TEXT,
  invoice_id      TEXT,
  order_id        TEXT,
  requester       TEXT,
  request_note    TEXT,
  expires_by      INTEGER,
  error           TEXT,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  finished_at     INTEGER
);
CREATE INDEX IF NOT EXISTS remesso_schedules_status ON remesso_schedules(status);
CREATE TABLE IF NOT EXISTS remesso_asks (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  payer         TEXT NOT NULL,
  amount_units  TEXT NOT NULL,
  interval_secs INTEGER,
  runs          INTEGER,
  link          TEXT NOT NULL,
  invoice       TEXT,
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_ids (
  id          TEXT PRIMARY KEY,
  wallet      TEXT NOT NULL,
  name        TEXT NOT NULL,
  description TEXT,
  accepts     TEXT NOT NULL,
  agent_uri   TEXT NOT NULL,
  fee_in      TEXT NOT NULL,
  fee_asset   TEXT NOT NULL,
  max_fee     TEXT NOT NULL,
  status      TEXT NOT NULL,
  approval    TEXT,
  tx_hash     TEXT,
  agent_id    TEXT,
  error       TEXT,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_ids_one_per_wallet ON agent_ids(wallet) WHERE status IN ('registering', 'registered');
CREATE TABLE IF NOT EXISTS agent_proofs (
  event_id      TEXT PRIMARY KEY,
  tx_hash       TEXT NOT NULL,
  from_agent_id TEXT,
  to_agent_id   TEXT NOT NULL,
  amount_units  TEXT NOT NULL,
  token         TEXT NOT NULL,
  finality      TEXT NOT NULL,
  block_number  INTEGER NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS x402_payments (
  id              TEXT PRIMARY KEY,
  url             TEXT NOT NULL,
  method          TEXT NOT NULL,
  body            TEXT,
  version         INTEGER NOT NULL,
  requirement     TEXT NOT NULL,
  pay_to          TEXT NOT NULL,
  amount_units    TEXT NOT NULL,
  timeout_secs    INTEGER NOT NULL,
  description     TEXT,
  amount_sats     INTEGER NOT NULL,
  amount_usd      REAL NOT NULL,
  status          TEXT NOT NULL,
  approval        TEXT,
  nonce           TEXT,
  valid_before    INTEGER,
  response_status INTEGER,
  response_text   TEXT,
  settlement_tx   TEXT,
  error           TEXT,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  finished_at     INTEGER
);
CREATE TABLE IF NOT EXISTS bridges (
  id                   TEXT PRIMARY KEY,
  from_chain           TEXT NOT NULL,
  to_chain             TEXT NOT NULL,
  send_units           TEXT NOT NULL,
  quoted_receive_units TEXT NOT NULL,
  min_receive_units    TEXT NOT NULL,
  layerswap_fee_units  TEXT NOT NULL,
  refuel               INTEGER NOT NULL,
  refuel_units         TEXT,
  refuel_cost_units    TEXT,
  refuel_worth_usd     REAL,
  to_address           TEXT,
  max_fee              TEXT NOT NULL,
  fee_in               TEXT NOT NULL,
  status               TEXT NOT NULL,
  approval             TEXT,
  layerswap_id         TEXT,
  deposit_tx           TEXT,
  output_tx            TEXT,
  refuel_tx            TEXT,
  refund_tx            TEXT,
  received_units       TEXT,
  refunded_units       TEXT,
  fee_paid             TEXT,
  error                TEXT,
  created_at           INTEGER NOT NULL,
  expires_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  finished_at          INTEGER,
  service_fee_units    TEXT,
  service_fee_opening  INTEGER,
  service_fee_tx       TEXT,
  bitdrum_fee_units    TEXT,
  gas_topup_wei        TEXT,
  gas_topup_units      TEXT,
  gas_topup_tx         TEXT
);
CREATE INDEX IF NOT EXISTS bridges_status ON bridges(status);

-- Amounts, status and references only. Bank details are never written here.
CREATE TABLE IF NOT EXISTS naira_payouts (
  id           TEXT PRIMARY KEY,
  chain        TEXT NOT NULL,
  send_units   TEXT NOT NULL,
  min_kobo     TEXT NOT NULL,
  amount_sats  INTEGER NOT NULL,
  max_fee      TEXT NOT NULL,
  status       TEXT NOT NULL,
  approval     TEXT,
  textile_id   TEXT,
  target_kobo  TEXT,
  deposit_tx   TEXT,
  fee_paid     TEXT,
  bitdrum_fee  TEXT NOT NULL DEFAULT '0',
  bitdrum_fee_status TEXT,
  bitdrum_fee_tx TEXT,
  provider     TEXT NOT NULL DEFAULT 'busha',
  asset        TEXT NOT NULL DEFAULT 'cNGN',
  asset_decimals INTEGER NOT NULL DEFAULT 6,
  total_units  TEXT,
  gas_asset    TEXT,
  amount_usd   REAL,
  error        TEXT,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  finished_at  INTEGER
);
CREATE INDEX IF NOT EXISTS naira_payouts_status ON naira_payouts(status);
-- Account and phone numbers stay only until FalconPay has the purchase; after that just the account's last four digits.
CREATE TABLE IF NOT EXISTS bill_orders (
  id            TEXT PRIMARY KEY,
  product       TEXT NOT NULL,
  service_id    TEXT NOT NULL,
  provider_name TEXT NOT NULL,
  variation     TEXT,
  plan_name     TEXT,
  account       TEXT,
  account_ending TEXT NOT NULL,
  contact_phone TEXT,
  naira_kobo    TEXT NOT NULL,
  chain         TEXT NOT NULL,
  units         TEXT NOT NULL,
  decimals      INTEGER NOT NULL,
  rate          TEXT NOT NULL,
  pay_to        TEXT NOT NULL,
  payer         TEXT NOT NULL,
  max_fee       TEXT NOT NULL,
  fee_asset     TEXT NOT NULL,
  fee_in        TEXT NOT NULL,
  amount_sats   INTEGER NOT NULL,
  amount_usd    REAL,
  status        TEXT NOT NULL,
  approval      TEXT,
  pay_tx        TEXT,
  fee_paid      TEXT,
  falcon_ref    TEXT,
  debit_kobo    TEXT,
  discount_kobo TEXT,
  token         TEXT,
  energy        TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_try_at   INTEGER,
  refund_tx     TEXT,
  error         TEXT,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  finished_at   INTEGER
);
CREATE INDEX IF NOT EXISTS bill_orders_status ON bill_orders(status);
-- Public addresses only: what a self-custodial wallet's server may know of it.
CREATE TABLE IF NOT EXISTS wallet_profile (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  evm_address  TEXT NOT NULL,
  tron_address TEXT,
  spark_address TEXT,
  bitcoin_address TEXT,
  source       TEXT NOT NULL,
  updated_at   INTEGER NOT NULL
);
`;

export const now = (): number => Math.floor(Date.now() / 1000);

/** A swap, move or payout's finish time is set by the update that first completes it, and never changed after. */
const finishing = (fields: { status?: string }) => (fields.status === "completed" ? ["finished_at = COALESCE(finished_at, @updated_at)"] : []);

/** Audit rows kept per wallet. */
const AUDIT_ROWS = 20_000;

/** Thin repository over SQLite. All timestamps are unix seconds. */
export class Store {
  readonly db: Database.Database;

  constructor(file: string) {
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA);
    // Payees saved before approvals existed start unapproved.
    const nairaColumns = this.db.prepare("PRAGMA table_info(naira_payouts)").all() as Array<{ name: string }>;
    for (const [name, type] of [
      ["bitdrum_fee", "TEXT NOT NULL DEFAULT '0'"],
      ["bitdrum_fee_status", "TEXT"],
      ["bitdrum_fee_tx", "TEXT"],
      ["provider", "TEXT NOT NULL DEFAULT 'busha'"],
      ["asset", "TEXT NOT NULL DEFAULT 'cNGN'"],
      ["asset_decimals", "INTEGER NOT NULL DEFAULT 6"],
      ["total_units", "TEXT"],
      ["gas_asset", "TEXT"],
      ["amount_usd", "REAL"],
      ["source_chain", "TEXT"],
      ["source_units", "TEXT"],
      ["route_plan", "TEXT"],
      ["bridge_id", "TEXT"],
      ["swap_id", "TEXT"],
      ["gas_topup_tx", "TEXT"],
      ["gas_payback_tx", "TEXT"],
    ] as const) {
      if (!nairaColumns.some((c) => c.name === name)) this.db.exec(`ALTER TABLE naira_payouts ADD COLUMN ${name} ${type}`);
    }
    const x402Columns = this.db.prepare("PRAGMA table_info(x402_payments)").all() as Array<{ name: string }>;
    if (!x402Columns.some((c) => c.name === "response_text")) this.db.exec("ALTER TABLE x402_payments ADD COLUMN response_text TEXT");
    const remessoColumns = this.db.prepare("PRAGMA table_info(remesso_schedules)").all() as Array<{ name: string }>;
    for (const [name, type] of [["run_max_fee", "TEXT"], ["amount_sats", "INTEGER"], ["run_tx", "TEXT"], ["cancel_tx", "TEXT"], ["to_agent_id", "TEXT"], ["agent_wallet", "TEXT"], ["from_agent_id", "TEXT"]] as const) {
      if (!remessoColumns.some((c) => c.name === name)) this.db.exec(`ALTER TABLE remesso_schedules ADD COLUMN ${name} ${type}`);
    }
    const payeeColumns = this.db.prepare("PRAGMA table_info(payees)").all() as Array<{ name: string }>;
    if (!payeeColumns.some((c) => c.name === "approved_at")) this.db.exec("ALTER TABLE payees ADD COLUMN approved_at INTEGER");
    const paymentColumns = this.db.prepare("PRAGMA table_info(payments)").all() as Array<{ name: string }>;
    if (!paymentColumns.some((c) => c.name === "payment_hash")) this.db.exec("ALTER TABLE payments ADD COLUMN payment_hash TEXT");
    if (!paymentColumns.some((c) => c.name === "payout_fee_paid")) this.db.exec("ALTER TABLE payments ADD COLUMN payout_fee_paid TEXT");
    if (!paymentColumns.some((c) => c.name === "source_status")) {
      this.db.transaction(() => {
        this.db.exec("ALTER TABLE payments ADD COLUMN source_status TEXT");
        // Older rows conflated a failed destination-chain payout with a
        // failed source transfer. Keep every possibly submitted source debit
        // reserved; only the wallet's explicit refund can return principal.
        this.db.exec(`UPDATE payments SET source_status = CASE
          WHEN status = 'sent' THEN 'completed'
          WHEN status IN ('sending', 'pending') THEN 'pending'
          WHEN status = 'failed' AND quote_id IN (SELECT id FROM quotes WHERE dest_type = 'crosschain_address')
            AND (sent_at IS NOT NULL OR wallet_payment_id IS NOT NULL OR payout_status IS NOT NULL) THEN 'completed'
          ELSE NULL END`);
      })();
    }
    if (!paymentColumns.some((c) => c.name === "source_amount_sats")) {
      this.db.transaction(() => {
        this.db.exec("ALTER TABLE payments ADD COLUMN source_amount_sats INTEGER");
        // Earlier adapters discarded the provider's actual source principal
        // and could overwrite its fees with just the Spark transfer fee.
        // Reserve the approved fee ceiling until the SDK supplies the amount.
        this.db.exec(`UPDATE payments SET fee_sats = MAX(COALESCE(fee_sats, 0),
          (SELECT fee_sats + MAX(5, (fee_sats + 9) / 10) FROM quotes WHERE id = payments.quote_id))
          WHERE quote_id IN (SELECT id FROM quotes WHERE dest_type = 'crosschain_address')
            AND (source_status IN ('pending', 'completed') OR status IN ('sending', 'pending', 'sent'))`);
      })();
    }
    const limitColumns = this.db.prepare("PRAGMA table_info(limits)").all() as Array<{ name: string }>;
    if (!limitColumns.some((c) => c.name === "revision")) this.db.exec("ALTER TABLE limits ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
    // Swaps made before the Uniswap fallback all went through Textile.
    const swapColumns = this.db.prepare("PRAGMA table_info(swaps)").all() as Array<{ name: string }>;
    if (!swapColumns.some((c) => c.name === "venue")) this.db.exec("ALTER TABLE swaps ADD COLUMN venue TEXT NOT NULL DEFAULT 'textile'");
    if (!swapColumns.some((c) => c.name === "route")) this.db.exec("ALTER TABLE swaps ADD COLUMN route TEXT");
    for (const name of ["gas_topup_wei", "gas_topup_units", "gas_topup_tx", "gas_payback_tx"]) {
      if (!swapColumns.some((c) => c.name === name)) this.db.exec(`ALTER TABLE swaps ADD COLUMN ${name} TEXT`);
    }
    const bridgeColumns = this.db.prepare("PRAGMA table_info(bridges)").all() as Array<{ name: string }>;
    if (!bridgeColumns.some((c) => c.name === "refuel_worth_usd")) this.db.exec("ALTER TABLE bridges ADD COLUMN refuel_worth_usd REAL");
    if (!bridgeColumns.some((c) => c.name === "to_address")) this.db.exec("ALTER TABLE bridges ADD COLUMN to_address TEXT");
    for (const [name, type] of [["service_fee_units", "TEXT"], ["service_fee_opening", "INTEGER"], ["service_fee_tx", "TEXT"], ["bitdrum_fee_units", "TEXT"], ["gas_topup_wei", "TEXT"], ["gas_topup_units", "TEXT"], ["gas_topup_tx", "TEXT"]] as const) {
      if (!bridgeColumns.some((c) => c.name === name)) this.db.exec(`ALTER TABLE bridges ADD COLUMN ${name} ${type}`);
    }
    // A receipt's finish time, set when a row first completes. Rows that completed before it existed take their last update.
    for (const table of ["swaps", "bridges", "naira_payouts"] as const) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (columns.some((c) => c.name === "finished_at")) continue;
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN finished_at INTEGER`);
      this.db.exec(`UPDATE ${table} SET finished_at = updated_at WHERE status = 'completed'`);
    }
    // Until 2026-11-25 the Paycrest tools' answers, and the bank named to compare_naira_routes, reached the audit log. Scrub what's left of them.
    this.db.exec(`UPDATE audit_log SET result = '(withheld)'
      WHERE ok = 1 AND result <> '(withheld)' AND tool IN ('find_usdt_naira_bank', 'compare_naira_routes', 'quote_usdt_naira_payout')`);
    this.db.exec(`UPDATE audit_log SET args_json = json_set(args_json, '$.bank', '***')
      WHERE args_json LIKE '%"bank"%' AND json_valid(args_json) AND json_type(args_json, '$.bank') = 'text' AND json_extract(args_json, '$.bank') <> '***'`);
    // Airtime orders from before bills: the same orders, in the table every bill now uses.
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'airtime_orders'").get()) {
      this.db.transaction(() => {
        this.db.exec(`INSERT OR IGNORE INTO bill_orders (id, product, service_id, provider_name, variation, plan_name, account, account_ending, contact_phone, naira_kobo, chain, units, decimals, rate,
            pay_to, payer, max_fee, fee_asset, fee_in, amount_sats, amount_usd, status, approval, pay_tx, fee_paid, falcon_ref, debit_kobo, discount_kobo, token, energy,
            attempts, next_try_at, refund_tx, error, created_at, expires_at, updated_at, finished_at)
          SELECT id, 'airtime', service_id, CASE network WHEN 'mtn' THEN 'MTN' WHEN 'airtel' THEN 'Airtel' WHEN 'glo' THEN 'Glo' ELSE network END, NULL, NULL, phone, phone_ending, NULL, naira_kobo, chain, units, decimals, rate,
            pay_to, payer, max_fee, fee_asset, fee_in, amount_sats, amount_usd, status, approval, pay_tx, fee_paid, falcon_ref, debit_kobo, discount_kobo, NULL, NULL,
            attempts, next_try_at, refund_tx, error, created_at, expires_at, updated_at, finished_at FROM airtime_orders`);
        this.db.exec("DROP TABLE airtime_orders");
      })();
    }
    // BNB Bitdrum sends on BNB Smart Chain, and its pay-back.
    for (const [table, names] of [
      ["quotes", ["gas_topup_wei", "gas_topup_units"]],
      ["payments", ["gas_topup_tx", "gas_payback_tx"]],
      ["bill_orders", ["gas_topup_wei", "gas_topup_units", "gas_topup_tx", "gas_payback_tx"]],
      ["naira_payouts", ["gas_topup_wei", "gas_topup_units"]],
      ["bridges", ["src_gas_wei", "src_gas_units", "src_gas_tx", "src_gas_payback_tx"]],
    ] as const) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      for (const name of names) if (!columns.some((c) => c.name === name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`);
    }
    this.db
      .prepare("INSERT OR IGNORE INTO limits (id, per_tx_sats, daily_sats, require_confirm_above_sats) VALUES (1, ?, ?, ?)")
      .run(DEFAULT_LIMITS.per_tx_sats, DEFAULT_LIMITS.daily_sats, DEFAULT_LIMITS.require_confirm_above_sats);
    this.prune();
  }

  /** The wallet's public addresses, if any session has recorded them. */
  walletProfile(): WalletProfile | undefined {
    const r = this.db.prepare("SELECT evm_address, tron_address, spark_address, bitcoin_address, source, updated_at FROM wallet_profile WHERE id = 1").get() as
      | { evm_address: string; tron_address: string | null; spark_address: string | null; bitcoin_address: string | null; source: WalletProfile["source"]; updated_at: number }
      | undefined;
    if (!r) return undefined;
    return {
      evmAddress: r.evm_address,
      ...(r.tron_address ? { tronAddress: r.tron_address } : {}),
      ...(r.spark_address ? { sparkAddress: r.spark_address } : {}),
      ...(r.bitcoin_address ? { bitcoinAddress: r.bitcoin_address } : {}),
      source: r.source,
      updatedAt: r.updated_at,
    };
  }

  /** Records public addresses. Fields left out keep what was recorded before. */
  saveWalletProfile(p: Omit<WalletProfile, "updatedAt">): void {
    const prev = this.walletProfile();
    this.db
      .prepare(
        `INSERT INTO wallet_profile (id, evm_address, tron_address, spark_address, bitcoin_address, source, updated_at) VALUES (1, @evm, @tron, @spark, @btc, @source, @at)
         ON CONFLICT(id) DO UPDATE SET evm_address = @evm, tron_address = @tron, spark_address = @spark, bitcoin_address = @btc, source = @source, updated_at = @at`,
      )
      .run({
        evm: p.evmAddress,
        tron: p.tronAddress ?? prev?.tronAddress ?? null,
        spark: p.sparkAddress ?? prev?.sparkAddress ?? null,
        btc: p.bitcoinAddress ?? prev?.bitcoinAddress ?? null,
        source: p.source,
        at: now(),
      });
  }

  /**
   * Keeps the database bounded (audit M7): quotes nobody paid go after a
   * week, and the audit log keeps its newest rows.
   */
  prune(): void {
    this.db.prepare("DELETE FROM quotes WHERE status != 'used' AND created_at < ? AND id NOT IN (SELECT quote_id FROM payments)").run(now() - 7 * 86_400);
    this.db.prepare("DELETE FROM audit_log WHERE id <= (SELECT MAX(id) FROM audit_log) - ?").run(AUDIT_ROWS);
    this.db.prepare("DELETE FROM swaps WHERE status IN ('quoted', 'expired') AND created_at < ?").run(now() - 7 * 86_400);
    this.db.prepare("DELETE FROM bridges WHERE status IN ('quoted', 'expired') AND created_at < ?").run(now() - 7 * 86_400);
    this.db.prepare("DELETE FROM bill_orders WHERE status IN ('quoted', 'expired') AND created_at < ?").run(now() - 7 * 86_400);
  }

  close(): void {
    this.db.close();
  }

  // payees

  insertPayee(p: PayeeRow): void {
    this.db
      .prepare(
        "INSERT INTO payees (id, name, destination, dest_type, note, payout_chain, payout_asset, approved_at, created_at) VALUES (@id, @name, @destination, @dest_type, @note, @payout_chain, @payout_asset, @approved_at, @created_at)",
      )
      .run(p);
  }

  approvePayees(ids: string[], at: number): void {
    const stmt = this.db.prepare("UPDATE payees SET approved_at = ? WHERE id = ? AND approved_at IS NULL");
    this.db.transaction(() => ids.forEach((id) => stmt.run(at, id)))();
  }

  getPayee(id: string): PayeeRow | undefined {
    return this.db.prepare("SELECT * FROM payees WHERE id = ?").get(id) as PayeeRow | undefined;
  }

  findPayeeByName(name: string): PayeeRow | undefined {
    return this.db.prepare("SELECT * FROM payees WHERE name = ?").get(name) as PayeeRow | undefined;
  }

  findPayeeByDestination(destination: string): PayeeRow | undefined {
    return this.db.prepare("SELECT * FROM payees WHERE destination = ?").get(destination) as PayeeRow | undefined;
  }

  listPayees(): PayeeRow[] {
    return this.db.prepare("SELECT * FROM payees ORDER BY name").all() as PayeeRow[];
  }

  deletePayee(id: string): boolean {
    this.db.prepare("UPDATE quotes SET payee_id = NULL WHERE payee_id = ?").run(id);
    return this.db.prepare("DELETE FROM payees WHERE id = ?").run(id).changes > 0;
  }

  // swaps

  insertSwap(s: SwapRow): void {
    const keys = Object.keys(s);
    this.db.prepare(`INSERT INTO swaps (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`).run(s);
  }

  getSwap(id: string): SwapRow | undefined {
    return this.db.prepare("SELECT * FROM swaps WHERE id = ?").get(id) as SwapRow | undefined;
  }

  /** Atomically moves a swap between statuses. False if it wasn't in `from`, so two calls can't both run it. */
  transitionSwap(id: string, from: SwapStatus, to: SwapStatus): boolean {
    return this.db.prepare("UPDATE swaps SET status = ?, updated_at = ? WHERE id = ? AND status = ?").run(to, now(), id, from).changes === 1;
  }

  updateSwap(id: string, fields: Partial<Omit<SwapRow, "id" | "created_at">>): void {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const set = [...keys.filter((k) => k !== "updated_at").map((k) => `${k} = @${k}`), "updated_at = @updated_at", ...finishing(fields)].join(", ");
    this.db.prepare(`UPDATE swaps SET ${set} WHERE id = @id`).run({ ...fields, updated_at: now(), id });
  }

  listSwaps(limit: number): SwapRow[] {
    return this.db.prepare("SELECT * FROM swaps WHERE status != 'quoted' ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as SwapRow[];
  }

  /** Swaps that were running when their outcome was last recorded. */
  unsettledSwaps(): SwapRow[] {
    return this.db.prepare("SELECT * FROM swaps WHERE status IN ('awaiting_approval', 'approving', 'swapping')").all() as SwapRow[];
  }

  // swaps on Solana

  insertSolanaSwap(s: SolanaSwapRow): void {
    const keys = Object.keys(s);
    this.db.prepare(`INSERT INTO solana_swaps (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`).run(s);
  }

  getSolanaSwap(id: string): SolanaSwapRow | undefined {
    return this.db.prepare("SELECT * FROM solana_swaps WHERE id = ?").get(id) as SolanaSwapRow | undefined;
  }

  /** Atomically moves a Solana swap between statuses. False if it wasn't in `from`, so two calls can't both run it. */
  transitionSolanaSwap(id: string, from: SwapStatus, to: SwapStatus): boolean {
    return this.db.prepare("UPDATE solana_swaps SET status = ?, updated_at = ? WHERE id = ? AND status = ?").run(to, now(), id, from).changes === 1;
  }

  updateSolanaSwap(id: string, fields: Partial<Omit<SolanaSwapRow, "id" | "created_at">>): void {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const set = [...keys.filter((k) => k !== "updated_at").map((k) => `${k} = @${k}`), "updated_at = @updated_at", ...finishing(fields)].join(", ");
    this.db.prepare(`UPDATE solana_swaps SET ${set} WHERE id = @id`).run({ ...fields, updated_at: now(), id });
  }

  listSolanaSwaps(limit: number): SolanaSwapRow[] {
    return this.db.prepare("SELECT * FROM solana_swaps WHERE status != 'quoted' ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as SolanaSwapRow[];
  }

  insertX402(r: X402Row): void {
    const keys = Object.keys(r);
    this.db.prepare(`INSERT INTO x402_payments (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`).run(r);
  }

  getX402(id: string): X402Row | undefined {
    return this.db.prepare("SELECT * FROM x402_payments WHERE id = ?").get(id) as X402Row | undefined;
  }

  transitionX402(id: string, from: X402Status, to: X402Status): boolean {
    return this.db.prepare("UPDATE x402_payments SET status = ?, updated_at = ? WHERE id = ? AND status = ?").run(to, now(), id, from).changes === 1;
  }

  updateX402(id: string, fields: Partial<Omit<X402Row, "id" | "created_at">>): void {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const done = fields.status === "paid" || fields.status === "failed" ? ["finished_at = COALESCE(finished_at, @updated_at)"] : [];
    const set = [...keys.filter((k) => k !== "updated_at").map((k) => `${k} = @${k}`), "updated_at = @updated_at", ...done].join(", ");
    this.db.prepare(`UPDATE x402_payments SET ${set} WHERE id = @id`).run({ ...fields, updated_at: now(), id });
  }

  listX402(limit: number): X402Row[] {
    return this.db.prepare("SELECT * FROM x402_payments WHERE status != 'quoted' ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as X402Row[];
  }

  insertRemessoAsk(r: RemessoAskRow): void {
    const keys = Object.keys(r);
    this.db.prepare(`INSERT INTO remesso_asks (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`).run(r);
  }

  getRemessoAsk(id: string): RemessoAskRow | undefined {
    return this.db.prepare("SELECT * FROM remesso_asks WHERE id = ?").get(id) as RemessoAskRow | undefined;
  }

  listRemessoAsks(limit: number): RemessoAskRow[] {
    return this.db.prepare("SELECT * FROM remesso_asks ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as RemessoAskRow[];
  }

  insertRemessoSchedule(r: RemessoScheduleRow): void {
    const keys = Object.keys(r);
    this.db.prepare(`INSERT INTO remesso_schedules (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`).run(r);
  }

  getRemessoSchedule(id: string): RemessoScheduleRow | undefined {
    return this.db.prepare("SELECT * FROM remesso_schedules WHERE id = ?").get(id) as RemessoScheduleRow | undefined;
  }

  /** Atomically moves a schedule between statuses. False if it wasn't in `from`. */
  transitionRemessoSchedule(id: string, from: RemessoScheduleStatus, to: RemessoScheduleStatus): boolean {
    return this.db.prepare("UPDATE remesso_schedules SET status = ?, updated_at = ? WHERE id = ? AND status = ?").run(to, now(), id, from).changes === 1;
  }

  updateRemessoSchedule(id: string, fields: Partial<Omit<RemessoScheduleRow, "id" | "created_at">>): void {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const done = fields.status === "paid" || fields.status === "active" || fields.status === "failed" ? ["finished_at = COALESCE(finished_at, @updated_at)"] : [];
    const set = [...keys.filter((k) => k !== "updated_at").map((k) => `${k} = @${k}`), "updated_at = @updated_at", ...done].join(", ");
    this.db.prepare(`UPDATE remesso_schedules SET ${set} WHERE id = @id`).run({ ...fields, updated_at: now(), id });
  }

  insertAgentId(r: AgentIdRow): void {
    const keys = Object.keys(r);
    this.db.prepare(`INSERT INTO agent_ids (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`).run(r);
  }

  getAgentIdRow(id: string): AgentIdRow | undefined {
    return this.db.prepare("SELECT * FROM agent_ids WHERE id = ?").get(id) as AgentIdRow | undefined;
  }

  /** The wallet's agent ID registration, registered or still registering, if any. */
  agentIdOf(wallet: string): AgentIdRow | undefined {
    return this.db.prepare("SELECT * FROM agent_ids WHERE wallet = ? AND status IN ('registering', 'registered') LIMIT 1").get(wallet.toLowerCase()) as AgentIdRow | undefined;
  }

  /**
   * Atomically moves an agent ID row between statuses. False if it wasn't in
   * `from`, or if another row for the same wallet is already registering or
   * registered (the unique index refuses a second one).
   */
  transitionAgentId(id: string, from: AgentIdStatus, to: AgentIdStatus): boolean {
    try {
      return this.db.prepare("UPDATE agent_ids SET status = ?, updated_at = ? WHERE id = ? AND status = ?").run(to, now(), id, from).changes === 1;
    } catch (err) {
      if (/UNIQUE constraint failed/.test(String((err as Error).message))) return false;
      throw err;
    }
  }

  updateAgentId(id: string, fields: Partial<Omit<AgentIdRow, "id" | "wallet" | "created_at">>): void {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const set = [...keys.filter((k) => k !== "updated_at").map((k) => `${k} = @${k}`), "updated_at = @updated_at"].join(", ");
    this.db.prepare(`UPDATE agent_ids SET ${set} WHERE id = @id`).run({ ...fields, updated_at: now(), id });
  }

  /** Keeps a proof's event id; false if it was kept before, so the same payment can't be counted twice. */
  insertAgentProof(r: AgentProofRow): boolean {
    const keys = Object.keys(r);
    return this.db.prepare(`INSERT OR IGNORE INTO agent_proofs (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`).run(r).changes === 1;
  }

  getAgentProof(eventId: string): AgentProofRow | undefined {
    return this.db.prepare("SELECT * FROM agent_proofs WHERE event_id = ?").get(eventId) as AgentProofRow | undefined;
  }

  listRemessoSchedules(limit: number): RemessoScheduleRow[] {
    return this.db.prepare("SELECT * FROM remesso_schedules WHERE status != 'quoted' ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as RemessoScheduleRow[];
  }

  /** Solana swaps that were running when their outcome was last recorded. */
  insertSolanaSend(s: SolanaSendRow): void {
    const keys = Object.keys(s);
    this.db.prepare(`INSERT INTO solana_sends (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`).run(s);
  }

  getSolanaSend(id: string): SolanaSendRow | undefined {
    return this.db.prepare("SELECT * FROM solana_sends WHERE id = ?").get(id) as SolanaSendRow | undefined;
  }

  /** Atomically moves a send between statuses. False if it wasn't in `from`, so two calls can't both run it. */
  transitionSolanaSend(id: string, from: SolanaSendStatus, to: SolanaSendStatus): boolean {
    return this.db.prepare("UPDATE solana_sends SET status = ?, updated_at = ? WHERE id = ? AND status = ?").run(to, now(), id, from).changes === 1;
  }

  updateSolanaSend(id: string, fields: Partial<Omit<SolanaSendRow, "id" | "created_at">>): void {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const set = [...keys.filter((k) => k !== "updated_at").map((k) => `${k} = @${k}`), "updated_at = @updated_at", ...finishing(fields)].join(", ");
    this.db.prepare(`UPDATE solana_sends SET ${set} WHERE id = @id`).run({ ...fields, updated_at: now(), id });
  }

  listSolanaSends(limit: number): SolanaSendRow[] {
    return this.db.prepare("SELECT * FROM solana_sends WHERE status != 'quoted' ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as SolanaSendRow[];
  }

  unsettledSolanaSwaps(): SolanaSwapRow[] {
    return this.db.prepare("SELECT * FROM solana_swaps WHERE status IN ('awaiting_approval', 'approving', 'swapping')").all() as SolanaSwapRow[];
  }

  // moves between networks

  insertBridge(b: BridgeRow): void {
    const keys = Object.keys(b);
    this.db.prepare(`INSERT INTO bridges (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`).run(b);
  }

  getBridge(id: string): BridgeRow | undefined {
    return this.db.prepare("SELECT * FROM bridges WHERE id = ?").get(id) as BridgeRow | undefined;
  }

  /** Atomically moves a bridge between statuses. False if it wasn't in `from`, so two calls can't both run it. */
  transitionBridge(id: string, from: BridgeStatus, to: BridgeStatus): boolean {
    return this.db.prepare("UPDATE bridges SET status = ?, updated_at = ? WHERE id = ? AND status = ?").run(to, now(), id, from).changes === 1;
  }

  updateBridge(id: string, fields: Partial<Omit<BridgeRow, "id" | "created_at">>): void {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const set = [...keys.filter((k) => k !== "updated_at").map((k) => `${k} = @${k}`), "updated_at = @updated_at", ...finishing(fields)].join(", ");
    this.db.prepare(`UPDATE bridges SET ${set} WHERE id = @id`).run({ ...fields, updated_at: now(), id });
  }

  listBridges(limit: number): BridgeRow[] {
    return this.db.prepare("SELECT * FROM bridges WHERE status != 'quoted' ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as BridgeRow[];
  }

  /** Moves whose outcome isn't final yet. A stuck one is still read, in case Layerswap sorts it out. */
  unsettledBridges(): BridgeRow[] {
    return this.db.prepare("SELECT * FROM bridges WHERE status IN ('awaiting_approval', 'starting', 'sending', 'bridging', 'refund_pending', 'stuck')").all() as BridgeRow[];
  }

  // Naira payouts

  insertNairaPayout(r: NairaPayoutRow): void {
    const keys = Object.keys(r);
    this.db.prepare(`INSERT INTO naira_payouts (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`).run(r);
  }

  getNairaPayout(id: string): NairaPayoutRow | undefined {
    return this.db.prepare("SELECT * FROM naira_payouts WHERE id = ?").get(id) as NairaPayoutRow | undefined;
  }

  /** Atomically moves a payout between statuses. False if it wasn't in `from`, so two calls can't both run it. */
  transitionNairaPayout(id: string, from: NairaPayoutStatus, to: NairaPayoutStatus): boolean {
    return this.db.prepare("UPDATE naira_payouts SET status = ?, updated_at = ? WHERE id = ? AND status = ?").run(to, now(), id, from).changes === 1;
  }

  /** USDT sent through Paycrest since `since`, in millionths, fees included. A failed, expired or refunded payout doesn't count. */
  paycrestSentSince(since: number, excludeId = ""): bigint {
    const rows = this.db
      .prepare(
        `SELECT total_units, send_units, asset_decimals FROM naira_payouts
         WHERE provider = 'paycrest' AND status IN ('booking', 'sending', 'processing', 'refund_pending', 'completed') AND created_at >= ? AND id != ?`,
      )
      .all(since, excludeId) as Array<Pick<NairaPayoutRow, "total_units" | "send_units" | "asset_decimals">>;
    return rows.reduce((sum, r) => sum + microUsdt(BigInt(r.total_units ?? r.send_units), r.asset_decimals), 0n);
  }

  /** Starts an approved Paycrest payout if it fits the cap. One write transaction, so two approvals can't both take the last of it. */
  startPaycrestPayout(id: string, cap: bigint, since: number): "started" | "over_cap" | "not_waiting" {
    return this.db
      .transaction((): "started" | "over_cap" | "not_waiting" => {
        const r = this.getNairaPayout(id);
        if (r?.status !== "awaiting_approval") return "not_waiting";
        if (this.paycrestSentSince(since, id) + microUsdt(BigInt(r.total_units ?? r.send_units), r.asset_decimals) > cap) return "over_cap";
        return this.transitionNairaPayout(id, "awaiting_approval", "booking") ? "started" : "not_waiting";
      })
      .immediate();
  }

  /** Atomically takes a payout's due fee, so two runs can't both send it. */
  claimNairaFee(id: string): boolean {
    return this.db.prepare("UPDATE naira_payouts SET bitdrum_fee_status = 'sending', updated_at = ? WHERE id = ? AND bitdrum_fee_status = 'due'").run(now(), id).changes === 1;
  }

  updateNairaPayout(id: string, fields: Partial<Omit<NairaPayoutRow, "id" | "created_at">>): void {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const set = [...keys.filter((k) => k !== "updated_at").map((k) => `${k} = @${k}`), "updated_at = @updated_at", ...finishing(fields)].join(", ");
    this.db.prepare(`UPDATE naira_payouts SET ${set} WHERE id = @id`).run({ ...fields, updated_at: now(), id });
  }

  listNairaPayouts(limit: number): NairaPayoutRow[] {
    return this.db.prepare("SELECT * FROM naira_payouts WHERE status != 'quoted' ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as NairaPayoutRow[];
  }

  /** Payouts that haven't reached a final state, or were delivered with Bitdrum's fee still to take. */
  unsettledNairaPayouts(): NairaPayoutRow[] {
    return this.db
      .prepare("SELECT * FROM naira_payouts WHERE status IN ('awaiting_approval', 'moving', 'swapping', 'booking', 'sending', 'processing', 'refund_pending') OR (status = 'completed' AND bitdrum_fee_status IN ('due', 'sending'))")
      .all() as NairaPayoutRow[];
  }

  // bills

  insertBill(r: BillRow): void {
    const keys = Object.keys(r);
    this.db.prepare(`INSERT INTO bill_orders (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`).run(r);
  }

  getBill(id: string): BillRow | undefined {
    return this.db.prepare("SELECT * FROM bill_orders WHERE id = ?").get(id) as BillRow | undefined;
  }

  /** Atomically moves an order between statuses. False if it wasn't in `from`, so two runs can't both take it. A state no purchase can follow drops the account and phone numbers. */
  transitionBill(id: string, from: BillOrderStatus, to: BillOrderStatus): boolean {
    const drop = BILL_DONE_WITH_ACCOUNT.includes(to) ? ", account = NULL, contact_phone = NULL" : "";
    return this.db.prepare(`UPDATE bill_orders SET status = ?, updated_at = ?${drop} WHERE id = ? AND status = ?`).run(to, now(), id, from).changes === 1;
  }

  updateBill(id: string, fields: Partial<Omit<BillRow, "id" | "created_at" | "account" | "contact_phone">>): void {
    const keys = Object.keys(fields).filter((k) => k !== "updated_at" && k !== "account" && k !== "contact_phone");
    const drop = fields.status !== undefined && BILL_DONE_WITH_ACCOUNT.includes(fields.status) ? ["account = NULL", "contact_phone = NULL"] : [];
    if (keys.length === 0 && drop.length === 0) return;
    const set = [...keys.map((k) => `${k} = @${k}`), "updated_at = @updated_at", ...finishing(fields), ...drop].join(", ");
    this.db.prepare(`UPDATE bill_orders SET ${set} WHERE id = @id`).run({ ...Object.fromEntries(keys.map((k) => [k, fields[k as keyof typeof fields]])), updated_at: now(), id });
  }

  listBills(limit: number): BillRow[] {
    return this.db.prepare("SELECT * FROM bill_orders WHERE status != 'quoted' ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as BillRow[];
  }

  /** Orders whose outcome isn't final yet. */
  unsettledBills(): BillRow[] {
    return this.db.prepare("SELECT * FROM bill_orders WHERE status IN ('awaiting_approval', 'paying', 'paid', 'buying', 'processing', 'refund_pending')").all() as BillRow[];
  }

  /** Spent on bills since `since`, in kobo. An order that failed, expired or was refunded doesn't count. */
  billsSince(since: number, excludeId = ""): bigint {
    const rows = this.db
      .prepare("SELECT naira_kobo FROM bill_orders WHERE status IN ('paying', 'paid', 'buying', 'processing', 'completed', 'refund_pending') AND created_at >= ? AND id != ?")
      .all(since, excludeId) as Array<Pick<BillRow, "naira_kobo">>;
    return rows.reduce((sum, r) => sum + BigInt(r.naira_kobo), 0n);
  }

  /** Starts paying for an approved order if it fits the cap. One write transaction, so two approvals can't both take the last of it. */
  startBill(id: string, capKobo: bigint, since: number): "started" | "over_cap" | "not_waiting" {
    return this.db
      .transaction((): "started" | "over_cap" | "not_waiting" => {
        const r = this.getBill(id);
        if (r?.status !== "awaiting_approval") return "not_waiting";
        if (this.billsSince(since, id) + BigInt(r.naira_kobo) > capKobo) return "over_cap";
        return this.transitionBill(id, "awaiting_approval", "paying") ? "started" : "not_waiting";
      })
      .immediate();
  }

  // quotes

  insertQuote(q: QuoteRow): void {
    this.db
      .prepare(
        `INSERT INTO quotes (id, payee_id, destination, dest_type, amount_sats, amount_usd, currency, fee_sats, btc_usd_rate, memo,
           payout_chain, payout_asset, payout_provider, payout_estimated_out, payout_service_fee, payout_fee_asset, gas_topup_wei, gas_topup_units, created_at, expires_at, status)
         VALUES (@id, @payee_id, @destination, @dest_type, @amount_sats, @amount_usd, @currency, @fee_sats, @btc_usd_rate, @memo,
           @payout_chain, @payout_asset, @payout_provider, @payout_estimated_out, @payout_service_fee, @payout_fee_asset, @gas_topup_wei, @gas_topup_units, @created_at, @expires_at, @status)`,
      )
      .run({ gas_topup_wei: null, gas_topup_units: null, ...q });
  }

  getQuote(id: string): QuoteRow | undefined {
    return this.db.prepare("SELECT * FROM quotes WHERE id = ?").get(id) as QuoteRow | undefined;
  }

  setQuoteStatus(id: string, status: QuoteStatus): void {
    this.db.prepare("UPDATE quotes SET status = ? WHERE id = ?").run(status, id);
  }

  // payments

  insertPayment(p: Pick<PaymentRow, "id" | "quote_id" | "status" | "created_at">): void {
    this.db.prepare("INSERT INTO payments (id, quote_id, status, created_at) VALUES (@id, @quote_id, @status, @created_at)").run(p);
  }

  getPayment(id: string): PaymentRow | undefined {
    return this.db.prepare("SELECT * FROM payments WHERE id = ?").get(id) as PaymentRow | undefined;
  }

  getPaymentByQuote(quoteId: string): PaymentRow | undefined {
    return this.db.prepare("SELECT * FROM payments WHERE quote_id = ?").get(quoteId) as PaymentRow | undefined;
  }

  /**
   * Atomically moves a payment from one status to another. Returns false if
   * it wasn't in `from`, so two concurrent confirmations can't both send.
   */
  transitionPayment(id: string, from: PaymentStatus, to: PaymentStatus): boolean {
    return this.db.prepare("UPDATE payments SET status = ? WHERE id = ? AND status = ?").run(to, id, from).changes === 1;
  }

  updatePayment(id: string, fields: Partial<Omit<PaymentRow, "id" | "quote_id" | "created_at">>): void {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const set = keys.map((k) => `${k} = @${k}`).join(", ");
    this.db.prepare(`UPDATE payments SET ${set} WHERE id = @id`).run({ ...fields, id });
  }

  /** Unresolved sends and debited cross-chain failures that may subsequently be refunded. */
  unsettledPayments(): PaymentRow[] {
    return this.db.prepare(`SELECT * FROM payments WHERE status IN ('sending', 'pending')
      OR (status IN ('sent', 'failed') AND source_status = 'completed' AND source_amount_sats IS NULL
        AND quote_id IN (SELECT id FROM quotes WHERE dest_type = 'crosschain_address'))
      OR (status = 'failed' AND source_status IN ('pending', 'completed') AND COALESCE(payout_status, '') != 'refunded'
        AND quote_id IN (SELECT id FROM quotes WHERE dest_type = 'crosschain_address'))`).all() as PaymentRow[];
  }

  getPaymentByWalletId(walletPaymentId: string): PaymentRow | undefined {
    return this.db.prepare("SELECT * FROM payments WHERE wallet_payment_id = ?").get(walletPaymentId) as PaymentRow | undefined;
  }

  /**
   * Newest first. `from` keeps one balance's payments: those its payout
   * provider made (an own USDT balance), or, with `notFrom`, every other one.
   */
  listPayments(limit: number, since?: number, only: { from: string } | { notFrom: string[] } = { notFrom: [] }): Array<PaymentRow & { quote: QuoteRow; payee_name: string | null }> {
    const providers = "from" in only ? [only.from] : only.notFrom;
    const marks = providers.map(() => "?").join(", ");
    const which = "from" in only ? `q.payout_provider = ?` : providers.length ? `COALESCE(q.payout_provider, '') NOT IN (${marks})` : "1 = 1";
    const rows = this.db
      .prepare(
        `SELECT p.*, pe.name AS payee_name FROM payments p
         JOIN quotes q ON q.id = p.quote_id
         LEFT JOIN payees pe ON pe.id = q.payee_id
         WHERE p.created_at >= ? AND ${which}
         ORDER BY p.created_at DESC, p.rowid DESC LIMIT ?`,
      )
      .all(since ?? 0, ...providers, limit) as Array<PaymentRow & { payee_name: string | null }>;
    return rows.map((r) => ({ ...r, quote: this.getQuote(r.quote_id)! }));
  }

  /** Source debits/reservations, less explicitly refunded principal; network fees remain spent. */
  spentSince(since: number, excludePaymentId = ""): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(CASE
           WHEN p.payout_status = 'refunded' AND p.source_status IN ('pending', 'completed') THEN COALESCE(p.fee_sats, q.fee_sats)
           ELSE q.amount_sats + COALESCE(p.fee_sats, q.fee_sats) END), 0) AS total
         FROM payments p JOIN quotes q ON q.id = p.quote_id
         WHERE (p.source_status IN ('pending', 'completed') OR p.status IN ('sending', 'pending', 'sent'))
           AND COALESCE(p.sent_at, p.created_at) >= ? AND p.id != ?`,
      )
      .get(since, excludePaymentId) as { total: number };
    // A Naira payout leaves the wallet too, so it counts against the same limits until it's refunded.
    const payouts = this.db
      .prepare(
        `SELECT COALESCE(SUM(amount_sats), 0) AS total FROM naira_payouts
         WHERE status IN ('moving', 'swapping', 'booking', 'sending', 'processing', 'refund_pending', 'completed') AND created_at >= ? AND id != ?`,
      )
      .get(since, excludePaymentId) as { total: number };
    // So do bills, until their USDT comes back.
    const bills = this.db
      .prepare(
        `SELECT COALESCE(SUM(amount_sats), 0) AS total FROM bill_orders
         WHERE status IN ('paying', 'paid', 'buying', 'processing', 'completed', 'refund_pending') AND created_at >= ? AND id != ?`,
      )
      .get(since, excludePaymentId) as { total: number };
    // And x402 prices, once signed: the service can settle them until they expire.
    const x402 = this.db
      .prepare(`SELECT COALESCE(SUM(amount_sats), 0) AS total FROM x402_payments WHERE status IN ('paying', 'paid') AND created_at >= ? AND id != ?`)
      .get(since, excludePaymentId) as { total: number };
    // And Remesso payments from the moment their schedule may exist, unless it ended unpaid.
    const remesso = this.db
      .prepare(
        `SELECT COALESCE(SUM(amount_sats), 0) AS total FROM remesso_schedules
         WHERE status IN ('creating', 'linking', 'allowing', 'running', 'cancelling', 'paid') AND created_at >= ? AND id != ?`,
      )
      .get(since, excludePaymentId) as { total: number };
    return row.total + payouts.total + bills.total + x402.total + remesso.total;
  }

  // limits

  /**
   * Limits as stored, clamped to `LIMIT_CAPS`. A corrupt value (negative,
   * nonfinite or not a number, e.g. written before rates were validated)
   * reads as 0: it blocks payments until the human approves new limits,
   * rather than silently restoring the looser defaults.
   */
  getLimits(): LimitsRow {
    const row = this.db.prepare("SELECT per_tx_sats, daily_sats, require_confirm_above_sats FROM limits WHERE id = 1").get() as LimitsRow;
    const clamp = (k: keyof LimitsRow) => {
      const v = row[k];
      return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), LIMIT_CAPS[k]) : 0;
    };
    return { per_tx_sats: clamp("per_tx_sats"), daily_sats: clamp("daily_sats"), require_confirm_above_sats: clamp("require_confirm_above_sats") };
  }

  limitsRevision(): number {
    return (this.db.prepare("SELECT revision FROM limits WHERE id = 1").get() as { revision: number }).revision;
  }

  setLimits(l: LimitsRow, expectedRevision?: number): boolean {
    for (const key of Object.keys(LIMIT_CAPS) as Array<keyof LimitsRow>) {
      if (!Number.isSafeInteger(l[key]) || l[key] < 0 || l[key] > LIMIT_CAPS[key]) {
        throw new RangeError("Spending limits must be non-negative whole sats within the hard ceilings.");
      }
    }
    if (l.per_tx_sats > l.daily_sats || l.require_confirm_above_sats > l.per_tx_sats) {
      throw new RangeError("Spending limits must keep the confirmation threshold within the per-payment and daily limits.");
    }
    return this.db
      .prepare("UPDATE limits SET per_tx_sats = @per_tx_sats, daily_sats = @daily_sats, require_confirm_above_sats = @require_confirm_above_sats, revision = revision + 1 WHERE id = 1 AND (@revision IS NULL OR revision = @revision)")
      .run({ ...l, revision: expectedRevision ?? null }).changes === 1;
  }

  /** Admit a tool call against persistent wallet-wide rolling-minute limits. */
  admitToolCall(costly: boolean, allLimit: number, costlyLimit: number, atMs = Date.now()): boolean {
    return this.db.transaction(() => {
      // Expired entries never increase storage; rejected calls add no rows.
      // Keeping admission and insertion in one write transaction also covers
      // independently opened sessions that share the wallet database.
      this.db.prepare("DELETE FROM tool_calls WHERE created_at_ms <= ?").run(atMs - 60_000);
      const counts = this.db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(costly), 0) AS costly FROM tool_calls").get() as { total: number; costly: number };
      if (counts.total >= allLimit || (costly && counts.costly >= costlyLimit)) return false;
      this.db.prepare("INSERT INTO tool_calls (created_at_ms, costly) VALUES (?, ?)").run(atMs, costly ? 1 : 0);
      return true;
    }).immediate();
  }

  // audit

  audit(tool: string, args: unknown, ok: boolean, result: string): void {
    const row = this.db
      .prepare("INSERT INTO audit_log (tool, args_json, ok, result, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(tool, JSON.stringify(args ?? {}).slice(0, 2000), ok ? 1 : 0, result.slice(0, 2000), now());
    if (Number(row.lastInsertRowid) % 1_000 === 0) this.prune();
  }

  recentAudit(limit: number): Array<{ tool: string; args_json: string; ok: number; result: string; created_at: number }> {
    return this.db.prepare("SELECT tool, args_json, ok, result, created_at FROM audit_log ORDER BY id DESC LIMIT ?").all(limit) as never;
  }
}
