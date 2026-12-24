import { CHART_DAYS, OLD_BUSHA_NAIRA_PER_USD, PERIODS, REMESSO_KINDS, type DayTotals, type PeriodTotals, type RemessoKind, type RemessoTotals, type Totals } from "../totals.js";
import { EVM_CHAINS } from "../wallet/evm-chains.js";
import type { BnbGasStatus } from "../wallet/gas-sponsor.js";

/**
 * The private totals page. It is built only from numbers and fixed labels, and
 * runs no script: hover, focus and the daily table are plain HTML and CSS.
 */

const ONE = 10n ** 18n;
const grouped = (n: bigint) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const count = (n: number) => grouped(BigInt(n));
const plural = (n: number, word: string) => `${count(n)} ${word}${n === 1 ? "" : "s"}`;

/** `units` with `decimals` decimal places, rounded to `places`. */
function fixed(units: bigint, decimals: number, places: number): string {
  const drop = 10n ** BigInt(decimals - places);
  const rounded = (units + drop / 2n) / drop;
  if (places === 0) return grouped(rounded);
  const scale = 10n ** BigInt(places);
  return `${grouped(rounded / scale)}.${(rounded % scale).toString().padStart(places, "0")}`;
}

/** Six-decimal stablecoin units in cents, rounded. */
const stableCents = (units: bigint) => (units + 5_000n) / 10_000n;
/** Dollars sent: payments, Remesso payments and payouts. */
const sentCents = (p: { paymentCents: bigint; payoutCents: bigint; remessoUnits: bigint }) => p.paymentCents + p.payoutCents + stableCents(p.remessoUnits);

const naira = (kobo: bigint) => `₦${fixed(kobo, 2, 0)}`;
const dollars = (cents: bigint) => `$${fixed(cents, 2, 2)}`;

/** A token amount: two decimals from 1 up, and enough to show a small fee below that. */
function token(value: bigint): string {
  if (value === 0n) return "0";
  if (value >= ONE) return fixed(value, 18, 2);
  const shown = fixed(value, 18, 4);
  return shown === "0.0000" ? "&lt;0.0001" : shown.replace(/0+$/, "").replace(/\.$/, "");
}

/** A tile's figure: whole from 1,000 up, then 1.23M, so it stays on one line. The table has the exact number. */
function headline(value: bigint, decimals: number, exact: string): string {
  const whole = value / 10n ** BigInt(decimals);
  if (whole < 1_000n) return exact;
  if (whole < 1_000_000n) return fixed(value, decimals, 0);
  return whole < 1_000_000_000n ? `${(Number(whole) / 1e6).toFixed(2)}M` : `${(Number(whole) / 1e9).toFixed(2)}B`;
}

const tokenFigure = (value: bigint, symbol: string) => `${headline(value, 18, token(value))}<span class="unit"> ${symbol}</span>`;

const dayDate = (day: number) => new Date(day * 86_400_000);
const shortDay = (day: number) => dayDate(day).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });
const longDay = (day: number) => dayDate(day).toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });

