/**
 * What the agent and the human see of Solana swaps: records, views, the
 * approval screen and receipts. The service (payments.ts) runs the flow:
 * quote, the human's approval, then SolanaSwaps.execute.
 */
import type { SolanaSendRow, SolanaSwapRow } from "../db/index.js";
import type { PromptRow, Prompt } from "../passkey/bridge.js";
import { fmtToken } from "../units.js";
import { checkRows, checkView, shortMint, type TokenCheck } from "./check.js";
import type { SolanaBalance, SolanaSwapNotReady, SolanaSwapPlan, SolanaSwapQuote } from "./swap.js";
import type { SolanaSendPlan, SolanaSendQuote } from "./send.js";

/** How long a Solana quote can be approved. A fresh route is taken at run time, held to the approved minimum. */
export const SOLANA_QUOTE_SECS = 120;

const sol = (lamports: bigint) => `${fmtToken(lamports, 9, 9)} SOL`;
const amount = (units: bigint | string, decimals: number, symbol: string) => `${fmtToken(BigInt(units), decimals)} ${symbol}`;
const solscan = (signature: string) => `https://solscan.io/tx/${signature}`;

export function solanaSwapRow(id: string, q: SolanaSwapQuote, at: number): SolanaSwapRow {
  return {
    id,
    sell_mint: q.sell.mint,
    sell_symbol: q.sell.symbol || shortMint(q.sell.mint),
    sell_decimals: q.sell.decimals,
    buy_mint: q.buy.mint,
    buy_symbol: q.buy.symbol || shortMint(q.buy.mint),
    buy_decimals: q.buy.decimals,
    sell_units: q.sellUnits.toString(),
    quoted_buy_units: q.buyUnits.toString(),
    min_buy_units: q.minBuyUnits.toString(),
    market_buy_units: q.marketBuyUnits.toString(),
    venues: q.venues.join(", "),
    max_fee_lamports: q.maxFeeLamports.toString(),
    rent_lamports: q.rentLamports.toString(),
    check_json: q.check ? JSON.stringify(checkView(q.check)) : null,
    status: "quoted",
    approval: null,
    signature: null,
    last_valid_block_height: null,
    sold_units: null,
    bought_units: null,
    fee_paid: null,
    rent_paid: null,
    error: null,
    created_at: at,
    expires_at: at + SOLANA_QUOTE_SECS,
    updated_at: at,
    finished_at: null,
  };
}

/** What runs is this copy of the record, as the human saw it. */
export function solanaSwapPlan(r: SolanaSwapRow): SolanaSwapPlan {
  return {
    sellMint: r.sell_mint,
    buyMint: r.buy_mint,
    sellUnits: BigInt(r.sell_units),
    minBuyUnits: BigInt(r.min_buy_units),
    maxFeeLamports: BigInt(r.max_fee_lamports),
    rentLamports: BigInt(r.rent_lamports),
  };
}

const iso = (ts: number) => new Date(ts * 1000).toISOString();
const gapText = (got: bigint, market: bigint) => {
  if (market === 0n) return "no market price";
  const bps = Number(((got - market) * 10_000n) / market);
  return bps === 0 ? "the same as CoinGecko's market price" : `${Math.abs(bps / 100).toFixed(2)}% ${bps > 0 ? "above" : "under"} CoinGecko's market price`;
};

