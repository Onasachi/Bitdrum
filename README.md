# Bitdrum

**Your AI agent pays people in sats, Bitcoin USD or USD₮, and only when you approve with Face ID.**

Bitdrum is an [MCP](https://modelcontextprotocol.io) server that gives Claude (or any MCP client) a self-custodial wallet. You ask Claude to pay someone; Bitdrum quotes it, you approve it with your passkey, and the money arrives in seconds.

It runs on two stacks: [Breez SDK – Spark](https://sdk-doc-spark.breez.technology/) for Lightning, Spark and Bitcoin on-chain, and [Tether's Wallet Development Kit](https://wdk.tether.io/) for USD₮ on Tron and 21 EVM chains.

**Try it:** open **[bitdrum.xyz](https://bitdrum.xyz)**, or add this connector in Claude:

```
https://bitdrum.xyz/mcp
```

Built for the Bitcoin Build-a-thon 2026, Track 1 (Greenfield). Its Solana token checks and swaps were added for [Long Tail](https://superteam.fun/earn/hackathon/long-tail), CoinGecko and Superteam's Solana hackathon: see [what's new for Long Tail](#long-tail-hackathon-coingecko--superteam-115-december-2026) and the [2-minute demo](https://youtu.be/_gh0NQbx4-Y).

## Three balances: sats, Bitcoin USD and USD₮

Sats and Bitcoin USD live in the same wallet and both pay out over Lightning. USD₮ is held separately, per chain, and is spent directly on that chain.

| | **Sats** (default) | **Bitcoin USD (USDB)** |
|---|---|---|
| What it is | Bitcoin, in satoshis (1 BTC = 100,000,000 sats) | A US-dollar stablecoin on Spark, Bitcoin's layer 2, held through Breez's **Stable Balance** |
| Why you'd hold it | Bitcoin-native, no conversion | Your balance doesn't move with the BTC price |
| How you pay | Amounts in sats: *"Send Amaka 5,000 sats"* | Amounts in dollars: *"Pay the contractor $3"* |
| What goes over the wire | Sats, over Lightning or Spark | Still sats over Lightning: USDB converts to sats automatically at payment time |
| Network | Mainnet and regtest | Mainnet only |

**How amounts are shown.** The balance, every quote, the Face ID approval screen and every receipt show **both units**, at the live BTC/USD rate from Breez. For example:

```
Balance     sats: 18,950 · bitcoin_usd: 12.40 · holding: sats · total_usd: 31.35
Approval    Pay 3,012 sats (≈ $3.00)
            To: Amaka · amaka@getalby.com
            Network fee: ~3 sats
Receipt     Amount     : 3,012 sats ($3.00 @ $99,602.00/BTC)
            Network fee: 3 sats
            Preimage   : 9f2c…
```

**Switching.** *"Hold my balance in Bitcoin USD"* converts your sats to USDB; *"Switch back to sats"* converts it back. Each switch needs your Face ID, because it moves value between BTC and USDB and costs a small conversion fee. Paying from a USDB balance needs no extra step: Bitdrum converts just enough to sats when you pay.

**Dollar amounts without holding dollars.** You can ask for a dollar amount ("pay $5") while holding sats. Bitdrum converts at the live rate and shows the sats amount before you approve.

### USD₮, on Tether's WDK

Bitdrum can also hold USD₮ itself, through [Tether's Wallet Development Kit](https://wdk.tether.io/). These balances are separate from your sats and are not part of the totals above: each one is spent on its own chain, with no conversion and no Bitdrum fee.

| | **Tron USD₮** | **EVM USD₮** |
|---|---|---|
| Module | `@tetherto/wdk-wallet-tron-gasfree` | `@tetherto/wdk-wallet-evm` |
| Chains | Tron (Nile on regtest) | 21 chains from one address, **Plasma** and **Stable** among them |
| Gas | None: GasFree pays the TRC-20 transfer and takes its fee in USD₮, so you never hold TRX | The chain's own gas coin — or USD₮ itself on Celo, via CIP-64 |
| How you pay | *"Send Kofi 20 USD₮ on Tron"* | *"Send Kofi 20 USD₮ on Plasma"* |
| Settlement | Read back through Tether's WDK Indexer | Read back from the chain |

Both are off until you configure them (see [Configuration](#configuration)). Your passkey derives the key for these wallets exactly as it does for the Lightning wallet, so the same recovery phrase restores them (see [Back up your wallet](#back-up-your-wallet)).

### Swaps, through Textile and Uniswap

With a [Textile](https://fx-docs.textilecredit.com/) API key, Bitdrum can swap inside your wallet along every corridor Textile FX runs on BNB Smart Chain and Celo. On BNB Smart Chain that's USD₮ and cNGN (a Naira stablecoin), and Bitdrum also buys BNB with USD₮ there through Uniswap. On Celo it's USD₮ against cNGN, USDC, USAT, CELO, WETH, G$ (GoodDollar), wARS, wBRL, wCOP, COPM, wMXN, IDRX, VGBP and VCHF, plus cNGN against G$. Other pairs take two swaps through USD₮, and Textile's market makers decide which directions they quote at any moment. The hosted service lists every pair at `/swaps`, and the `list_swaps` tool gives Claude the same list. You approve the amount and the least you'll receive with Face ID, every time. The price comes from Textile's market makers and settles in one on-chain transaction, so a swap either happens in full or not at all.

Textile sends back the transaction to sign, and Bitdrum doesn't take its word for it: it checks that the transaction calls Textile's known contract, spends no more than you approved and pays you at least your minimum, then simulates it before signing. It also compares Textile's price with independent market prices and refuses one more than 2% worse. Swaps are off until you set `TEXTILE_LIVE_API`.

On Celo, when Textile's market makers have no price for a swap, or only one more than 2% below the market, Bitdrum prices it on Uniswap v3 instead. It reads Uniswap's own contracts through the Celo node, with no API in between, and tries routes of up to four pools through USD₮, USDC, USDm, USDGLO and CELO. That price must pass the same 2% check, and the approval screen says the swap goes through Uniswap. Bitdrum writes that transaction itself: one exact-input swap on Uniswap's pinned router, along pinned tokens only, paying your wallet at least your minimum or reverting. Its token approval covers exactly the amount being swapped.

G$ is held to 10% instead of 2%. Celo's Uniswap pools pay about 7% less for G$ than CoinGecko's price at every size, so selling G$ could never pass 2%. When a quote is more than 2% under the market, the quote and the approval screen say by how much.

On BNB Smart Chain, USD₮ to BNB goes through Uniswap v3 only, as Textile doesn't trade BNB. The swap pays Uniswap's pinned router, which unwraps the WBNB in the same transaction, so BNB itself arrives in your wallet, at least your minimum, or nothing moves. The approval screen and the passkey page accept only that exact call. Selling BNB isn't offered. Its network fee is paid in BNB too, so a wallet with none can't buy its first BNB this way. Moving USD₮ over from Celo with `quote_bridge` brings some.

A quote works before the tokens arrive. It gives the price right now and what to send, the network fee included, so nobody sends a token Bitdrum can't swap.

### Solana: check a token, then swap it through Jupiter

Every wallet also has a Solana address, from the same recovery phrase at Phantom's path (`m/44'/501'/0'/0'`), so the same 12 words open it in Phantom, Solflare or Backpack. `get_balance` shows its SOL and tokens, priced by CoinGecko, and `fund_wallet` with method `solana` gives the address.

`check_solana_token` checks any Solana token before you buy it. From Solana itself it reads whether anyone can still create more of the token (its mint authority) or freeze holders' tokens (its freeze authority). From [CoinGecko's on-chain API](https://docs.coingecko.com/) it takes the price, liquidity and top pools, the number of holders and how much the 10 largest own, GeckoTerminal's trust score and the honeypot flag. Every figure comes with its source link. Given a name instead of a mint address, it lists the matching tokens, most liquid first, because scam tokens copy names.

Bitdrum refuses to buy a token whose issuer can freeze it, one CoinGecko flags as a honeypot, one CoinGecko can't price, one with under $10,000 in its pools, or one on the Token-2022 program, whose issuers can add transfer fees or take tokens back. The approval screen warns you when someone can still create more of it, when its 10 largest holders own over half, when GeckoTerminal scores it under 30, or when its developer holds over 10%. USDC and USDT are exempt from the authority rules: Circle and Tether hold those powers by design.

`quote_solana_swap` prices a swap through [Jupiter](https://jup.ag) and holds it to CoinGecko's market price: Bitdrum refuses a route that pays more than 2% under what CoinGecko's prices say the same amount is worth. You approve with Face ID the amount, a minimum 1% under the quote, the market rate and the token check. Bitdrum then takes a fresh route held to that minimum, and checks the transaction Jupiter builds instruction by instruction before signing it. The transaction may only spend the approved amount from your account, pay your own account at least the minimum, open your own token accounts, wrap exactly the SOL being sold, and take no platform fee. Bitdrum then simulates it on Solana and checks what it would do to your balances. Only then does it sign and send it, and the receipt links the transaction on Solscan.

Solana's network fees are paid in SOL, so a wallet needs a little SOL first, even to swap other tokens.

`quote_solana_send` then `solana_send` send SOL, USDT, USDC or another Solana token from the wallet's Solana address to someone else's. Bitdrum builds the transfer itself and sends only to wallet addresses: it refuses token accounts and programs' addresses, where funds can be lost. If the recipient has never held the token, Bitdrum opens their account for it, and this wallet pays Solana's rent for it (about 0.0015 SOL). You approve with Face ID the amount and the whole address. Bitdrum then simulates the transfer and signs it only if exactly that amount leaves your wallet and reaches theirs, so a token that takes a fee on transfers is refused rather than sent short.

With moves between networks on (`BITDRUM_BRIDGE`), `quote_bridge` with `to: solana` funds the Solana address from USDT on Celo or BNB Smart Chain, through [Layerswap](https://layerswap.io). The USDT arrives there as Solana USDT. When the wallet holds less than 0.005 SOL, about 0.50 USDT of the amount arrives as SOL for fees, and Bitdrum refuses that SOL if CoinGecko's price values it at under 90% of what it costs. You approve the amount, the least that arrives, the SOL and your Solana address with Face ID. Bitdrum checks the swap Layerswap creates and its deposit before sending any USDT, and reads what arrived from Solana itself. Layerswap's fee to Solana was about 0.18 USDT plus 0.2% from Celo in December 2026, and 0.11 USDT more with SOL for fees. Bitdrum doesn't move USDT away from Solana.

### Stellar: USDC from any Stellar wallet or exchange, to Naira

With `BITDRUM_STELLAR` on, every wallet also has its own Stellar address, from the same recovery phrase at Stellar's standard path (SEP-0005, `m/44'/148'/0'`), so the same 12 words open it in LOBSTR, Freighter or xBull. It's a plain Stellar account (G…), so people can pay USDC into it from any phone wallet or exchange app, with no memo.

`fund_wallet` with method `stellar` opens the address on first use. Cracked Studios' sponsor account (`STELLAR_SPONSOR_SECRET`) creates it with a USDC trustline and holds its XLM reserve (1.5 XLM), and pays its network fees later, so the wallet needs no XLM. The sponsor never signs for the address: it only pays, and is paid back in USDC out of the moves (below). `get_balance` shows its USDC.

`quote_bridge` with `from: stellar` moves that USDC through [Layerswap](https://layerswap.io) to the wallet's own address on BNB Smart Chain (`to: bsc`), where the Busha payout runs, or on Celo (`to: celo`), where the Paycrest payout runs, arriving as USDT. On Stellar, Layerswap's deposit is one call to its contract. Bitdrum checks the swap Layerswap creates (its contract, receiving account, tag, token and amount, each pinned or matched to the approval), then simulates the call on Stellar and signs it only if it authorizes exactly one USDC transfer of the approved amount to Layerswap's receiving account. It reads the USDT that arrives from Celo itself, and a refund from Stellar. Layerswap's fee was about 0.06 USDC plus 0.07% to Celo in December 2026 (10 USDC gave 9.93 USDT), and about 0.08 USDC to BNB Smart Chain (5 USDC gave 4.92 USDT).

Layerswap adds no gas from Stellar, and the Busha payout's swap and transfer on BNB Smart Chain need BNB. So when the wallet holds too little there (less than 1M gas at the current price), Bitdrum's own BNB account (`BSC_GAS_SPONSOR_KEY`) sends it what's missing, once the move's pay-back has reached the sponsor, so a move that never went out or wasn't paid for gets none. The wallet pays for that BNB and its sending, at CoinGecko's BNB price, in the same USDC pay-back, on its own line in the approval and on the receipt. No one send is over 0.005 BNB, and at most `BSC_GAS_DAILY_SENDS` go out a day. The server spends from that account without asking anyone, so keep little in it. The same account covers everything that starts on BNB Smart Chain: Busha and Paycrest payouts, swaps, moves to other networks, bills and USDT sends. When the wallet holds too little BNB, the quote adds what's missing, and after the approval Bitdrum sends it and the wallet pays it back in USDT before anything else, so Bitdrum is paid before the wallet spends anything. Selling USDT, the pay-back comes out of the amount; selling cNGN for USDT, out of the USDT bought, right after the swap. Wallets that sign only in your browser approve the pay-back in the same approval. The totals page (`/admin/`) shows its balance and how many top-ups that covers at today's gas price, with a warning under 20, and the server log warns once when it gets that low.

Self's ID check for Paycrest has so far refused national ID cards (a Nigerian one, December 2026) and passed passports. So `compare_naira_routes` lists Busha first, as recommended, until the human says they have a passport or has passed Self's check, and the agent is told to ask about a passport before choosing where to move Stellar USDC.

Each move pays the sponsor back what it spent, in USDC out of the amount moved, at XLM's price on Stellar's own exchange: the move's network fees (counted as 0.006 XLM, about $0.0008), and on the first move from the address the reserve it locked to open it (1.5 XLM, about $0.18 in December 2026). The ledger records who sponsors each address and trustline, so only what this sponsor actually holds is charged, and once a pay-back from the address has reached the sponsor the reserve isn't charged again. The human sees it in the approval and on the receipt. Bitdrum's own fee, 0.5% of what Layerswap moves (`STELLAR_FEE_PCT`), goes to the sponsor account in the same payment and is shown on its own line. It's paid in its own transaction only after the deposit to Layerswap has landed, so a move that never went out costs nothing. Wallets that sign only in your browser (`BITDRUM_SELF_CUSTODY`) don't get Stellar yet.

With `COINGECKO_API_KEY`, Bitdrum uses CoinGecko's paid API. Without one, or once the key stops working, it uses GeckoTerminal's free API, which serves the same on-chain data. Solana is off until you set `BITDRUM_SOLANA`. Wallets that sign only in your browser (`BITDRUM_SELF_CUSTODY`) don't get Solana yet.

### Naira payouts, through Textile and Busha

With swaps on and `BITDRUM_NAIRA_PAYOUTS=on`, Bitdrum can send cNGN on BNB Smart Chain to a Nigerian bank account. Busha needs to know who is sending, so the first time you fill in your name, email, phone, date of birth and home address on your Bitdrum page and confirm them with your passkey. Busha must then verify your ID: your passkey opens the link to its verification page, where you give it a government ID and a selfie. After that, for each payout you see the account holder's name, the amount and the least the bank will receive, and approve with your passkey, which also accepts [Busha's terms](https://busha.io/terms-of-use). Only then does Bitdrum book the payout, check the booking against what you approved, and send the cNGN.

Bitdrum keeps the transaction hash, the amounts, the status and Textile's transfer ID. Your agent never sees your details, and Bitdrum stores none of them: Textile keeps your name, email and phone, and your date of birth and address go on to Busha. Your ID and selfie go from your browser to Busha's page and never reach Bitdrum or your agent. Bitdrum doesn't store the recipient's bank details: they pass through to Textile for that one payout. Payouts count against your spending limits. If Busha can't deliver, it returns the cNGN to your wallet.

**From USDT, through Paycrest.** With `BITDRUM_PAYCREST` set, Bitdrum can also send USDT on Celo or BNB Smart Chain straight to a Nigerian bank, with no cNGN step. Paycrest leaves customer checks to the businesses using it, so whoever operates the server carries that duty, and Bitdrum asks each sender for a one-time ID check with Self before any quote on this route. The check runs with `SELF_API_KEY`, `SELF_FLOW_ID` and `SELF_WEBHOOK_SECRET` set, and Self's webhook pointed at `/webhooks/self`; without them the route gives no quotes. The human starts it with `paycrest_verify_identity`, which leads them from their Bitdrum page to the Self app. Each wallet can send at most 1,000 USDT this way in any 24 hours, fees included, and a refunded payout doesn't count. `compare_naira_routes` shows what Busha and Paycrest would each pay for the same USDT, with every fee, and the human chooses. You see the account holder's name, the Naira, Paycrest's fee and any Bitdrum fee, and approve with your passkey. Only then does Bitdrum create the order, check it against what you approved, and send the exact deposit. If Paycrest can't deliver, the USDT comes back to your wallet, minus Paycrest's fee.

Set `BITDRUM_PAYCREST` to a comma list of wallet addresses to try it on those wallets only, or to `on` for everyone. Bitdrum checks every open Paycrest payout once a minute with the API key, so a payout finishes even when no one asks about it. Paycrest's webhook, `https://your-host/webhooks/paycrest` in Settings > Webhooks on its dashboard, is optional and needs `PAYCREST_API_SECRET`. Leave the fee in Paycrest's dashboard empty: Bitdrum sets its fee on each order and refuses an order carrying a fee you didn't approve.

**Bills: airtime, data, TV and electricity.** In hosted mode, with `BITDRUM_BILLS` set, Cracked Studios pays Nigerian bills through FalconPay, paid in USDT on Celo or BNB Smart Chain: airtime and data bundles on MTN, Airtel, Glo and 9mobile, DStv, GOtv and StarTimes packages, and electricity from the distribution companies FalconPay serves, prepaid or postpaid. `bill_options` lists the providers and the data and TV plans. `quote_bill` checks the account (a smartcard or meter with its provider, which gives a name for it), prices the bill at Paycrest's public rate for selling USDT and checks that FalconPay can pay it now. A plan is always charged at its own price from FalconPay's plan list. The human approves the account, the provider, the name the provider gave and the USDT price with their passkey. The USDT goes first, to Cracked Studios' bills wallet, and only once it has arrived does Bitdrum pay the bill from the company's FalconPay balance. A prepaid meter's token comes back in the result and on the receipt. If FalconPay declines or can't deliver, the same USDT goes back from the bills wallet. One bill is ₦50 to ₦50,000, within the provider's own range, and a wallet can spend at most ₦100,000 on bills in any 24 hours. Bitdrum keeps the full account and phone numbers only until FalconPay has the purchase, then just the account's last four digits.

Set `BITDRUM_BILLS` to a comma list of wallet addresses to try it on those wallets only, or to `on` for everyone. It needs `FALCONPAY_SECRET_KEY` and `BITDRUM_BILLS_KEY`, the private key of the bills wallet. The server spends from that wallet without asking anyone, but only to send a payment back to the wallet that made it, so sweep it often and keep a little CELO and BNB in it for refunds' network fees. FalconPay pays bills only once a live webhook is registered: add `https://your-host/webhooks/falconpay` in FalconPay's Developer Portal and put the secret it shows as `FALCONPAY_WEBHOOK_SECRET`. Bitdrum checks every open bill once a minute either way, and reads what an event says back from FalconPay rather than trusting it. `BITDRUM_AIRTIME` and `BITDRUM_AIRTIME_KEY`, the names from when only airtime was sold, still work.

- *"Send 5,000 cNGN to my GTBank account."* (when payouts are enabled)
- *"Send 10 USDT from Celo to my GTBank account."* (when the Paycrest route is enabled)
- *"Buy ₦1,000 MTN airtime for 08031234567."* (when bills are enabled)
- *"Pay my GOtv: smartcard 7023456789, the Gotv Easy package."* (when bills are enabled)
- *"Buy ₦5,000 of electricity for my Kaduna Electric prepaid meter."* (when bills are enabled)

## What you can ask Claude

- *"What's my Bitdrum balance?"* (in sats and Bitcoin USD)
- *"Fund my wallet with 20,000 sats over Lightning."* (or an on-chain / Spark address)
- *"Save Amaka as a payee, her Lightning address is amaka@…"*
- *"Send Amaka 5,000 sats for the logo revisions."* or *"Pay Amaka $3."*
- *"Send Kofi 20 USD₮ on Tron."* (from your Tron USD₮ balance — no TRX needed)
- *"Send Kofi 20 USD₮ on Plasma."* (from your EVM USD₮ balance, one address across 21 chains)
- *"Send Kofi 20 USDC on Base."* (stablecoin payout converted from your sats)
- *"Swap 20 USDT to cNGN on BNB Chain."* (when swaps are enabled)
- *"Show me the receipt."* (with the Lightning preimage as proof of payment)
- *"Do I have any on-chain deposits waiting?"*

## Get started

1. **Add the connector** on claude.ai (web or desktop): *Settings → Connectors → Add custom connector* → `https://bitdrum.xyz/mcp` → Authentication **Sign in now** → **Connect**.
2. **Create your wallet:** Bitdrum opens; tap **Create my wallet** and confirm with Face ID (or Touch ID / a security key). Your passkey *is* your wallet key, and Bitdrum then offers a recovery phrase to save in case you lose it. Already have a wallet? Tap **Sign in**.
3. **Say "Bitdrum help"** in a new chat for a guided menu (below). It works anywhere Claude runs, including the Claude iPhone and Android apps. When Claude needs your approval, it gives you a link; tap it and confirm with Face ID.

Requires a passkey with PRF support: iOS 18+, recent Chrome, Safari or Edge; iCloud Keychain, Google Password Manager, 1Password or a FIDO2 key.

## Built-in tutorial

New to Bitdrum? Say **"Bitdrum help"**, **"menu"** or **"what can you do?"**. Claude also offers this when you first connect. You get your wallet at a glance, the best next step, and a numbered menu:

```
Your wallet: 0 sats · Bitcoin USD $0.00
Start here:  Top up with Lightning

1. Check my balance
2. Top up with Lightning
3. Pay someone
4. Save someone to pay
5. Show my receive addresses
6. Hold Bitcoin USD instead of sats
7. Send USDC or USDT to another chain
8. Receipts and history
9. Safety limits
```

Each option comes with the exact phrase to say, e.g. *"Create a Lightning invoice for 5,000 sats"*. The suggested step follows your wallet: an empty wallet starts with **top up**, a funded one with **save someone to pay**, then **pay someone**, then **receipts**. If your wallet is locked, the unlock link comes first.

**Ready-made prompts.** In apps with a prompt picker (on claude.ai and Claude Desktop: **+ → Bitdrum**), pick a task and fill in the blanks:

| Prompt | You enter |
|---|---|
| Get started with Bitdrum | — |
| Check my balance | — |
| Top up with Lightning | an amount, e.g. `5000 sats` or `$5` |
| Pay someone | who, the amount, an optional note |
| Receipts and history | — |
| Hold Bitcoin USD | — |

## How it works

```
Claude (web, desktop, iOS, Android)
   │  MCP over HTTPS, OAuth sign-in
   ▼
Bitdrum server  ── bitdrum.xyz ─────────────────────────────────────────┐
   │  per-user wallet · policy engine (limits, payees) · quotes ·        │
   │  receipts · audit log (SQLite)                                      │
   ├──▶ Breez SDK – Spark ──▶ Lightning · Spark (sats, USDB) · on-chain  │
   └──▶ Tether WDK ─────────▶ USD₮ on Tron (GasFree) · 21 EVM chains     │
                                                                         │
Passkey page on bitdrum.xyz ◀── you approve with Face ID ────────────────┘
```

**Keys.** Your wallet's seed is derived from your passkey (WebAuthn PRF) every time the wallet unlocks, and is never written to disk. The approval authority is a second PRF output, held in memory for the session. The passkey is bound to `bitdrum.xyz`.

On the Breez backend this uses Breez's passkey login, which needs two ceremonies. The WDK backend uses Bitdrum's own signer instead: a plain WebAuthn registration, then **one** assertion that evaluates two PRF salts — the approval salt, and `bitdrum/passkey-wallet/v1`, whose 32 bytes are used directly as BIP39 entropy. The wallet is therefore 24 standard words that any BIP39 wallet can restore, WDK included, while nothing is stored and there is nothing to write down. One prompt instead of two, and the wallet key and the approval proof come from the same signed ceremony.

**USD₮ on Tether's WDK.** Your USD₮ balances are opened from that same passkey-derived seed. `@tetherto/wdk-wallet-evm` holds USD₮ at one address (`m/44'/60'/0'/0/0`) across 21 EVM chains, Plasma and Stable included, and on Celo can pay the network fee in USD₮ itself through CIP-64. `@tetherto/wdk-wallet-tron-gasfree` sends TRC-20 USD₮ from a GasFree address without you ever holding TRX, taking its fee in USD₮; sends are journaled on disk before submission, because a GasFree authorization carries a nonce and a five-minute deadline and a blind retry would be a second payment. Tron settlement is confirmed through Tether's WDK Indexer.

**Approvals.** By default, you approve each payment on the Bitdrum page with your passkey, after checking its amount, payee, address and network fee, each in its own labelled row. Hosted payments covered by automatic-payment settings you previously approved can go out without another prompt, including from a newly connected app. Text your agent writes (a memo, a payee's name) can only fill a value: it must be one line, with no control or invisible characters, so it can't pose as another row. Each approval is a WebAuthn assertion: your authenticator signs a challenge that covers exactly the prompt you see, and the server checks that signature against your passkey's public key and the approval key only your authenticator can produce. An agent that read a malicious web page can't approve for you, even if it sees the link, and an old approval can't be replayed for a new payment. Raising limits, switching between sats and Bitcoin USD, and claiming on-chain deposits need the same approval.

**The link.** Claude passes you the page link, so assume the agent knows it too. Holding it lets a client see a prompt, or claim and decline it (which an agent could do anyway by not passing the link on), but not fake anything: approvals must reproduce your enrolled approval key, an unlock must derive the wallet your passkey created (checked against a commitment stored at sign-up), and a prompt can only be answered by the page that claimed it. Wallets are only created through sign-up, never through a link from the agent.

**Limits.** A per-payment limit and a rolling 24-hour limit (each 1,700,000 sats for a new wallet, about $1,000 in November 2026) are checked at quote time and again right before sending. Tightening applies at once; raising needs your passkey. Dollar limits are converted to sats at the live rate. No approval can lift them past hard ceilings: 10,000,000 sats (0.1 BTC) per payment and per day, and at most 100,000 sats per payment without asking.

**Auto-approve.** Off by default. If you turn it on, small payments go out without asking only to payees *you* approved: the approval that turns it on lists the payees it covers, and while it's on, saving a new payee needs your passkey. Your agent can still save payees, but saving one earns it no trust. When Bitdrum runs as your agent's local MCP server (stdio), auto-approve stays off: there the agent could edit the stored settings, so every payment asks you.

**Sign-in.** One connector URL for everyone, with OAuth following the MCP authorization spec: protected resource metadata (RFC 9728), server metadata (RFC 8414), dynamic client registration (RFC 7591), PKCE S256 only, single-use codes, 24 h access tokens and rotating 30-day refresh tokens, all stored hashed. A refresh token used twice ends its whole sign-in (someone else has it), `/revoke` follows RFC 7009, and recovering your connector link on the home page signs every connected app out. Signing in from another Claude account reaches the same wallet. Any app can register itself under any name, so the consent screen and the passkey prompts name the app by the address its sign-in code is sent to (`claude.ai` for Claude), and warn when Bitdrum doesn't know that address. The consent form only accepts a choice submitted from Bitdrum's own page.

**Custody, honestly.** Keys come from your passkey and are never stored, but on the hosted service the server holds your wallet's keys in memory while it is unlocked, to sign payments. Idle wallets close after 20 minutes. For full self-custody, run Bitdrum yourself (below), keeping in mind that a local server is only as safe as the machine it shares with your agent.

## Tools

| Tool | What it does |
|---|---|
| `get_started` | Tutorial: wallet summary in sats and Bitcoin USD, the best next step, and the menu of things to ask |
| `wallet_status` | Network, key type, lock state; starts a passkey unlock if needed |
| `get_balance` | Sats, Bitcoin USD (USDB) balance, BTC/USD rate and the total in both units, plus any Tron and EVM USD₮ balances |
| `fund_wallet` | Lightning invoice (in sats or dollars), Bitcoin address or Spark address to top up |
| `set_bitcoin_usd` | Hold the balance in Bitcoin USD (USDB) or back in sats; needs approval |
| `list_deposits` / `claim_deposit` | On-chain deposits waiting to be claimed (e.g. when fees were high), and claiming one; needs approval |
| `add_payee` / `list_payees` / `remove_payee` | Payee book: Lightning address, LNURL, Spark address, or stablecoin address + chain + asset. While auto-approve is on, saving a payee needs approval |
| `list_payout_routes` | Chains and assets a stablecoin address can be paid on |
| `quote_payment` | Amount in sats or USD, converted at the live rate; fees, payout estimate and limit check. `pay_from` picks the source balance (`sats`, `tron_usdt`, `evm_usdt`). Moves no money |
| `pay` | Start a payment; the human approves it |
| `quote_swap` / `swap` / `swap_status` | Swap USDT with cNGN and the other listed tokens, or USDT to BNB, inside the wallet, when enabled. The human approves every swap |
| `check_solana_token` | Checks a Solana token with CoinGecko's data and the chain before buying it: price, liquidity, pools, holders, mint and freeze authority, each with its source. Lists the matches for a name. Moves nothing |
| `quote_solana_swap` / `solana_swap` / `solana_swap_status` | Swap SOL, USDC, USDT or any Solana token through Jupiter, held to CoinGecko's market price, when enabled. The human approves every swap |
| `quote_solana_send` / `solana_send` / `solana_send_status` | Send SOL, USDT, USDC or another Solana token from the Solana address to another Solana wallet. The human approves every send |
| `find_naira_bank` / `naira_sender_details` / `naira_verify_identity` / `compare_naira_routes` / `find_usdt_naira_bank` / `quote_usdt_naira_payout` / `quote_naira_payout` / `naira_payout` / `naira_payout_status` | Send cNGN to a Nigerian bank account, when enabled. The human approves every payout |
| `payment_status` / `get_receipt` / `list_payments` | Status, receipt and history, kept apart for each balance: Bitcoin (sats, USD, fee, preimage or destination-chain tx) and EVM USDT (USDT, chain, network fee, transaction, nothing in sats). Every payment, swap, move between networks, Naira payout and deposit claim returns its receipt when it finishes, and `get_receipt` gives it again by the transaction's id. A Naira payout's receipt never shows the bank account, which Bitdrum doesn't keep |
| `get_limits` / `set_limits` | Spending policy |
| `confirm_payment` / `confirm_action` / `confirm_limits` | Code approval mode only (clients without a passkey page) |

## Fees

**Paying from one of your own USD₮ balances carries no Bitdrum fee.** The 0.5% below applies to one route only: a stablecoin payout converted from your sats.

- **Lightning, Spark and Bitcoin USD payments:** network fees only, shown in every quote (usually a few sats).
- **Switching between sats and Bitcoin USD:** Breez's conversion fee and slippage (default limit 0.1%).
- **USD₮ from your Tron balance** (`pay_from: "tron_usdt"`): the GasFree fee, in USD₮. No Bitdrum fee. The first payment from a new GasFree address also pays a one-time activation fee.
- **USD₮ from your EVM balance** (`pay_from: "evm_usdt"`): the chain's gas. No Bitdrum fee. On Celo, `pay_fee_in` chooses whether gas comes out of USD₮ (CIP-64) or CELO.
- **Swaps:** Textile's fee (0.02% on BNB Smart Chain and Celo), or Uniswap's pool fees on a Uniswap swap, already inside the quoted price, plus the chain's gas. No Bitdrum fee.
- **Moves from Stellar:** Layerswap's fee, inside what arrives (about 0.06 USDC plus 0.07%), and a pay-back to Bitdrum's sponsor of what it spent, at cost: Stellar's network fees, and once, the 1.5 XLM it locked to open the address (about $0.18); to BNB Smart Chain, also any BNB Bitdrum sends for the Busha payout's fees, at CoinGecko's price. Bitdrum's fee: 0.5% of what's moved (`STELLAR_FEE_PCT`), paid to the sponsor account with the pay-back.
- **Solana swaps:** the pools' fees, already inside Jupiter's price, plus Solana's network fee in SOL (at most 0.000105 SOL), and the rent to open your account for a token you've never held (about 0.0015 SOL, once). No Bitdrum fee.
- **Naira payouts:** Busha's fee, already inside what the bank receives, plus BNB gas. No Textile fee. If the operator sets `BITDRUM_NAIRA_FEE_ADDRESS`, a Bitdrum fee of 0.25% of the payout, at least ₦10 and at most ₦500, is added on top in cNGN. You see it before you approve, and it's sent in its own transaction only after the bank has been paid.
- **Naira payouts from USDT, through Paycrest:** Paycrest's fee per order (0.02 USDT on Celo and 0.04 on BNB Smart Chain in November 2026), plus gas. The same Bitdrum fee applies if the operator sets one: its USDT value at the quoted rate is inside the one deposit and comes back if the payout fails.
- **Stablecoin payouts funded from your sats** (`pay_from: "sats"`): the provider's fee plus a **0.5% Bitdrum fee**, shown as the service fee in every quote and receipt.

That 0.5% is charged by Breez under the partner program, not by this code. To set it, sign in to the Breez partner portal with the account that owns your `BREEZ_API_KEY`, set **Fee Percentage** (0.01–10%), and choose a **Payout Destination** (USDC on Solana or USDB on Spark). `BITDRUM_PARTNER_FEE_PCT` only labels the fee in quotes, so keep it equal to the portal value.

## Self-hosting

### Local (stdio, full self-custody)

```sh
git clone https://github.com/Onasachi/Bitdrum.git && cd Bitdrum
npm install && npm run build
cp .env.example .env          # add BREEZ_API_KEY for mainnet
node dist/cli.js setup        # creates your passkey wallet (regtest by default)
claude mcp add bitdrum -e BITDRUM_NETWORK=regtest -- node "$PWD/dist/cli.js"
```

Approvals open in your browser on `http://localhost`. `BITDRUM_WALLET=fake` runs an offline demo wallet with 100,000 fake sats.

**Your agent shares this machine.** An agent that can read files and run commands (Claude Code, or any client with a filesystem tool) can read and change the local database. So as a local MCP server, Bitdrum never pays without asking (auto-approve is off), and nothing it stores can approve a payment: passkey mode keeps the key off disk and needs your passkey for every payment; mnemonic mode never stores the passphrase, but asks you to type it in the Bitdrum tab to unlock and again to approve (the server refuses to start with `BITDRUM_PASSPHRASE` set). The agent can still read the encrypted seed file, so a mnemonic wallet is only as strong as its passphrase, and an agent that can write files could swap in a wallet of its own. To take all of that off the table, run Bitdrum as its own user (see "Local, as its own user").

### Local, as its own user (recommended next to an agent)

An agent that runs as you can read and change anything a stdio server keeps. Run Bitdrum as its own OS user instead: it listens on `http://localhost` only, and its data, settings and code belong to that user and to root, out of your agent's reach. Your agent connects over MCP like any client.

```sh
npm install && npm run build
sudo scripts/install-service.sh                                     # mainnet on http://localhost:8787 (launchd or systemd)
sudo scripts/install-service.sh --move-wallet ~/.bitdrum/mainnet    # or bring your existing local passkey wallet
```

Open `http://localhost:8787`, create your wallet with your passkey, and add the connector URL it gives you: `claude mcp add --transport http bitdrum <connector URL>`. Then remove the old stdio entry. `--dry-run` prints every step first; `--uninstall` removes the service (`--purge` also deletes the data, once your funds are moved).

Install from a trusted checkout and Node executable. The installer validates a private staged copy before replacing the service: application links must remain inside the copy, native library paths must be protected from your user (including macOS ACL grants), and relocated Node must load SQLite successfully. Dynamically linked Homebrew Node builds can fail these checks; use `--node` with a compatible self-contained Node distribution. Linux validation requires `readelf` and `ldd`.

Before `--move-wallet`, stop every process using that wallet. Migration makes a separate private copy so old file descriptors cannot edit the service's wallet; it rejects wallet symlinks and special files. The original is removed only after service setup succeeds. Reinstallation requires an existing service data tree to be private already; unsafe ownership, permissions or access grants require trusted snapshot recovery before proceeding. Private configuration and log files are replaced with fresh private files. An existing owner connector secret is preserved from its protected configuration; setup stops if it cannot be recovered safely.

**Networks.** `regtest` is free and needs no API key but supports only Spark and on-chain payments (test coins from the [Lightspark faucet](https://app.lightspark.com/regtest-faucet)). Lightning, Bitcoin USD (Stable Balance) and stablecoin payouts are mainnet only.

### Hosted (like bitdrum.xyz)

`node dist/cli.js serve --http` runs the multi-user service. On a server of your own, it runs in a container behind
a proxy there: [deploy/README.md](deploy/README.md). On Render, as a *Web Service*:

| Setting | Value |
|---|---|
| Build / start | `npm ci && npm run build` / `node dist/cli.js serve --http` |
| Instance | Starter (free instances sleep and lose data) |
| Health check | `/healthz` |
| Disk | mount path `/var/data`, 1 GB |
| Env | `BITDRUM_HOME=/var/data`, `BITDRUM_NETWORK=mainnet`, `BREEZ_API_KEY`, `BITDRUM_PUBLIC_URL=https://your.domain` |

With `BITDRUM_PUBLIC_URL` set, other hosts (like `*.onrender.com`) redirect to your domain. **Choose the final domain before anyone signs up**: passkeys are bound to it, and the same passkey on another domain opens a different, empty wallet. Memory is about 90 MB plus 5–10 MB per open wallet.

**Cashback on deposits.** With `BITDRUM_CASHBACK_KEY` or `BITDRUM_CASHBACK_SEED` set, a deposit of $1 or more earns 1 cent of USDT on Celo, paid to the wallet's EVM address. Each wallet can earn it once every 24 hours, and at most $5 is paid in any 24 hours across everyone. Deposits by Lightning, Spark or on-chain Bitcoin count, and token deposits on Celo and BNB Smart Chain, valued at the market price when they aren't dollars. Bitdrum looks for a deposit when the wallet opens and when its balance is checked, and a deposit counts if it's seen within a day of arriving. Conversions between a wallet's own balances, swap proceeds and refunds don't count. `get_balance` shows what a wallet has earned and when it can earn again.

The cashback is paid from a wallet the server spends from without asking anyone, so use one only for cashback and keep only a few dollars in it. Either put an existing wallet's private key in your host's environment as `BITDRUM_CASHBACK_KEY`, with its address as `BITDRUM_CASHBACK_ADDRESS` so the server checks the key opens exactly that wallet. Or run `node scripts/cashback-wallet.mjs` in your own terminal: it writes a new recovery phrase to `src/.env` as `BITDRUM_CASHBACK_SEED` and prints only the address. Then send USDT on Celo to the wallet. Its network fees come out of the same USDT, at most half a cent each, so it needs no CELO. A key, phrase or address that's wrong leaves cashback off with a line in the log saying why, and the server keeps running. The totals page shows how much was paid and what the wallet still holds.

**Private totals page.** Set `BITDRUM_ADMIN_KEY` and open `https://your.domain/admin/`. Your browser asks for a user name, which can be anything, and a password, which is the key. The page shows the dollar value of everything sent through Bitdrum, plus wallets, swaps, payouts and fees, added up across everyone by day, route and network. It lists no individual wallet, opens records read-only and needs no passkey.

## Configuration

| Variable | Default | |
|---|---|---|
| `BITDRUM_NETWORK` | `regtest` | `regtest` or `mainnet` |
| `BREEZ_API_KEY` | — | Required on mainnet (`Breez_SDK` also works) |
| `BITDRUM_HOME` | `~/.bitdrum` | Data directory (one subfolder per network) |
| `BITDRUM_PUBLIC_URL` | `RENDER_EXTERNAL_URL` | Hosted mode: canonical https origin |
| `BITDRUM_SECRET` | — | Hosted mode: optional connector secret for a single owner wallet |
| `BITDRUM_MAX_ACTIVE_WALLETS` | `20` | Hosted mode: wallets open at once |
| `BITDRUM_IDLE_MINUTES` | `20` | Hosted mode: close a wallet after this long unused |
| `BITDRUM_ADMIN_KEY` | off | Hosted mode: opens the private totals page at `/admin/`. At least 32 random letters, digits, `-` or `_`. A bad value leaves the page off and the server running |
| `BITDRUM_TRUSTED_PROXY_IPS` | none | Comma-separated exact socket-peer IPs allowed to set `CF-Connecting-IP`; those proxies must overwrite that header |
| `BITDRUM_KEYS` | `passkey` | `mnemonic`: encrypted 12-word seed (AES-256-GCM, scrypt), unlocked with a passphrase you type in your browser |
| `BITDRUM_PASSPHRASE` | — | Scripted `setup --mnemonic` only. The server refuses it: it would sit where your agent can read it |
| `BITDRUM_APPROVAL` | `auto` | `auto` = passkey, else a code. Or force `passkey` or `code`. `elicit` uses your MCP client's own approval dialog: the client itself could approve, so not for real money. Hosted mode only allows passkeys |
| `BITDRUM_PARTNER_FEE_PCT` | `0.5` | Label for the sats-funded payout fee (see Fees) |
| `BITDRUM_EVM_CHAINS` | — | Turns on the EVM USD₮ balance: `all`, or a list like `ethereum,plasma,stable`. Mainnet only. A value it doesn't recognize stops the server at startup |
| `EVM_RPC_<CHAIN>` | a public RPC | Your own RPC URL for one chain, e.g. `EVM_RPC_ARBITRUM` |
| `TEXTILE_LIVE_API` | — | Turns on swaps: USDT with cNGN and the other listed tokens, and USDT to BNB. Needs mainnet and `BITDRUM_EVM_CHAINS` to include `bsc` or `celo` |
| `BITDRUM_NAIRA_PAYOUTS` | off | `on` turns on payouts from cNGN to Nigerian banks. Needs `TEXTILE_LIVE_API` and `bsc` in `BITDRUM_EVM_CHAINS` |
| `BITDRUM_NAIRA_FEE_RATE` | `0.25` | Bitdrum's fee on Naira payouts, in percent. Applies once `BITDRUM_NAIRA_FEE_ADDRESS` is set |
| `BITDRUM_NAIRA_FEE_NGN` | `10` | The least that fee can be, in Naira |
| `BITDRUM_NAIRA_FEE_MAX_NGN` | `500` | The most that fee can be, in Naira |
| `BITDRUM_NAIRA_FEE_ADDRESS` | off | Turns the fee on and receives it, in cNGN on BNB Smart Chain or in USDT on the Paycrest route |
| `BITDRUM_PAYCREST` | off | `on`, or a comma list of wallet addresses, turns on USDT payouts through Paycrest. Needs `PAYCREST_API_KEY` and `BITDRUM_NAIRA_PAYOUTS=on` |
| `BITDRUM_SOLANA` | off | `on`, or a comma list of wallet addresses (EVM), turns on Solana token checks and swaps. Mainnet only. The home page mentions Solana only when it's `on` |
| `COINGECKO_API_KEY` | — | CoinGecko's paid API for Solana prices and token data. Without it, GeckoTerminal's free API |
| `SOLANA_RPC_URL` | Solana's public RPC | Your own Solana RPC URL. The public one limits requests |
| `JUPITER_API_KEY` | — | Jupiter's keyed API, with higher limits. Without it, Jupiter's free API |
| `BITDRUM_STELLAR` | off | `on`, or a comma list of wallet addresses (EVM), gives each wallet its own Stellar address for USDC, moved to BNB Smart Chain or Celo through Layerswap. Mainnet, with `BITDRUM_BRIDGE` on |
| `STELLAR_SPONSOR_SECRET` | — | Needed with `BITDRUM_STELLAR`: the secret key (S…) of the account that opens each Stellar address, holds its 1.5 XLM reserve and pays its fees. It opens none when it holds under 5 XLM |
| `STELLAR_DAILY_OPENS` | 100 | The most Stellar addresses the sponsor opens a day |
| `BSC_GAS_SPONSOR_KEY` | — | The private key (64 hex) of Bitdrum's BNB account, which sends a wallet the BNB a swap or Busha payout on BNB Smart Chain needs when it holds too little, paid back in USDT (or in USDC with a move from Stellar). Mainnet, with `bsc` in `BITDRUM_EVM_CHAINS`. Without it, the wallet needs its own BNB |
| `BSC_GAS_DAILY_SENDS` | 100 | The most BNB sends from that account a day |
| `STELLAR_FEE_PCT` | `0.5` | Bitdrum's fee on each move from Stellar, as a percentage of what's moved; paid in USDC to the sponsor account. `0` turns it off |
| `STELLAR_HORIZON_URL` / `STELLAR_RPC_URL` | Stellar's public ones | Your own Horizon and Soroban RPC URLs |
| `BITDRUM_CASHBACK_KEY` | off | Hosted mode: the cashback wallet's private key, which turns on cashback on deposits. Needs mainnet and `celo` in `BITDRUM_EVM_CHAINS` |
| `BITDRUM_CASHBACK_SEED` | off | Instead of the key: the cashback wallet's recovery phrase (its first account) |
| `BITDRUM_CASHBACK_ADDRESS` | — | The address the cashback key must open. If it opens another, cashback stays off |
| `BITDRUM_CASHBACK_USD` | `0.01` | Cashback per deposit, in USDT |
| `BITDRUM_CASHBACK_MIN_DEPOSIT_USD` | `1` | The smallest deposit that earns it, in dollars |
| `BITDRUM_CASHBACK_EVERY_HOURS` | `24` | How often one wallet can earn it |
| `BITDRUM_CASHBACK_DAILY_USD` | `5` | The most paid in any 24 hours, across every wallet |
| `PAYCREST_API_KEY` | | Paycrest Sender API key. Server only |
| `PAYCREST_API_SECRET` | | Verifies Paycrest's webhooks. Without it the webhook is off, and Bitdrum still checks open payouts with Paycrest every minute |
| `BITDRUM_BILLS` | off | Hosted mode: `on`, or a comma list of wallet addresses, turns on bills (airtime, data, TV, electricity) through FalconPay. Needs mainnet, `celo` or `bsc` in `BITDRUM_EVM_CHAINS`, `FALCONPAY_SECRET_KEY` and `BITDRUM_BILLS_KEY`. `BITDRUM_AIRTIME` is its older name |
| `BITDRUM_BILLS_KEY` | | The private key of Cracked Studios' bills wallet, which receives what users pay and sends refunds. It must be a different wallet from cashback's. `BITDRUM_AIRTIME_KEY` is its older name |
| `FALCONPAY_SECRET_KEY` | | FalconPay API key (`sk_live_…`, or `sk_test_…` for FalconPay's sandbox). Server only |
| `FALCONPAY_WEBHOOK_SECRET` | | Verifies FalconPay's events. Without it an event only prompts a status check |
| `GASFREE_API_KEY` / `GASFREE_API_SECRET` | — | Turn on the Tron USD₮ balance; set both or neither. On regtest, `TESTNET_`-prefixed (Tron Nile) |
| `TRONGRID_API_KEY` | — | Optional TronGrid key for Tron reads |
| `WDK_API_KEY` | — | Optional key for Tether's WDK Indexer, used to confirm Tron USD₮ settlement |
| `BITDRUM_NTFY_TOPIC` | — | Send confirmation codes to `ntfy.sh/<topic>`. Topics are public, so at least 20 random characters |
| `BITDRUM_WALLET` | `breez` | `wdk` for the experimental Tether WDK Spark backend; `fake` for an offline demo |

A misspelled `BITDRUM_*` variable (e.g. `BITDRUM__HOME`) stops the server with a "did you mean" message instead of silently using defaults. `.env` in the repo root or `src/` is loaded automatically; `LIGHTPAY_*` names from before the rename still work.

## Long Tail hackathon (CoinGecko × Superteam, 1–15 December 2026)

**[Watch the 2-minute demo](https://youtu.be/_gh0NQbx4-Y)** · try it at [bitdrum.xyz](https://bitdrum.xyz) · connector `https://bitdrum.xyz/mcp`

Bitdrum existed before this hackathon: its first commit is from 29 October 2026. For Long Tail we built one new, separate feature from 4 December 2026, for the **AI Agents** track: **Solana token checks and swaps, grounded in CoinGecko's data.** Claude is the agent. Bitdrum gives it tools whose every figure is traceable to CoinGecko or to Solana itself, and it refuses to trade where the data says the human could be trapped or overcharged.

**What's new:**

- `src/solana/`, all new:
  - `keys.ts` derives the Solana key;
  - `tx.ts` reads and signs transactions;
  - `verify.ts` checks Jupiter's transaction before signing;
  - `rpc.ts`, `jupiter.ts` and `coingecko.ts` are the clients;
  - `check.ts` is the token check;
  - `swap.ts` is the swap engine;
  - `send.ts` sends SOL and tokens to other addresses;
  - `service.ts` holds the views, approval screen and receipts;
  - `with-solana.ts` adds Solana to the wallet;
  - `arrival.ts` is the Solana end of a move from Celo or BNB Smart Chain.
- The tools `check_solana_token`, `quote_solana_swap`, `solana_swap` and `solana_swap_status`; `fund_wallet` method `solana`; the Solana part of `get_balance`; and receipts for Solana swaps (`ss_…`).
- Sending from the Solana address to another wallet (`quote_solana_send`, `solana_send`, `solana_send_status`, receipts `sx_…`), added on 9 December 2026.
- Moves from Celo or BNB Smart Chain to the Solana address (`quote_bridge` with `to: solana`), with SOL for fees: the Solana destination in `src/wallet/layerswap.ts`, added on 6 December 2026.
- The `solana_swaps` and `solana_sends` tables, the `BITDRUM_SOLANA` setting, and the wiring in `src/wallet/index.ts`, `src/payments.ts`, `src/server.ts`, `src/guide.ts`, the home page and the privacy page.
- Tests: `test/solana.test.ts`, `test/solana-swap.test.ts`, and real Jupiter transactions in `test/fixtures/solana/`.
- Every commit for it starts with "Solana" (`git log --grep '^Solana'`).

**What was already there and is reused:**
- the MCP server and the hosted service;
- passkey approvals and receipts;
- the market check on Bitdrum's Celo and BNB Chain swaps, which already compared prices with CoinGecko's free public API.

### How CoinGecko API is used

Bitdrum calls four endpoints of [CoinGecko's on-chain API](https://docs.coingecko.com/docs/querying-onchain-data), all from `src/solana/coingecko.ts`:

| Endpoint | What Bitdrum reads | What it decides |
|---|---|---|
| Search Pools: `/onchain/search/pools?query=…&network=solana&include=base_token` | the matching pools' base tokens, and whether CoinGecko lists each (`coingecko_coin_id`) | which tokens a name could mean, listed ones first |
| Token Data: `/onchain/networks/solana/tokens/{mint}?include=top_pools` | `price_usd`, `total_reserve_in_usd` (the token's own liquidity) and the top pools | the order of name matches, and a refusal under $10,000 of liquidity |
| Token Info: `/onchain/networks/solana/tokens/{mint}/info` | holders and the 10 largest's share, `gt_score`, `is_honeypot`, mint and freeze authority, developer holdings | refusals and warnings before a buy |
| Token Price: `/onchain/simple/networks/solana/token_price/{mints}` | `token_prices` | the market rate every swap is held to, within 2%, plus balances and the value of the SOL a move buys for fees |

- Every Solana swap is held to CoinGecko's on-chain prices.
- Every token bought gets CoinGecko's token data: liquidity, top pools, holders, GeckoTerminal score and honeypot flag.
- Search by name finds the token's mint.
- Balances are priced with it.
- The SOL a move to Solana buys for fees is valued at CoinGecko's price, and refused when it's worth under 90% of what it costs.

With `COINGECKO_API_KEY`, the requests go to CoinGecko's paid API, `https://pro-api.coingecko.com/api/v3/onchain`. Without one, or once the key stops working, they go to GeckoTerminal's free API, which serves the same data.

![The four CoinGecko endpoints Bitdrum calls, and the fields it reads from each](docs/long-tail/1-coingecko-endpoints.jpg)

![Asked "Is BONK safe to buy?", Bitdrum ranks the real BONK first and flags a lookalike that CoinGecko's pool search credits with $1.74M](docs/long-tail/2-search-lookalike.jpg)

![The real BONK's check: mint and freeze authority from Solana; liquidity, holders and score from CoinGecko](docs/long-tail/3-token-check.jpg)

<sub>Stills from the demo video, with real figures from 6 December 2026. Data provided by [CoinGecko](https://www.coingecko.com/en/api).</sub>

### How Solana is used

- Each wallet has its own Solana address.
- A swap is a Jupiter transaction that this wallet signs and sends on Solana mainnet, after Bitdrum has checked and simulated it.
- Mint and freeze authorities are read from Solana itself.
- USDT moved from Celo or BNB Smart Chain arrives at the wallet's Solana address, and Bitdrum reads the delivery from Solana before calling it done.

![Swapping 2 USDT for BONK: Jupiter's quote is 0.10% under CoinGecko's price, and five checks pass before the passkey approval](docs/long-tail/4-swap-checks.jpg)

<sub>From the demo video: the real swap of 6 December 2026. Price data by [CoinGecko](https://www.coingecko.com/en/api).</sub>

### To try it

1. Add the connector `https://bitdrum.xyz/mcp` in Claude.
2. Create a wallet with your passkey.
3. Ask "Is BONK safe to buy?". The check needs no funds.
4. To swap, ask for your Solana address, send it a little SOL and a few USDC, then ask "Swap 2 USDC for BONK" and approve with Face ID. If your USDT is on Celo, ask "Move 5 USDT from Celo to Solana" first: it arrives with SOL for fees.

## Back up your wallet

Open `/recovery` on your Bitdrum site (for example https://bitdrum.xyz/recovery) and approve with your passkey. It shows the 12 words your wallet is made from. Write them on paper.

- **The page keeps them on your device.** It works them out in your browser and doesn't send them anywhere. To check they're this wallet's it sends only a signature from your passkey, and it won't show words that don't match. No tool gives them to your agent. While your wallet is unlocked, the hosted server does hold the same key in memory to make payments.
- **Never paste them into a chat, including Claude.** Anyone with the words has the wallet. If an AI assistant can see or control your browser, turn it off first.

| If this happens | What gets you back |
|---|---|
| You lose your passkey or device | Your recovery phrase |
| The bitdrum.xyz domain or server goes away | Your recovery phrase |
| The server's disk is lost or restored from an older snapshot | Your passkey: **Sign in**, then **Reconnect**. Your balance returns; saved payees, limits and history may not. A passkey that isn't ES256 (some Windows Hello keys) can't reconnect, so it needs the phrase |
| You send USDT on a network Bitdrum doesn't list (like Base), another token, or want leftover gas coins | Your recovery phrase, in a standard wallet |

**Restoring.** For USDT and any other EVM coin, enter the words in a standard wallet such as MetaMask or Rabby: its first account (`m/44'/60'/0'/0/0`) is your Bitdrum `0x` address on every EVM network. For sats and Bitcoin USD, run Bitdrum yourself: put your own [Breez API key](https://breez.technology/request-api-key/) in `.env`, then enter the words when asked.

```sh
BITDRUM_NETWORK=mainnet BITDRUM_KEYS=mnemonic node dist/cli.js setup --import
```

A wallet from Bitdrum's first hour uses a different key. If yours is still empty a minute after reconnecting, `/recovery` shows its other set of words: restore each and use the one with a balance.

Some networks have two USDT contracts, and an exchange may send the older bridged one (on Optimism it's the larger). Bitdrum shows it as `<chain>-bridged`, for example `optimism-bridged`, and can pay it out.

## Security notes

See [SECURITY.md](SECURITY.md) for the threat model, the October 2026 audit findings and how each was handled, and the known limits.

- A passkey that syncs (iCloud Keychain, Google Password Manager) survives losing a device. A hardware key doesn't, and a second passkey is a separate, empty wallet rather than a backup. Either way, save your recovery phrase (see "Back up your wallet").
- Confirmation codes are kept in server memory and sent by macOS notification or ntfy. Only when neither delivers do they fall back to the server log, which an agent on the same machine may be able to read.
- An approval covers the payment the human saw: if the stored quote changes before sending, the payment fails instead of going out.
- Each wallet takes at most 120 tool calls a minute (30 for calls that reach the network, create invoices or prompt you). Tool limits persist across runtime eviction and restarts, with atomic admission across connections. Sign-ups and OAuth registrations have per-address and global limits. MCP sessions include opening and closing transports in the 10-per-user limit; excess concurrent openings receive `429` and may retry.
- Address limits use the socket peer by default. Forwarded headers from direct clients are ignored. Only set `BITDRUM_TRUSTED_PROXY_IPS` for proxies you control that overwrite `CF-Connecting-IP` with a verified client address. `X-Forwarded-For` is ignored. A redirect from the origin's other hostname does not restrict direct access to it.
- OAuth refreshes are limited per sign-in and per wallet, with at most 10 sign-ins per wallet and two access tokens per sign-in. Each sign-in permits 256 refresh rotations before requiring reconnection; unexpired used refresh hashes remain stored for reuse detection. Excess or ambiguous older sessions may require reconnection after migration. Registrations unused for 30 days with no live grant are reclaimed.
- A failed cross-chain delivery keeps the source-wallet debit counted against spending limits, including provider costs embedded in the actual source amount. A confirmed refund releases quoted principal while preserving recorded costs. Migration conservatively reserves older submitted payments until reconciliation establishes their amount and outcome.
- OAuth and personal connector credentials are rechecked after request-body and wallet-opening waits, so delayed requests cannot dispatch new work after expiry, revocation or connector rotation.
- Active tools, unlocks, approvals, reconciliation and sends keep their wallet runtime open. Shutdown cancels human prompts and waits for admitted operations to finish before closing the wallet and database.
- Every tool call is written to an audit log (codes and page tokens redacted).
- Paying a Lightning address or LNURL makes the server fetch a URL the agent chose. Those fetches (and every redirect hop, and the LNURL callback) only go over https. The connection validates every DNS answer and dials a validated public IP directly, keeping the original hostname for TLS verification: never loopback, the private network or cloud metadata.
- This is hackathon software on Bitcoin mainnet. Start with small amounts.

## Roadmap

- **Naira (NGN):** quote and pay in ₦, with bank payouts through a licensed off-ramp partner.
- **More corridors:** GHS, KES.
- **Recurring payments:** payroll and supplier runs.
- **Anthropic Connectors Directory listing**, for one-click connect.

## Development

```sh
npm test               # vitest, against the fake wallet
npm run typecheck
npm run dev -- setup   # run from source with tsx
```

## Dependencies

[Breez SDK – Spark](https://github.com/breez/spark-sdk), [Tether WDK](https://github.com/tetherto/wdk) (`@tetherto/wdk-wallet-evm`, `@tetherto/wdk-wallet-tron-gasfree`, and optionally `@tetherto/wdk-wallet-spark`), [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk), [ethers](https://github.com/ethers-io/ethers.js), [@noble/curves](https://github.com/paulmillr/noble-curves), [zod](https://zod.dev), [better-sqlite3](https://github.com/WiseLibs/better-sqlite3), [@scure/bip39](https://github.com/paulmillr/scure-bip39), [undici](https://github.com/nodejs/undici).

## License

MIT