function niceStep(peak: number): number {
  const rough = peak / 3;
  const power = 10 ** Math.floor(Math.log10(rough));
  const unit = rough / power;
  return (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * power;
}

function tickLabel(value: number, top: number, prefix: string): string {
  if (value === 0) return `${prefix}0`;
  if (top >= 1e9) return `${prefix}${+(value / 1e9).toFixed(2)}B`;
  if (top >= 1e6) return `${prefix}${+(value / 1e6).toFixed(2)}M`;
  if (top >= 1e4) return `${prefix}${+(value / 1e3).toFixed(1)}K`;
  return `${prefix}${(+value.toFixed(2)).toLocaleString("en-US")}`;
}

interface ChartDay {
  day: number;
  values: number[];
  shown: string[];
  total: string;
  activity: string;
}

/** Columns, one per day, stacked when there's more than one series. */
function columnChart(o: { title: string; caption: string; prefix: string; series: Array<{ name: string; cls: string }>; days: ChartDay[] }): string {
  const totals = o.days.map((d) => d.values.reduce((a, b) => a + b, 0));
  const peak = Math.max(0, ...totals);
  const step = peak > 0 ? niceStep(peak) : 1;
  const top = peak > 0 ? Math.ceil(peak / step - 1e-9) * step : 1;
  const ticks = peak > 0 ? Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step) : [0];
  const gridlines = ticks
    .map((v) => `<div class="tick" style="bottom:${((v / top) * 100).toFixed(2)}%"><span>${tickLabel(v, top, o.prefix)}</span></div>`)
    .join("");
  const columns = o.days
    .map((d, i) => {
      const total = totals[i]!;
      const side = i < CHART_DAYS / 3 ? "l" : i >= (CHART_DAYS * 2) / 3 ? "r" : "c";
      const parts = d.values.map((v, s) => (v > 0 ? `<i class="${o.series[s]!.cls}" style="flex:${v} 1 0"></i>` : "")).join("");
      const lines =
        o.series.length > 1
          ? o.series.map((s, n) => `<span class="line"><i class="${s.cls}"></i>${s.name}<em>${d.shown[n]}</em></span>`).join("")
          : "";
      const named = o.series.length > 1 ? `, ${o.series.map((s, n) => `${s.name} ${d.shown[n]}`).join(", ")}` : "";
      const focus = total > 0 ? ` tabindex="0" aria-label="${longDay(d.day)}: ${d.total}${named}, ${d.activity}"` : ' aria-hidden="true"';
      return `<div class="col"${focus}>${total > 0 ? `<div class="stack" style="height:max(4px,${((total / top) * 100).toFixed(2)}%)">${parts}</div>` : ""}<div class="tip ${side}"><b>${d.total}</b><span class="when">${longDay(d.day)}, ${d.activity}</span>${lines}</div></div>`;
    })
    .join("");
  const marks = [0, 15, CHART_DAYS - 1]
    .map((i) => `<span style="left:${(((i + 0.5) / CHART_DAYS) * 100).toFixed(2)}%">${shortDay(o.days[i]!.day)}</span>`)
    .join("");
  const legend =
    o.series.length > 1 ? `<div class="legend">${o.series.map((s) => `<span><i class="${s.cls}"></i>${s.name}</span>`).join("")}</div>` : "";
  return `<figure class="card chart" role="group" aria-label="${o.title}, last ${CHART_DAYS} days">
  <figcaption><h3>${o.title}</h3><p>${o.caption}</p></figcaption>${legend}
  <div class="plot">${gridlines}<div class="cols">${columns}</div></div>
  <div class="xaxis" aria-hidden="true">${marks}</div>
</figure>`;
}

const sentDay = (d: DayTotals): ChartDay => ({
  day: d.day,
  values: [Number(d.paymentCents) / 100, Number(stableCents(d.remessoUnits)) / 100, Number(d.payoutCents) / 100],
  shown: [dollars(d.paymentCents), dollars(stableCents(d.remessoUnits)), dollars(d.payoutCents)],
  total: dollars(sentCents(d)),
  activity: `${plural(d.payments, "payment")}, ${plural(d.remessoPayments, "Remesso payment")}, ${plural(d.payouts, "payout")}`,
});

const payoutDay = (d: DayTotals): ChartDay => ({
  day: d.day,
  values: [Number(d.kobo.busha) / 100, Number(d.kobo.paycrest) / 100],
  shown: [naira(d.kobo.busha), naira(d.kobo.paycrest)],
  total: naira(d.kobo.busha + d.kobo.paycrest),
  activity: plural(d.payouts, "payout"),
});

const swapDay = (d: DayTotals): ChartDay => ({
  day: d.day,
  values: [Number(d.swappedUsdt / 10n ** 12n) / 1e6],
  shown: [`${token(d.swappedUsdt)} USDT`],
  total: `${token(d.swappedUsdt)} USDT`,
  activity: plural(d.swaps, "swap"),
});

const PERIOD_ROWS: ReadonlyArray<readonly [string, (p: PeriodTotals) => string]> = [
  ["Sent through Bitdrum", (p) => dollars(sentCents(p))],
  ["Payments", (p) => count(p.payments)],
  ["Remesso payments", (p) => count(p.remessoPayments)],
  ["Paid to banks", (p) => naira(p.paidKobo)],
  ["Payouts", (p) => count(p.payouts)],
  ["USDT swapped", (p) => token(p.swappedUsdt)],
  ["Swaps", (p) => count(p.swaps)],
  ["Bitdrum fees, USDT", (p) => token(p.feesUsdt)],
  ["Bitdrum fees, cNGN", (p) => token(p.feesCngn)],
  ["New wallets", (p) => count(p.newWallets)],
  ["Wallets that connected", (p) => count(p.connectedWallets)],
  ["Wallets that moved money", (p) => count(p.walletsMovingMoney)],
];

