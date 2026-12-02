import { SWAP_NOTES, swapCatalog } from "../wallet/swap-pairs.js";

/**
 * The public list of every swap Bitdrum offers, from the same pinned list the
 * swap code checks against, so the page can't promise a pair the wallet
 * wouldn't run. Plain HTML: no script.
 */

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const STYLE = `
  .wrap { width:100%; max-width:960px; margin:0 auto; padding:0 16px; }
  .top { border-bottom:1px solid var(--line); background:var(--surface); }
  .top .wrap { display:flex; align-items:center; justify-content:space-between; gap:16px; min-height:64px; }
  .top .lockup { font-size:21px; }
  .top .home { color:var(--muted); font-size:15px; font-weight:500; }
  main.wrap { padding-top:36px; padding-bottom:64px; }
  h1 { margin:0 0 10px; font-size:clamp(38px,8vw,56px); }
  .intro { max-width:640px; color:var(--body); }
  .intro + .intro { margin-top:10px; }
  .ask { margin-top:18px; }
  section { margin-top:36px; }
  h2 { margin:0 0 6px; font-size:26px; color:var(--ink); }
  .sub { margin-bottom:14px; color:var(--muted); }
  table { width:100%; border-collapse:collapse; font-size:15px; }
  th, td { padding:12px 16px; border-top:1px solid var(--line); text-align:left; vertical-align:top; }
  thead th { border-top:0; color:var(--muted); font-size:13px; font-weight:600; }
  .sym { color:var(--ink); font-family:var(--mono); font-weight:700; white-space:nowrap; }
  .what { color:var(--body); }
  .with { color:var(--ink); }
  .addr { font-family:var(--mono); font-size:12.5px; white-space:nowrap; }
  .addr a { color:var(--muted); text-decoration:underline; text-underline-offset:2px; }
  .addr a:hover { color:var(--ink); }
  .notes { margin:0; padding-left:20px; color:var(--body); }
  .notes li + li { margin-top:8px; }
  .foot { margin-top:40px; color:var(--muted); font-size:14px; }
  .foot a { color:var(--muted); text-decoration:underline; text-underline-offset:2px; }
  @media (max-width:700px) {
    table, tbody { display:block; }
    thead { display:none; }
    tr { display:grid; gap:4px; padding:14px 16px; border-top:1px solid var(--line); }
    tbody tr:first-child { border-top:0; }
    th, td { padding:0; border:0; }
    td::before { content:attr(data-label); display:block; color:var(--muted); font:12px/1.4 var(--sans); }
    .addr { white-space:normal; overflow-wrap:anywhere; }
    td.what::before { display:none; }
  }
`;

/** Renders once at startup: the list only changes with a release. */
export function swapsPage(): string {
  const catalog = swapCatalog();
  const sections = catalog
    .map((c) => {
      const rows = c.tokens
        .map((t) => {
          const others = c.tokens.length - 1;
          const partners = t.swapsWith.length === others && others > 2 ? "Every other token here" : t.swapsWith.join(", ");
          const what = t.note ? `${t.name}. ${t.note}` : t.name;
          const contract = t.contract && t.explorer ? `<a href="${esc(t.explorer)}" rel="noopener noreferrer" target="_blank">${esc(t.contract)}</a>` : esc("None: it's the network's own coin");
          return `<tr><th scope="row" class="sym">${esc(t.symbol)}</th><td class="what">${esc(what)}</td><td class="with" data-label="Swaps with">${esc(partners)}</td><td class="addr" data-label="Contract">${contract}</td></tr>`;
        })
        .join("");
      const count = c.pairs.length === 1 ? `One pair: ${esc(c.pairs[0]!)}.` : `${c.pairs.length} pairs between ${c.tokens.length} tokens.`;
      return `<section aria-labelledby="chain-${esc(c.chain)}">
    <h2 id="chain-${esc(c.chain)}">${esc(c.name)}</h2>
    <p class="sub">${count}</p>
    <div class="card"><table><thead><tr><th scope="col">Token</th><th scope="col">What it is</th><th scope="col">Swaps with</th><th scope="col">Contract</th></tr></thead><tbody>${rows}</tbody></table></div>
  </section>`;
    })
    .join("\n  ");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Supported swaps · Bitdrum</title>
<meta name="description" content="Every token you can swap in a Bitdrum wallet, by chain, with its contract address.">
<meta name="theme-color" content="#17140f">
<link rel="icon" href="/assets/favicon.png" type="image/png">
<link rel="stylesheet" href="/assets/brand.css">
<style>${STYLE}</style>
</head>
<body>
<header class="top"><div class="wrap">
  <a class="lockup" href="/"><img class="mark" src="/assets/favicon.png" alt="" width="26" height="26"><span class="wordmark">bitdrum</span></a>
  <a class="home" href="/">Home</a>
</div></header>
<main class="wrap">
  <h1>Supported swaps</h1>
  <p class="intro">Swap between these tokens inside your Bitdrum wallet, through Textile FX, or Uniswap where Textile has no price. Your tokens stay in your wallet until the swap settles in one transaction.</p>
  <p class="intro ask">Ask Claude, for example: <strong>"Swap 10 USDT to cNGN on Celo."</strong> You approve the amount and the least you'll get with your passkey.</p>
  ${sections}
  <section aria-labelledby="good-to-know">
    <h2 id="good-to-know">Good to know</h2>
    <ul class="notes">${SWAP_NOTES.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>
  </section>
  <p class="foot"><a href="/">Bitdrum home</a> · <a href="/privacy">Privacy policy</a></p>
</main>
</body>
</html>`;
}
