# Bitdrum MCP

**Your AI agent pays people over Bitcoin's Lightning Network, in sats or dollars, and only when you approve it with your passkey.**

Bitdrum is an [MCP](https://modelcontextprotocol.io) server that gives Claude (or any MCP client) a self-custodial Bitcoin wallet built on [Breez SDK – Spark](https://sdk-doc-spark.breez.technology/). The agent can quote, request approval for, send and receipt payments to real people:

- **Sats first:** pay any Lightning address, BOLT11 invoice, LNURL or Spark address.
- **Dollars optional:** hold a USD Stable Balance (USDB) and pay in dollar amounts. It still settles over Lightning.
- **Stablecoin payouts:** pay a USDC/USDT address on Base, Ethereum, Solana, Tron and more, funded from your sats balance (mainnet).
- **Passkey wallet:** your passkey *is* the wallet key (Breez passkey login). No seed phrase on disk, and nothing for the agent to steal.
- **Human in the loop:** every payment needs your passkey (or an approval dialog, or a one-time code) unless it's a small payment to a saved payee under a threshold you set.

Built for the Bitcoin Build-a-thon 2026, Track 1 (Greenfield).

## How it works

```
Claude ──MCP (stdio)──▶ Bitdrum server ──▶ Breez SDK Spark ──▶ Lightning · Spark · cross-chain
                          │  policy engine (limits, payee allowlist)
                          │  quotes · payees · receipts · audit log (SQLite)
                          └─ passkey page on http://localhost ◀── you approve with Touch ID / Face ID / security key
```

**Keys.** On `setup`, Bitdrum opens a local page that creates a passkey (rpId `localhost`) using Breez's own browser `PasskeyProvider`. The wallet seed is derived from the passkey's WebAuthn PRF output each time the wallet unlocks. It is never written to disk.

**Approvals.** The agent calls `pay`; money doesn't move yet. The local page shows the payment ("Pay 5,000 sats to Amaka · amaka@… · fee ~3 sats") and you approve with your passkey. The server verifies the approval against a PRF output only your authenticator can produce, so an agent that read a malicious web page can't approve on your behalf, even though it can see the page URL. Clients without a browser can use MCP elicitation or a 6-digit code sent to you via desktop notification or [ntfy](https://ntfy.sh).

**Limits.** Per-payment and rolling 24-hour limits are enforced at quote time and again right before sending. Tightening limits applies at once; raising them needs your approval.

## Quick start

Requires Node.js 22+ and a browser with passkey PRF support (Chrome, Safari, Edge; iCloud Keychain, Google Password Manager, 1Password or a FIDO2 key).

```sh
git clone git@bitbucket.org:crackedstudios/bitdrum.git bitdrum && cd bitdrum
npm install && npm run build
cp .env.example .env          # add BREEZ_API_KEY for mainnet
node dist/cli.js setup        # creates your passkey wallet (regtest by default)
```

`setup` prints the command to register the server with your client, e.g. for Claude Code:

```sh
claude mcp add bitdrum -e BITDRUM_NETWORK=regtest -- node /path/to/bitdrum/dist/cli.js
```

Try it without any wallet: `BITDRUM_WALLET=fake` runs an in-memory demo wallet with 100,000 fake sats.

**Networks.** `regtest` is free and needs no API key, but supports only Spark and on-chain payments; get test coins from the [Lightspark faucet](https://app.lightspark.com/regtest-faucet). Lightning, Stable Balance and stablecoin payouts are mainnet only. Set `BITDRUM_NETWORK=mainnet` and `BREEZ_API_KEY`, then run `setup` again (each network has its own wallet).

## Hosted: anyone can use it from their phone

`serve --http` runs Bitdrum as a public service with **one connector URL for everyone**: `https://<your-domain>/mcp`. It uses OAuth, so there are no secrets to copy:

1. On claude.ai (web or desktop): *Settings → Connectors → Add custom connector* → paste `https://<your-domain>/mcp` → **Connect**.
2. Bitdrum opens: **Create my wallet** (or **Sign in** if you have one) and confirm with Face ID.
3. You're back in Claude, connected. It works in the Claude iPhone/Android apps too.

Every user has their own wallet, passkey, payees and limits; the OAuth token says who's calling. Signing in from another Claude account reaches the same wallet. Payments are approved with Face ID through a link Claude gives you. Idle wallets close after 20 minutes and unlock again with Face ID.

The OAuth server follows the MCP authorization spec: protected resource metadata (RFC 9728), server metadata (RFC 8414), dynamic client registration (RFC 7591), PKCE S256 only, single-use codes, 24 h access tokens with rotating 90-day refresh tokens, all stored hashed. MCP clients without OAuth can still get a personal `/mcp/<token>` link from the home page.

**Custody, honestly:** keys are derived from each user's passkey and never written to disk, but while a wallet is unlocked the server holds its keys in memory to sign payments. Run your own instance (below, or stdio mode) for full self-custody. Hosting wallets for the public may be regulated where you operate.

**Deploy on Render** as a *Web Service* (Node):

| Setting | Value |
|---|---|
| Build command | `npm ci && npm run build` |
| Start command | `node dist/cli.js serve --http` |
| Instance | Starter (free instances sleep and lose data) |
| Health check path | `/healthz` |
| Disk | mount path `/var/data`, 1 GB |
| Env | `BITDRUM_HOME=/var/data`, `BITDRUM_NETWORK`, `BREEZ_API_KEY`; optional `BITDRUM_SECRET` for a single owner wallet |

Render provides `RENDER_EXTERNAL_URL` and `PORT`; elsewhere set `BITDRUM_PUBLIC_URL` (must be https). With a custom domain, set `BITDRUM_PUBLIC_URL=https://your.domain`: requests to any other host (like the `*.onrender.com` address) are then redirected there, so every passkey uses one domain. Memory is about 90 MB plus 5–10 MB per open wallet; `BITDRUM_MAX_ACTIVE_WALLETS` (default 20) and `BITDRUM_IDLE_MINUTES` (default 20) bound it.

**Personal links** (`/mcp/<token>`, for clients without OAuth) contain a secret token that identifies the user. Treat them like a password; signing in again replaces them. The global `/mcp` URL is safe to share publicly.

**Passkeys are bound to the domain.** Choose the final domain before people sign up: the same passkey on another domain opens a different, empty wallet. Requires iOS 18+ / a browser with passkey PRF support.

## Tools

| Tool | What it does |
|---|---|
| `wallet_status` | Network, key type, lock state; starts a passkey unlock if needed |
| `get_balance` | Sats, USD Stable Balance, BTC/USD rate |
| `fund_wallet` | Lightning invoice, Bitcoin address or Spark address to top up |
| `set_stable_balance` | Hold the balance in dollars (USDB) or sats |
| `add_payee` / `list_payees` / `remove_payee` | Payee book (Lightning address, LNURL, Spark, or stablecoin address + chain + asset) |
| `list_payout_routes` | Chains and assets a stablecoin address can be paid on |
| `quote_payment` | Resolve destination, convert USD, estimate fees and payout, check limits. Moves no money |
| `pay` | Start a payment; asks the human to approve |
| `confirm_payment` | Code mode only: send with the code the human read out |
| `payment_status` / `get_receipt` / `list_payments` | Status, receipt with preimage (or destination-chain tx), history |
| `get_limits` / `set_limits` / `confirm_limits` | Spending policy |

## Fees

Bitdrum takes a **0.5% fee on cross-chain stablecoin payouts**. It is charged by Breez, not by this code:

1. Sign in to the Breez partner portal with the account that owns your `BREEZ_API_KEY`.
2. Set **Fee Percentage** to `0.5` (any value from 0.01% to 10%).
3. Choose a **Payout Destination**: USDC on Solana (a Solana address) or USDB on Spark (a mainnet `spark1…` address).
4. Save. Running servers pick up the new fee within an hour, or on restart.

Breez adds the fee to the payout's service fee, so it appears in every quote and receipt. `BITDRUM_PARTNER_FEE_PCT` only labels it ("includes Bitdrum's 0.5% fee"), so keep it equal to the portal value. Flashnet keeps 20% of partner fees. You claim the rest from the portal once it reaches $1.

Lightning, Spark and Stable Balance payments carry only network fees; Breez has no partner fee for them.

## Configuration

| Variable | Default | |
|---|---|---|
| `BITDRUM_NETWORK` | `regtest` | `regtest` or `mainnet` |
| `BREEZ_API_KEY` | — | Required on mainnet (`Breez_SDK` also works) |
| `BITDRUM_KEYS` | `passkey` | `mnemonic` for headless servers: encrypted 12-word seed (AES-256-GCM, scrypt) |
| `BITDRUM_PASSPHRASE` | — | Encrypts the seed in mnemonic mode |
| `BITDRUM_APPROVAL` | `auto` | `auto` = passkey, else elicitation, else code. Or force `passkey`, `elicit`, `code` |
| `BITDRUM_PARTNER_FEE_PCT` | `0.5` | Label for the cross-chain fee (see Fees) |
| `BITDRUM_NTFY_TOPIC` | — | Send confirmation codes to `ntfy.sh/<topic>` |
| `BITDRUM_WALLET` | `breez` | `fake` for an offline demo |
| `BITDRUM_HOME` | `~/.bitdrum` | Data directory (one subfolder per network) |

`.env` in the repo root or `src/` is loaded automatically. Bitdrum was previously called LightPay: `LIGHTPAY_*` variables still work.

## Security notes

- The passkey is bound to `localhost`. A passkey that syncs (iCloud Keychain, Google Password Manager) is also your backup; a hardware key isn't, so register a second one or use mnemonic mode if you can't risk losing it.
- Confirmation codes live only in server memory, never on disk, because agents like Claude Code can read local files.
- Every tool call is written to the `audit_log` table (codes redacted).
- Treat this as hackathon software. Start with small amounts.

## Development

```sh
npm test            # vitest, runs against the fake wallet
npm run typecheck
npm run dev -- setup   # run from source with tsx
```

## Dependencies

[Breez SDK – Spark](https://github.com/breez/spark-sdk), [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk), [zod](https://zod.dev), [better-sqlite3](https://github.com/WiseLibs/better-sqlite3), [@scure/bip39](https://github.com/paulmillr/scure-bip39).

## License

MIT