/** On a phone each row becomes a small block, so no column hides behind a sideways scroll. */
const table = (head: string[], rows: string[][]) =>
  `<div class="scroll"><table class="fit"><thead><tr>${head.map((h, i) => `<th scope="col">${i === 0 ? `<span class="sr">${h}</span>` : h}</th>`).join("")}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c, i) => (i === 0 ? `<th scope="row">${c}</th>` : `<td data-label="${head[i]}">${c}</td>`)).join("")}</tr>`)
    .join("")}</tbody></table></div>`;

const kpi = (label: string, value: string, sub: string) =>
  `<article class="card kpi"><p class="label">${label}</p><p class="value">${value}</p><p class="sub">${sub}</p></article>`;

const networkName = (id: string) => (id !== "other" && Object.hasOwn(EVM_CHAINS, id) ? EVM_CHAINS[id]!.name : "Other");

const STYLE = `
  :root { --s1:#2a78d6; --s2:#eb6834; --s3:#1baf7a; --s4:#eda100; --s7:#6250d6; }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --s1:#3987e5; --s2:#d95926; --s3:#199e70; --s4:#c98500; --s7:#9085e9; } }
  .s1 { background:var(--s1); } .s2 { background:var(--s2); } .s3 { background:var(--s3); } .s4 { background:var(--s4); } .s7 { background:var(--s7); }
  .wrap { width:100%; max-width:1040px; margin:0 auto; padding:0 16px; }
  .top { border-bottom:1px solid var(--line); background:var(--surface); }
  .top .wrap { display:flex; align-items:center; justify-content:space-between; gap:16px; min-height:64px; }
  .top .lockup { font-size:21px; }
  .stamp { color:var(--muted); font-size:14px; text-align:right; }
  main.wrap { padding-top:32px; padding-bottom:56px; }
  h1 { margin:0 0 8px; font-size:clamp(36px,7vw,52px); }
  .intro { color:var(--body); }
  .warn { margin:20px 0 0; padding:12px 16px; border:1px solid var(--danger); border-radius:var(--radius); background:var(--surface); color:var(--ink); }
  .hero { margin-top:24px; padding:22px 24px; }
  .hero .label { color:var(--body); font-size:15px; font-weight:500; }
  .hero .value { margin:4px 0 6px; color:var(--ink); font-size:clamp(48px,9vw,64px); font-weight:800; letter-spacing:-.03em; line-height:1.05; overflow-wrap:anywhere; }
  .hero .sub { color:var(--muted); font-size:14px; }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:12px; margin-top:12px; }
  .kpi { padding:18px 20px; }
  .kpi .label { color:var(--body); font-size:14px; font-weight:500; }
  .kpi .value { margin:6px 0 2px; color:var(--ink); font-size:clamp(26px,4vw,32px); font-weight:700; letter-spacing:-.02em; line-height:1.15; overflow-wrap:anywhere; }
  .kpi .sub { color:var(--muted); font-size:14px; }
  .unit { font-size:.62em; font-weight:600; letter-spacing:0; }
  .sr { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap; }
  .open { margin-top:14px; color:var(--body); font-size:15px; }
  .open b { color:var(--ink); }
  section { margin-top:32px; }
  h2 { margin:0 0 12px; font-size:24px; color:var(--ink); }
  h3 { margin:0; font-size:18px; line-height:1.25; color:var(--ink); }
  .scroll { overflow-x:auto; }
  table { width:100%; border-collapse:collapse; font-size:14px; }
  th, td { padding:10px 16px; border-top:1px solid var(--line); text-align:right; white-space:nowrap; }
  thead th { border-top:0; color:var(--muted); font-size:13px; font-weight:600; }
  tbody th { color:var(--body); font-weight:500; text-align:left; }
  thead th:first-child { text-align:left; }
  td { color:var(--ink); font-family:var(--mono); font-variant-numeric:tabular-nums; }
  .charts { display:grid; gap:12px; }
  figure { margin:0; }
  .chart { padding:18px 20px 12px; }
  .chart figcaption p { margin-top:2px; color:var(--muted); font-size:14px; }
  .legend { display:flex; flex-wrap:wrap; gap:6px 16px; margin-top:10px; color:var(--body); font-size:13px; }
  .legend i { display:inline-block; width:10px; height:10px; margin-right:6px; border-radius:2px; }
  .plot { position:relative; height:190px; margin:18px 0 0 52px; }
  .tick { position:absolute; right:0; left:0; height:1px; background:var(--line); }
  .tick span { position:absolute; top:-8px; right:calc(100% + 8px); color:var(--muted); font:12px/16px var(--mono); white-space:nowrap; }
  .cols { position:absolute; inset:0; display:grid; grid-template-columns:repeat(${CHART_DAYS},minmax(0,1fr)); }
  .col { position:relative; display:flex; align-items:flex-end; justify-content:center; height:100%; border-radius:3px; }
  .col:hover, .col:focus-visible { background:color-mix(in srgb, var(--ink) 6%, transparent); }
  .stack { display:flex; flex-direction:column-reverse; gap:2px; width:min(72%,20px); }
  .stack i { display:block; min-height:1px; }
  .stack i:last-child { border-radius:4px 4px 0 0; }
  .tip { display:none; position:absolute; z-index:5; bottom:calc(100% - 30px); min-width:176px; padding:10px 12px; border:1px solid var(--line); border-radius:10px; background:var(--surface); box-shadow:0 6px 20px rgb(0 0 0 / .18); color:var(--body); font-size:13px; line-height:1.4; pointer-events:none; }
  .tip.l { left:0; } .tip.r { right:0; } .tip.c { left:50%; transform:translateX(-50%); }
  .col:hover .tip, .col:focus .tip { display:block; }
  .tip b { display:block; color:var(--ink); font-size:16px; white-space:nowrap; }
  .tip .when { display:block; color:var(--muted); white-space:nowrap; }
  .tip .line { display:flex; align-items:center; gap:6px; margin-top:4px; white-space:nowrap; }
  .tip .line i { width:12px; height:2px; border-radius:1px; }
  .tip .line em { margin-left:auto; padding-left:12px; color:var(--ink); font-family:var(--mono); font-style:normal; }
  .xaxis { position:relative; height:24px; margin:6px 0 0 52px; color:var(--muted); font:12px/16px var(--mono); }
  .xaxis span { position:absolute; transform:translateX(-50%); white-space:nowrap; }
  .xaxis span:first-child { transform:translateX(-4px); }
  .xaxis span:last-child { transform:translateX(calc(-100% + 4px)); }
  details { margin-top:12px; }
  summary { padding:14px 20px; color:var(--ink); font-weight:600; cursor:pointer; }
  .empty { padding:0 20px 16px; color:var(--muted); }
  .split { display:grid; gap:12px; }
  .split h3 { padding:16px 16px 8px; }
  .notes { margin:0; padding-left:20px; color:var(--body); font-size:15px; }
  .notes li + li { margin-top:6px; }
  @media (max-width:520px) {
    /* No room to follow the column: the readout sits above the plot, from the card's left edge. */
    .col { position:static; }
    .tip.l, .tip.c, .tip.r { right:auto; bottom:calc(100% + 6px); left:-52px; max-width:calc(100% + 52px); transform:none; }
  }
  @media (max-width:640px) {
    .fit, .fit tbody { display:block; }
    .fit thead { display:none; }
    .fit tr { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px 12px; padding:12px 16px; border-top:1px solid var(--line); }
    .fit tbody tr:first-child { border-top:0; }
    .fit th[scope="row"] { grid-column:1 / -1; padding:0; border:0; color:var(--ink); font-weight:600; }
    .fit td { padding:0; border:0; text-align:left; white-space:normal; overflow-wrap:anywhere; }
    .fit td::before { content:attr(data-label); display:block; color:var(--muted); font:12px/1.4 var(--sans); }
    .split h3 { padding-bottom:0; }
  }