export function solanaSwapView(r: SolanaSwapRow) {
  return {
    swap_id: r.id,
    status: r.status,
    chain: "solana",
    through: `Jupiter${r.venues ? ` (${r.venues})` : ""}`,
    you_sell: amount(r.sell_units, r.sell_decimals, r.sell_symbol),
    you_get_about: amount(r.quoted_buy_units, r.buy_decimals, r.buy_symbol),
    you_get_at_least: amount(r.min_buy_units, r.buy_decimals, r.buy_symbol),
    market_rate: `${amount(r.market_buy_units, r.buy_decimals, r.buy_symbol)} at CoinGecko's prices: this quote is ${gapText(BigInt(r.quoted_buy_units), BigInt(r.market_buy_units))}`,
    tokens: { sell: r.sell_mint, buy: r.buy_mint },
    network_fee_at_most: sol(BigInt(r.max_fee_lamports)),
    ...(BigInt(r.rent_lamports) > 0n ? { opens_account: `${sol(BigInt(r.rent_lamports))} once, to open this wallet's ${r.buy_symbol} account (Solana's rent)` } : {}),
    ...(r.check_json ? { token_check: JSON.parse(r.check_json) as unknown } : {}),
    ...(r.status === "quoted" ? { expires_at: iso(r.expires_at) } : {}),
    ...(r.bought_units !== null ? { received: amount(r.bought_units, r.buy_decimals, r.buy_symbol) } : {}),
    ...(r.sold_units !== null ? { spent: amount(r.sold_units, r.sell_decimals, r.sell_symbol) } : {}),
    ...(r.fee_paid !== null ? { network_fee_paid: sol(BigInt(r.fee_paid)) } : {}),
    ...(r.signature ? { transaction: solscan(r.signature) } : {}),
    ...(r.error ? { error: r.error } : {}),
  };
}

/** A quote the wallet can't run yet: the price now, and what to send first. */
export function solanaNotReadyView(err: SolanaSwapNotReady) {
  const q = err.quote;
  const needs: string[] = [];
  if (err.missing.token !== undefined) needs.push(`${amount(err.missing.token, q.sell.decimals, q.sell.symbol)} more`);
  if (err.missing.sol !== undefined) {
    needs.push(`${sol(err.missing.sol)} more for the network fee${q.rentLamports > 0n ? `, opening its ${q.buy.symbol} account` : ""} and what keeps a Solana wallet open (Solana's rent)`);
  }
  return {
    can_swap_now: false,
    chain: "solana",
    through: `Jupiter (${q.venues.join(", ")})`,
    you_sell: amount(q.sellUnits, q.sell.decimals, q.sell.symbol),
    you_would_get_about: amount(q.buyUnits, q.buy.decimals, q.buy.symbol),
    market_rate: `${amount(q.marketBuyUnits, q.buy.decimals, q.buy.symbol)} at CoinGecko's prices: this quote is ${gapText(q.buyUnits, q.marketBuyUnits)}`,
    ...(q.check ? { token_check: checkView(q.check) } : {}),
    needs,
    send_to: err.address,
    next: `Send ${needs.join(", and ")} to ${err.address} on Solana, then call quote_solana_swap again. Network fees on Solana are paid in SOL, so the wallet needs a little SOL even to swap other tokens.`,
  };
}

/** The approval screen: the amounts, the market check and the token check, from Bitdrum's own record. */
export function solanaSwapPrompt(r: SolanaSwapRow, check: TokenCheck | undefined): Prompt {
  const rows: PromptRow[] = [
    { label: "You swap", value: amount(r.sell_units, r.sell_decimals, r.sell_symbol) },
    { label: "You get", value: `at least ${amount(r.min_buy_units, r.buy_decimals, r.buy_symbol)}` },
    { label: "Expected", value: `about ${amount(r.quoted_buy_units, r.buy_decimals, r.buy_symbol)}` },
    { label: "Market rate", value: `about ${amount(r.market_buy_units, r.buy_decimals, r.buy_symbol)} (CoinGecko)` },
    { label: "Token", value: `${r.buy_symbol} ${r.buy_mint}` },
    ...(check ? checkRows(check) : []),
    { label: "Through", value: `Jupiter${r.venues ? ` (${r.venues})` : ""}` },
    { label: "Network", value: "Solana" },
    { label: "Network fee", value: `at most ${sol(BigInt(r.max_fee_lamports))}, paid from this wallet` },
    ...(BigInt(r.rent_lamports) > 0n ? [{ label: "New account", value: `${sol(BigInt(r.rent_lamports))} once, to hold ${r.buy_symbol} (Solana's rent)` }] : []),
  ];
  return {
    title: "Swap on Solana?",
    rows,
    detail: [
      ...(check?.warnings ?? []).map((w) => `Caution: ${w}`),
      `Prices and token data from ${check?.source ?? "CoinGecko"}. Bitdrum won't swap at more than 2% under CoinGecko's market price.`,
      "Bitdrum checks the transaction Jupiter builds before signing it: it can only spend the amount above and pay this wallet. If the price falls below the minimum, nothing is swapped.",
    ],
    action: "Approve with passkey",
    tone: "pay",
  };
}