`;

const REMESSO_KIND_NAMES: Record<RemessoKind, string> = {
  direct: "To a Celo address",
  request: "Payment requests",
  invoice: "Signed invoices",
  agent: "To an agent ID",
  x402: "x402 prices",
};

/** Remesso payments sent from Bitdrum wallets: counts and sums only, like the rest of the page. */
function remessoSection(r: RemessoTotals): string {
  /** Six-decimal stablecoin units as dollars, to the cent, or more places for a sum under a cent. */
  const usd = (units: bigint) => (units > 0n && units < 10_000n ? `$${fixed(units, 6, 4)}` : `$${fixed(units, 6, 2)}`);
  const rows: Array<[string, (p: RemessoTotals["periods"]["all"]) => string]> = [
    ["Payments", (p) => count(p.payments)],
    ["Paid to recipients", (p) => usd(p.receivedUnits)],
    ["Remesso fees paid", (p) => usd(p.feeUnits)],
    ["Wallets paying", (p) => count(p.wallets)],
    ["Agent IDs registered", (p) => count(p.agentIds)],
  ];
  return `
  <section aria-labelledby="remesso">
    <h2 id="remesso">Remesso</h2>
    <div class="split">
      <div class="card">${table(["Measure", ...PERIODS.map((p) => p.label)], rows.map(([name, read]) => [name, ...PERIODS.map((p) => read(r.periods[p.key]))]))}</div>
      <div class="card"><h3>By kind, all time</h3>${table(
        ["Kind", "Payments", "Paid to recipients"],
        REMESSO_KINDS.map((k) => [REMESSO_KIND_NAMES[k], count(r.kinds[k].payments), usd(r.kinds[k].receivedUnits)]),
      )}</div>
    </div>
    <ul class="notes">
      <li>Every payment here was sent on Celo from a Bitdrum wallet, through Remesso's contract or, for x402, straight to the service. They're in "Sent through Bitdrum" at what their recipients got.</li>
      <li>Paid to recipients is what they got, in USDT as dollars. Remesso's 0.25% is on top, paid by the payer; x402 prices carry none. Bitdrum takes no fee on either.</li>
      <li>Tests between Bitdrum's own wallets are counted too.${r.inProgress ? ` ${plural(r.inProgress, "payment")} still on the way.` : ""}</li>
    </ul>
  </section>`;
}

/** What the cashback program reports for the page: counts and sums only. */
export interface CashbackTotals {
  wallet: string;
  wallet_usdt: number | null;
  paused: boolean;
  rules: { usd: number; min_deposit_usd: number; daily_usd: number; every_hours: number };
  paid_24h: { count: number; usd: number };
  paid_7d: { count: number; usd: number };
  paid_all: { count: number; usd: number };
  sending: number;
  failed: number;
}

function cashbackSection(c: CashbackTotals): string {
  const usdt = (n: number) => `${Number(n.toFixed(6))} USDT`;
  const r = c.rules;
  const low = c.wallet_usdt !== null && c.wallet_usdt < r.usd * 10;
  return `
  <section aria-labelledby="cashback">
    <h2 id="cashback">Cashback</h2>
    <div class="card">${table(
      ["Measure", "24 hours", "7 days", "All time"],
      [
        ["Cashbacks paid", count(c.paid_24h.count), count(c.paid_7d.count), count(c.paid_all.count)],
        ["USDT paid", usdt(c.paid_24h.usd), usdt(c.paid_7d.usd), usdt(c.paid_all.usd)],
      ],
    )}</div>
    <ul class="notes">
      <li>The cashback wallet <code>${c.wallet}</code> holds ${c.wallet_usdt === null ? "an unknown amount of" : usdt(c.wallet_usdt)} on Celo${low || c.paused ? ". <strong>Top it up: cashback stops when it runs out.</strong>" : "."} Its network fees come out of the same USDT.</li>
      <li>Each deposit of $${r.min_deposit_usd} or more earns ${r.usd} USDT, once every ${r.every_hours} hours per wallet, and at most $${r.daily_usd} is paid in any 24 hours.</li>
      ${c.sending || c.failed ? `<li>${plural(c.sending, "cashback")} still being sent, ${plural(c.failed, "cashback")} failed on Celo.</li>` : ""}
    </ul>
  </section>`;
}

/** Bitdrum's BNB account, which pays the Busha route's fees after moves from Stellar. */
function bnbGasSection(g: BnbGasStatus): string {
  const bnb = (n: number) => `${Number(n.toFixed(6))} BNB`;
  const worth = g.bnb !== null && g.usdPrice !== null ? ` (about $${(g.bnb * g.usdPrice).toFixed(2)})` : "";
  const left = g.topUpsLeft === null ? "an unknown number of" : count(g.topUpsLeft);
  return `
  <section aria-labelledby="bnb-gas">
    <h2 id="bnb-gas">BNB for Busha fees</h2>
    ${g.low ? `<p class="warn" role="status"><strong>Low: about ${left} top-ups left. Send BNB to <code>${g.address}</code> on BNB Smart Chain.</strong> When it runs out, moves from Stellar to BNB Smart Chain still arrive, but without BNB for the payout's fees.</p>` : ""}
    <ul class="notes">
      <li>The BNB account <code>${g.address}</code> holds ${g.bnb === null ? "an unknown amount of BNB" : bnb(g.bnb) + worth} on BNB Smart Chain.</li>
      <li>That covers ${left} top-ups at today's gas price${g.perTopUpBnb === null ? "" : `, at most ${bnb(g.perTopUpBnb)} each`}. Wallets that kept BNB from an earlier payout need less, so it usually goes further.</li>
      <li>${plural(g.sent24h, "top-up")} sent in the last 24 hours, of at most ${count(g.dailySends)}. Each one is paid back in USDC to the Stellar sponsor account, with the move's other fees.</li>
    </ul>
  </section>`;
}

export function renderTotals(t: Totals, cashback?: CashbackTotals, bnbGas?: BnbGasStatus): string {
  const all = t.periods.all;
  const stamp = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Lagos", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(t.at * 1000));
  const problems = [
    t.unreadWallets ? `${plural(t.unreadWallets, "wallet")} couldn't be read` : "",
    t.skippedRecords ? `${plural(t.skippedRecords, "record")} couldn't be added up` : "",
  ].filter(Boolean);
  const warning = problems.length
    ? `<p class="warn" role="status"><strong>These totals may be low.</strong> ${problems.join(" and ")}. Reload in a minute.</p>`
    : "";
  const feeValue = all.feesUsdt === 0n && all.feesCngn > 0n ? tokenFigure(all.feesCngn, "cNGN") : tokenFigure(all.feesUsdt, "USDT");
  const feeSub = all.feesUsdt > 0n && all.feesCngn > 0n ? `and ${token(all.feesCngn)} cNGN` : "collected so far";
  const sent = sentCents(all);
  const activeDays = t.days.filter((d) => d.payments || d.remessoPayments || d.payouts || d.swaps).reverse();
  const daily = activeDays.length
    ? table(
        ["Day", "Sent", "Payments", "Remesso", "Payouts", "Busha", "Paycrest", "Swaps", "USDT swapped"],
        activeDays.map((d) => [longDay(d.day), dollars(sentCents(d)), count(d.payments), count(d.remessoPayments), count(d.payouts), naira(d.kobo.busha), naira(d.kobo.paycrest), count(d.swaps), token(d.swappedUsdt)]),
      )
    : `<p class="empty">No payments, swaps or payouts in the last ${CHART_DAYS} days.</p>`;
  const estimates = [
    t.unpricedPayments
      ? `<li>${plural(t.unpricedPayments, "payment")} had no dollar price when made, so ${t.unpricedPayments === 1 ? "it's" : "they're"} counted but not in the dollar total.</li>`
      : "",
    t.estimatedPayouts
      ? `<li>${plural(t.estimatedPayouts, "Busha payout")} from before 24 November 2026 had no recorded dollar value, so ${t.estimatedPayouts === 1 ? "it's" : "they're"} converted at ₦${count(Number(OLD_BUSHA_NAIRA_PER_USD))} per dollar.</li>`
      : "",
  ].join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#17140f">