type ReceiptRow = readonly [label: string, value: string];
function receiptText(title: string, rows: ReadonlyArray<ReceiptRow | false | null | undefined | "">, notes: string[] = []): string {
  const shown = rows.filter((row): row is ReceiptRow => Array.isArray(row));
  const width = Math.max(...shown.map(([label]) => label.length));
  return [title, "-".repeat(title.length), ...shown.map(([label, value]) => `${label.padEnd(width)}: ${value}`), ...(notes.length > 0 ? ["", ...notes] : [])].join("\n");
}

/** A completed swap: what was sold and bought, against the market, the fees and the transaction. */
export function solanaSwapReceipt(r: SolanaSwapRow) {
  const exact = r.sold_units !== null && r.bought_units !== null;
  const soldUnits = BigInt(r.sold_units ?? r.sell_units);
  const boughtUnits = BigInt(r.bought_units ?? r.quoted_buy_units);
  const sold = amount(soldUnits, r.sell_decimals, r.sell_symbol);
  const bought = amount(boughtUnits, r.buy_decimals, r.buy_symbol);
  const fee = r.fee_paid !== null ? sol(BigInt(r.fee_paid)) : `at most ${sol(BigInt(r.max_fee_lamports))}`;
  const rent = r.rent_paid !== null && BigInt(r.rent_paid) > 0n ? sol(BigInt(r.rent_paid)) : undefined;
  const text = receiptText("Bitdrum Solana swap receipt", [
    ["Swap ID", r.id],
    ["Network", "Solana"],
    ["Through", `Jupiter${r.venues ? ` (${r.venues})` : ""}`],
    ["You sold", `${sold}${exact ? "" : " (as quoted)"}`],
    ["You got", `${bought}${exact ? "" : " (as quoted)"}`],
    ["Market rate", `${amount(r.market_buy_units, r.buy_decimals, r.buy_symbol)} at CoinGecko's prices when quoted: you got ${gapText(boughtUnits, BigInt(r.market_buy_units)).replace("CoinGecko's market price", "it")}`],
    ["Token", r.buy_mint],
    ["Network fee", fee],
    rent && ["Account opened", `${rent}, Solana's rent to hold ${r.buy_symbol}`],
    r.signature && ["Transaction", solscan(r.signature)],
    ["Finished at", iso(r.finished_at ?? r.updated_at)],
    ["Approved by", r.approval ? `human (${r.approval})` : "human"],
  ]);
  return { swap_id: r.id, chain: "solana", sold, bought, network_fee: fee, transaction: r.signature ? solscan(r.signature) : null, text };
}

// ---- sends ----

export function solanaSendRow(id: string, q: SolanaSendQuote, at: number): SolanaSendRow {
  return {
    id,
    mint: q.token.mint,
    symbol: q.token.symbol || shortMint(q.token.mint),
    decimals: q.token.decimals,
    native: q.token.native ? 1 : 0,
    units: q.units.toString(),
    to_address: q.to,
    to_account: q.toAccount ?? null,
    opens_account: q.opensAccount ? 1 : 0,
    rent_lamports: q.rentLamports.toString(),
    max_fee_lamports: q.maxFeeLamports.toString(),
    status: "quoted",
    approval: null,
    signature: null,
    last_valid_block_height: null,
    sent_units: null,
    fee_paid: null,
    rent_paid: null,
    error: null,
    created_at: at,
    expires_at: at + SOLANA_QUOTE_SECS,
    updated_at: at,
    finished_at: null,
  };
}

export function solanaSendPlan(r: SolanaSendRow): SolanaSendPlan {
  return { mint: r.mint, native: r.native === 1, units: BigInt(r.units), to: r.to_address, rentLamports: BigInt(r.rent_lamports), maxFeeLamports: BigInt(r.max_fee_lamports) };
}