<title>Totals · Bitdrum</title>
<link rel="icon" href="/assets/favicon.png" type="image/png">
<link rel="stylesheet" href="/assets/brand.css">
<style>${STYLE}</style>
</head>
<body>
<header class="top"><div class="wrap">
  <a class="lockup" href="/"><img class="mark" src="/assets/favicon.png" alt="" width="26" height="26"><span class="wordmark">bitdrum</span></a>
  <span class="stamp">Updated ${stamp} WAT</span>
</div></header>
<main class="wrap">
  <h1>Totals</h1>
  <p class="intro">Every wallet added together. This page lists no individual wallet.</p>
  ${warning}
  <article class="card hero"><p class="label">Sent through Bitdrum</p><p class="value">$${headline(sent, 2, fixed(sent, 2, 2))}</p><p class="sub">${plural(all.payments, "payment")}, ${plural(all.remessoPayments, "Remesso payment")} and ${plural(all.payouts, "payout")} to banks, in dollars when each was made</p></article>
  <div class="kpis">
    ${kpi("Paid to banks", `₦${headline(all.paidKobo, 2, fixed(all.paidKobo, 2, 0))}`, plural(all.payouts, "payout"))}
    ${kpi("Swapped", tokenFigure(all.swappedUsdt, "USDT"), plural(all.swaps, "swap"))}
    ${kpi("Bitdrum fees earned", feeValue, feeSub)}
    ${kpi("Wallets", count(t.wallets), `${count(t.periods.week.connectedWallets)} connected in 7 days`)}
  </div>
  <p class="open">In progress now: <b>${plural(t.inProgress.payments, "payment")}</b>, <b>${plural(t.inProgress.payouts, "payout")}</b> and <b>${plural(t.inProgress.swaps, "swap")}</b></p>

  <section aria-labelledby="by-period">
    <h2 id="by-period">By period</h2>
    <div class="card">${table(["Measure", ...PERIODS.map((p) => p.label)], PERIOD_ROWS.map(([name, read]) => [name, ...PERIODS.map((p) => read(t.periods[p.key]))]))}</div>
  </section>

  <section aria-labelledby="by-day">
    <h2 id="by-day">By day</h2>
    <div class="charts">
      ${columnChart({ title: "Sent through Bitdrum", caption: `Dollars per day, last ${CHART_DAYS} days`, prefix: "$", series: [{ name: "Payments", cls: "s7" }, { name: "Remesso", cls: "s3" }, { name: "Payouts to banks", cls: "s4" }], days: t.days.map(sentDay) })}
      ${columnChart({ title: "Paid to banks", caption: `Naira per day, last ${CHART_DAYS} days`, prefix: "₦", series: [{ name: "Busha", cls: "s1" }, { name: "Paycrest", cls: "s2" }], days: t.days.map(payoutDay) })}
      ${columnChart({ title: "USDT swapped", caption: `USDT per day, last ${CHART_DAYS} days`, prefix: "", series: [{ name: "Swapped", cls: "s3" }], days: t.days.map(swapDay) })}
    </div>
    <details class="card"><summary>Daily numbers</summary>${daily}</details>
  </section>

  <section aria-labelledby="by-route">
    <h2 id="by-route">By route and network</h2>
    <div class="split">
      <div class="card"><h3>Payout route</h3>${table(
        ["Route", "Payouts", "Paid to banks", "Fees"],
        (["busha", "paycrest"] as const).map((id) => {
          const r = t.routes[id];
          return [id === "busha" ? "Busha" : "Paycrest", count(r.payouts), naira(r.paidKobo), id === "busha" ? `${token(r.feesCngn)} cNGN` : `${token(r.feesUsdt)} USDT`];
        }),
      )}</div>
      <div class="card"><h3>Network</h3>${table(
        ["Network", "Payouts", "Paid to banks", "Swaps", "USDT swapped"],
        [...t.networks].map(([id, n]) => [networkName(id), count(n.payouts), naira(n.paidKobo), count(n.swaps), token(n.swappedUsdt)]),
      )}</div>
    </div>
  </section>

  ${remessoSection(t.remesso)}
  ${cashback ? cashbackSection(cashback) : ""}
  ${bnbGas ? bnbGasSection(bnbGas) : ""}

  <section aria-labelledby="reading">
    <h2 id="reading">How to read this</h2>
    <ul class="notes">
      <li>Sent through Bitdrum adds up payments that reached their recipient, Remesso and x402 payments, and payouts that reached the bank, in dollars at the price Bitdrum quoted when each was made. Swaps convert money inside one wallet, so they aren't added.</li>
      <li>A payout counts once Bitdrum has seen that the bank was paid. Until then it's under "In progress".</li>
      ${estimates}
      <li>Busha payouts start with a swap, so don't add swaps and payouts together.</li>
      <li>Fees count only once they've been collected. Days run on Nigerian time.</li>
    </ul>
  </section>
</main>
</body>
</html>`;
}