const opensText = (r: SolanaSendRow) => `${sol(BigInt(r.rent_lamports))} once, to open the recipient's ${r.symbol} account (Solana's rent), paid from this wallet`;

export function solanaSendView(r: SolanaSendRow) {
  return {
    send_id: r.id,
    status: r.status,
    chain: "solana",
    you_send: amount(r.units, r.decimals, r.symbol),
    to: r.to_address,
    ...(r.native ? {} : { token: r.mint }),
    network_fee_at_most: sol(BigInt(r.max_fee_lamports)),
    ...(r.opens_account ? { opens_account: opensText(r) } : {}),
    ...(r.status === "quoted" ? { expires_at: iso(r.expires_at) } : {}),
    ...(r.sent_units !== null ? { sent: amount(r.sent_units, r.decimals, r.symbol) } : {}),
    ...(r.fee_paid !== null ? { network_fee_paid: sol(BigInt(r.fee_paid)) } : {}),
    ...(r.signature ? { transaction: solscan(r.signature) } : {}),
    ...(r.error ? { error: r.error } : {}),
  };
}

/** The approval screen: the amount and the whole recipient address, from Bitdrum's own record. */
export function solanaSendPrompt(r: SolanaSendRow): Prompt {
  return {
    title: `Send ${r.symbol} on Solana?`,
    rows: [
      { label: "You send", value: amount(r.units, r.decimals, r.symbol) },
      { label: "To", value: r.to_address },
      ...(r.native ? [] : [{ label: "Token", value: `${r.symbol} ${r.mint}` }]),
      { label: "Network", value: "Solana" },
      { label: "Network fee", value: `at most ${sol(BigInt(r.max_fee_lamports))}, paid from this wallet` },
      ...(r.opens_account ? [{ label: "New account", value: opensText(r) }] : []),
    ],
    detail: [
      "Check the address with the recipient: a Solana payment can't be reversed.",
      "Bitdrum simulates the transfer before signing it: exactly this amount leaves your wallet and reaches this address, or nothing is sent.",
    ],
    action: "Approve with passkey",
    tone: "pay",
  };
}

export function solanaSendReceipt(r: SolanaSendRow) {
  const sent = amount(BigInt(r.sent_units ?? r.units), r.decimals, r.symbol);
  const fee = r.fee_paid !== null ? sol(BigInt(r.fee_paid)) : `at most ${sol(BigInt(r.max_fee_lamports))}`;
  const rent = r.rent_paid !== null && BigInt(r.rent_paid) > 0n ? sol(BigInt(r.rent_paid)) : undefined;
  const text = receiptText("Bitdrum Solana send receipt", [
    ["Send ID", r.id],
    ["Network", "Solana"],
    ["You sent", sent],
    ["To", r.to_address],
    !r.native && ["Token", r.mint],
    ["Network fee", fee],
    rent && ["Account opened", `${rent}, Solana's rent for the recipient's ${r.symbol} account`],
    r.signature && ["Transaction", solscan(r.signature)],
    ["Finished at", iso(r.finished_at ?? r.updated_at)],
    ["Approved by", r.approval ? `human (${r.approval})` : "human"],
  ]);
  return { send_id: r.id, chain: "solana", sent, to: r.to_address, network_fee: fee, transaction: r.signature ? solscan(r.signature) : null, text };
}

export function solanaBalanceView(b: SolanaBalance) {
  return {
    address: b.address,
    sol: Number(fmtToken(b.lamports, 9, 9).replace(/,/g, "")),
    ...(b.solUsd !== undefined ? { sol_usd: Math.round(b.solUsd * 100) / 100 } : {}),
    tokens: b.tokens.map((t) => ({ symbol: t.symbol, mint: t.mint, amount: fmtToken(t.amount, t.decimals, t.decimals), ...(t.usd !== undefined ? { usd: Math.round(t.usd * 100) / 100 } : {}) })),
    note: "On Solana, at this wallet's own Solana address. Swap with quote_solana_swap, send to another address with quote_solana_send. Network fees are paid in SOL.",
  };
}

