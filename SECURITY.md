# Security

Bitdrum treats the AI agent as untrusted: it may be prompt-injected, run commands, or be a malicious MCP client. The human's passkey is the only approval authority. This page records how Bitdrum answered the security audit of 30 October 2026 (at `e619986`), and the limits that remain.

Report a vulnerability privately to the maintainers through Bitbucket rather than in a public issue.

## Naira payouts (21 November 2026)

Payouts have their own switch, `BITDRUM_NAIRA_PAYOUTS`, and are off by default. Unlike a swap this step isn't atomic: the wallet sends cNGN to a deposit address and Busha pays the bank.

- **Approval comes first.** Nothing is booked, signed or sent until the human approves the account holder's name, the bank, the amount and the least the bank receives. A booking is then held to that approval: same amount, chain, token and account, a minimum the bank must get, and a valid deposit address. Any mismatch stops it before cNGN moves.
- **Sender details.** Busha needs the sender's name, email, phone, date of birth and home address once per wallet. The human types them on the Bitdrum page, checks them, and signs exactly those values with their passkey (or confirms with their passphrase). They are in no job the agent can read, no tool returns them, and they stay out of the database, journal and audit log. Textile keeps the name, email and phone, and forwards the date of birth and address to Busha. A wrong passphrase ends the form, so its link can't be used to keep guessing.
- **ID check.** Busha keeps a new sender inactive until it has verified their ID. The human does this on Busha's hosted page, so documents never reach Bitdrum. That page's link can act for the person, so it is in no job and no tool result: the page receives it only in reply to a signature from the wallet's passkey (or the right passphrase), and only if it points to Busha or Sumsub. The agent learns only the state of the check. Busha's reasons for a refusal appear only on the human's page.
- **Bitdrum's fee.** When the operator sets one, it is on the approval screen. It is a separate cNGN transfer, sent at most once, and only after Textile reports the payout delivered at or above the approved minimum. The address comes from the server's settings and the amount can't pass the configured rate, so an edited database record can't redirect or raise it. Because the wallet is self-custodial, someone who empties it before the fee is sent can avoid paying it.
- **Data.** The database keeps the amounts, status, transaction hash and Textile's transfer ID. Bank details stay in memory for one payout and are kept out of the database, journal, audit log and approval-code channels. No tool returns the account holder's name. It appears only on the approval page, which an agent holding that page's link could open.
- **Outside text.** Textile's and Busha's messages never reach the agent. Bank and account names must look like names.
- **Limits.** A payout counts against the hard per-payment and daily limits, at quote and again at send.

## Swaps (21 November 2026)

Textile's API is treated as untrusted, because it supplies both the price and the transaction the wallet signs. Swaps stay off until `TEXTILE_LIVE_API` is set. A security review ran the real contracts on local forks of BNB Smart Chain and Celo and found nine issues. All nine are fixed, and the attacks were replayed against the fix.

- **Price.** Textile's quote is compared with CoinGecko and DefiLlama. With no independent price there is no swap. A quote more than 2% below the market, or an approved minimum more than 3% below it, is refused, and the human sees the market rate on the approval screen.
- **Transaction.** Before signing, Bitdrum decodes every order. It must use the pinned reactor and validator, be reserved for this wallet, come from a plain-wallet maker, and stay within the approved amounts once the on-chain fee, read from the pinned fee contract, is counted.
- **Outside text.** Nothing written by Textile or by a contract reaches the agent. Revert reasons go to the server log only, and replies are capped at 256 KB.
- **Lost receipts.** A missing receipt never proves a transaction failed, because a lagging node looks the same. A USDT payment waits a full day before counting as failed. A swap counts as failed only when a block well past its order's deadline shows the order's one-time Permit2 nonce still unused.

## Sign-in links (21 November 2026)

A sign-in page used to work for anyone holding its link. An attacker could pass the consent screen, including its unknown-app warning, and send a victim only the link; one passkey tap then sent an authorization code to the attacker's app. A sign-in or sign-up is now bound to the browser that started it with a private `HttpOnly` cookie. Any other browser is refused the page and its API until the flow ends. Approval and unlock links stay unbound, because an agent relays those to the human's device, and each is checked against the passkey.

## Wallet recovery (21 November 2026)

A passkey wallet is an ordinary BIP39 phrase, so people can keep a copy that outlives their passkey and this domain.

- **The page keeps the phrase in the browser.** `/recovery` derives it there from the passkey's PRF and sends it nowhere. It is its own page because the agent knows the passkey bridge's session token and can read that bridge's jobs, so the words must never be a bridge job. No MCP tool returns them. The hosted server still holds the same key in memory while a wallet is unlocked.
- **It only shows this wallet's words.** The page compares them with the commitment recorded at registration (`walletCheck`) and refuses a mismatch. The server releases that commitment only to a fresh, single-use signature from the wallet's own passkey, because the hash would otherwise let someone who glimpsed most of a phrase test the rest offline. A backup link names its wallet's passkey, so the page can't confirm a different one.
- **It doesn't certify what it can't know.** The first wallets used another label, which derives a different wallet from the same passkey. An original record says which. Once a record is lost nothing on the server can, so the page never calls those words checked: it offers both sets and tells the human to use the one with a balance.
- **Reconnecting can't take an account.** A passkey with no record can rebuild an account after a disk restore. It always creates a new record, marked as rebuilt, for the wallet that passkey itself derives, and never touches an existing one. Rebuilt accounts are filed under the passkey id plus its approval key, because a passkey id isn't secret and could otherwise be claimed first to lock its owner out.
- **Nobody can lock people out of it.** The page's lookups have no shared allowance to exhaust, and their challenges are signed rather than stored.

Known limits: someone who has the phrase has the wallet, and no server-side control can change that. A browser extension or AI assistant that can read the page can read the words, which the page warns about. Losing both the passkey and the phrase is unrecoverable. A disk restore can lose saved payees, limits and history from after the snapshot, including the record of spending against daily limits. A passkey that isn't ES256 can't be reconnected, because its public key can't be recovered from a signature; it still gets its words.

## Follow-up audit fixes (31 October 2026)

All twelve application findings from the follow-up audit have regression coverage. The `security-audit*.test.ts` files now assert safe behavior; they no longer pass by demonstrating a vulnerability. All credentials and transfers in these tests are synthetic. The test runner is upgraded to Vitest 4.1.12, clearing the previously reported development dependency advisories.

| Finding | Fix | Regression coverage |
|---|---|---|
| 1. Editable approval metadata | Each unlock proves the approval authority on the same page that derived the wallet seed; the verified authority stays in memory for the session | `security-audit-keys.test.ts`, `security-audit.test.ts` |
| 2. Token units presented as sats | Reject Spark token invoices and token-bearing prepare/send responses from the sats flow | `security-audit-payments.test.ts` |
| 3. Lookup failures release spending limits | SDK lookup errors preserve unknown outcomes and their spending reservations | `security-audit.test.ts` |
| 4. Payee trust ignores chain/asset | Match address, chain and asset before permitting auto-approval | `security-audit.test.ts` |
| 5. Connector result can reach another page | Pin registration, sign-in and sensitive follow-up jobs to the same page | `passkey.test.ts`, `security-audit.test.ts` |
| 6. DNS rebinding and HTTP downgrade | Require HTTPS on every hop; resolve all addresses at connection time and connect directly to a validated IP while retaining TLS hostname checks | `net.test.ts`, `security-audit-payments.test.ts` |
| 7. Limits change during preparation / fees exceed the budget | Recheck current limits and auto-approval eligibility, atomically reserve the final fee in SQLite, and check policy before a retry | `security-audit.test.ts`, `security-audit-payments.test.ts` |
| 8. Stale approval restores old limits | Apply limit changes only if the persisted policy revision still matches the reviewed revision | `security-audit-payments.test.ts` |
| 9. Known pending payments never reconcile | Reconcile all pending payments using recorded SDK IDs, including after a restart; one failed lookup does not stop other payments | `security-audit-payments.test.ts` |
| 10. Revocation leaves codes/in-flight sign-ins usable | Delete outstanding codes and advance a revocation epoch that cancels earlier authorization attempts | `security-audit.test.ts` |
| 11. Missing public key accepts unsigned approvals | Fail closed without a verified public key; ES256 migration requires the committed wallet seed on the same pinned page | `security-audit-keys.test.ts`, `passkey.test.ts` |
| 12. Concurrent opens exceed wallet capacity | Reserve opening/closing slots before awaiting; release slots after failures and shutdown | `security-audit.test.ts` |

An unlock now requires a seed derivation followed by a signed passkey check. Existing ES256 wallets with a wallet commitment can enroll a missing public key during unlock or hosted sign-in. A legacy wallet with neither a commitment nor a verified public key, or an RS256/EdDSA wallet whose public key was never recorded, must use trusted recovery; it cannot approve using only a reusable PRF secret. Wallet files are preserved.

The installed SDK does not expose a typed payment-not-found error. Bitdrum therefore keeps an unresolved production send reserved when lookups cannot establish its outcome, rather than assuming it failed after a timeout.

## Audit findings

| ID | Finding | Status | Commit |
|---|---|---|---|
| C1 | The agent holds the passkey page link, so it could answer an unlock with its own seed | Fixed: unlocks must derive the wallet committed at registration; older wallets prove it once with the approval key, on a prompt pinned to the same page; each job can only be answered by the page that claimed it; wallets are only created by sign-up; the token is kept out of logs and tool output | `71b1c14` |
| C2 | Mnemonic mode is readable by a filesystem-capable agent | Fixed: the passphrase is never stored. The human types it on the local Bitdrum page to unlock, and again for each approval, checked against a verifier held in memory; the server refuses to start with `BITDRUM_PASSPHRASE` set; new passphrases need 12+ characters; the 12 words never go to argv, pipes or logs | `536cc85`, `b26ba97` |
| H1 | `set_limits` accepted Infinity and huge numbers | Fixed: hard ceilings (0.1 BTC per payment and per day, 100,000 sats auto-approve), finite whole sats only, stored values clamped | `6a882e1` |
| H2 | The agent could add the payees that auto-approve trusts | Fixed: auto-approve only covers payees the human approved; enabling it lists them; saving one while it's on needs approval | `ba097d9` |
| H3 | Memo and payee name could forge rows in the approval | Fixed: labelled rows rendered apart; agent text must be one line with no control, invisible or bidi characters | `cda7175` |
| H4 | LNURL and Lightning address lookups could reach private hosts | Fixed: https and public hosts only, checked before resolving, at the callback, and for every request and redirect the SDK makes | `ab1913a`, `5a2530a` |
| H5 | A client calling itself "Claude" could phish a wallet sign-in | Fixed: consent and passkey prompts name the redirect host and warn about unknown ones; registrations are deduplicated and rate-limited | `7c34d4e` |
| H6 | Local mode: the agent can edit the database between prompt and send | Fixed: approvals are bound to the quote the human saw (kept in memory); as a stdio server Bitdrum never auto-approves, so no stored setting can move money; and `scripts/install-service.sh` runs Bitdrum as its own OS user on localhost, so the agent can't reach its database, settings or code at all | `5d2a236`, `57cb860`, install script |
| H7 | Elicitation let the client approve its own payments | Fixed: `auto` never uses the client's dialog; `elicit` must be chosen and warns; hosted mode only runs passkeys | `5d2a236` |
| M1 | No token revocation | Fixed: RFC 7009 `/revoke`; recovering the connector link signs every app out; refresh tokens last 30 days | `250813b` |
| M2 | No refresh token reuse detection | Fixed: token families; reusing a rotated token revokes the family | `250813b` |
| M3 | Spoofable forwarded addresses | Fixed: socket peer by default; only exact explicitly configured proxy peers may assert `CF-Connecting-IP`, and `X-Forwarded-For` is ignored. Sign-ups and client registration have finite global caps | `46d276a` + re-audit remediation |
| M4 | Codes on stderr and public ntfy topics | Fixed: the server log is a last resort; ntfy topics need 20+ characters | `5d2a236` |
| M5 | A send that timed out but went out is recorded as failed | Fixed: the Lightning payment hash is saved before sending; a failed send is retried once with the same idempotency key (the SDK sends a payment at most once), then looked up by key and hash. An outcome nobody can confirm stays counted against the limit; interrupted sends are reconciled when the wallet opens and when the agent checks status, and remain reserved unless the provider can authoritatively establish absence (SDK lookup errors do not establish absence) | `29ec39a` |
| M6 | Fee could rise 50% after approval | Fixed: at most 5 sats or 10%, and the approval shows that ceiling | `511c666` |
| M7 | Unbounded maps and rows | Fixed: expired codes and actions dropped, unpaid quotes pruned after a week, audit log capped, sessions capped including opening/closing transports, and OAuth issuance/families bounded | `46d276a` + re-audit remediation |
| M8 | Waiter flooding on the passkey page | Fixed: at most 8 open polls per page; a closed poll no longer swallows a job | `46d276a`, `71b1c14` |
| M9 | No per-user rate limits | Fixed: per-wallet tool limits; registration limits | `46d276a`, `7c34d4e` |
| M10 | Approval isn't cryptographically bound to the payment | Fixed: each approval is a WebAuthn assertion whose challenge commits to exactly the prompt shown, checked for origin, relying party and user verification, and verified against the passkey's public key. New wallets verify the key during registration; existing ES256 wallets enroll a missing key only after proving their committed wallet seed on the same page. Hosted sign-in checks the signature too | `767de22` |
| M11 | Quote expiry not re-checked at send | Fixed: no send more than 10 minutes after the quote expired | `511c666` |
| M12 | Payout floor skipped without an estimate | Fixed: fails closed | `511c666` |
| M13 | `/authorize` CSRF | Fixed: double-submit token, `Origin` and `Sec-Fetch-Site` checks | `7c34d4e` |
| M14 | Internal errors returned to callers | Fixed: generic message with a reference; details only in the log | `33ea1b3` |
| L1–L15 | Hardening | Fixed: L1–L6, L9–L15. L7 partly (normalised, invisible characters refused; lookalike scripts allowed, since the address row is what to check). L8 by design (tightening limits or removing payees only takes power away from the agent) | `33ea1b3` and the commits above |

`npm run e2e` drives the real passkey page in Chrome with a virtual authenticator (PRF, user verification) through registration, unlock, the one-time migration and signed approvals. The fixes also come with tests that replay the audit's proofs of concept against the real code: a forged unlock seed (`test/passkey.test.ts`), `1e308` limits and the agent-added payee (`test/payments.test.ts`), spoofed approval rows, an LNURL pointing at `127.0.0.1` and redirect hops (`test/net.test.ts`), a fake "Claude" client and cross-site consent posts (`test/oauth.test.ts`).

### Re-audit remediation

| Finding | Remediation | Regression coverage |
|---|---|---|
| Failed external payouts released completed source debits from the daily cap | Persist source settlement separately from delivery. Retain completed debits on failure; explicit refunds release principal while fees stay spent. Migrate submitted legacy failures conservatively, and reconcile later refunds | `test/security-accounting.test.ts` |
| Capacity/idle eviction closed a runtime during a send | Operation leases cover tools, wallet opening, detached approvals, reconciliation and sends. Eviction skips active work; shutdown cancels prompts and drains admitted operations before disconnecting and closing SQLite | `test/runtime-leases.test.ts` |
| Concurrent MCP initialization exceeded the session cap | Reserve capacity before asynchronous setup, include opening/closing transports, release failed reservations and closed-session eviction listeners, and return a retryable response if setup loses its runtime | `test/security-reaudit-http.test.ts` |
| Header spoofing bypassed client-registration throttling | Ignore forwarded headers by default, require explicitly trusted socket peers for `CF-Connecting-IP`, add global registration throttling and reclaim abandoned clients after 30 days without live grants | `test/limits.test.ts`, `test/security-reaudit-http.test.ts`, `test/oauth-bounds.test.ts` |
| Refresh rotation grew token storage without bounds | Atomic rotation, persistent family/user throttles, endpoint limits, at most 10 families per user and two access tokens per family, and at most 256 rotations per family while retaining all unexpired reuse markers | `test/oauth-bounds.test.ts` |
| Delayed requests dispatched after credential revocation or expiry | Recheck OAuth and personal connector credentials after reading the body and asynchronous wallet/transport setup, before dispatching MCP work | `test/http-authorization.test.ts` |
| Wallet eviction reset tool-rate allowances | Persist rolling-minute admission in SQLite with an immediate transaction; include reconciliation and confirmation tools in the network allowance | `test/tool-rate-persistence.test.ts` |
| Provider source costs disappeared when SDK transfer fees were zero | Preserve actual source principal through send, lookup and event adapters; include its excess over quoted principal in spending and keep recorded amounts monotonic under stale updates | `test/security-source-amount.test.ts` |
| Copied runtimes, application links or migrated wallet links retained agent-writable dependencies | Inspect staged application links and native dependencies, reject unsafe loader search paths, validate service accounts and configuration escaping, test relocated Node/SQLite before replacement, copy wallet files into separate private inodes, and preserve protected owner connector configuration on reinstall | `test/service-isolation.test.ts` |
| Stopped passkey bridges retained ceremony deadlines | Clear timers for both queued and claimed jobs while rejecting shutdown work | `test/passkey-lifecycle.test.ts` |
| Invoice history confused an older attempt with a current unknown send | Failed/pending outcomes require the exact caller or SDK payment ID. Hash-only recovery accepts completed Bitcoin payments only while the SDK ID is unknown, and keeps searching past unrelated attempts | `test/security-payment-history.test.ts` |
| Shutdown raced with ceremony admission or listener startup | Share pending bridge startup, mark stop terminal before awaiting, close a concurrently opening listener, and reject late ceremonies and old-page polls | `test/passkey-lifecycle.test.ts` |
| macOS ACLs bypassed mode-only installation isolation | Inspect protected dependency/ancestor ACLs; require existing wallet data to be private before changing it; publish fresh configuration/log files with private modes and no inherited access grants; reject exposed owner-secret configuration | `test/service-isolation.test.ts` |
| Consent overstated per-payment approval requirements | Disclose that previously approved trusted-payee limits also apply to newly connected apps, and align connector, guide and landing-page wording | `test/oauth.test.ts` |
| Concurrent payee and limit approvals widened automatic payments beyond the displayed consent | Check the current threshold when saving an approved payee, bind a threshold increase to its displayed payee snapshot, and apply both checks and writes in immediate transactions | `test/security-payment-authorization.test.ts` |
| Invalid provider exchange rates silently relaxed dollar-denominated limits | Reject nonpositive or nonfinite rates before caching or conversion; validate converted and persisted limits and fail closed on invalid payment-policy numbers | `test/security-payment-numeric.test.ts`, `test/security-payment-adapter.test.ts` |
| Incomplete or stale SDK fee snapshots released a payment's daily allowance | Preserve pending fee reservations until the first completed result, and prevent later snapshots from reducing a completed payment's fee | `test/security-payment-numeric.test.ts` |

These changes migrate existing databases automatically. Oversized or ambiguous legacy OAuth families are revoked and must reconnect. Cross-chain failures with evidence of submission remain counted until the wallet supplies a confirmed outcome. The tests use synthetic credentials and fake wallets; they do not transfer real funds.

Older cross-chain rows whose actual source principal was not saved temporarily reserve the approved fee ceiling until SDK reconciliation supplies the amount. Native installation checks use safe fixtures and read-only dependency inspection; the audit does not install a privileged service or change a live wallet. Installation itself requires a trusted checkout and Node binary, and wallet migration requires stopping the processes that use its source directory.

## Known limits

- **A Naira payout trusts Textile and Busha.** The deposit address can't be proved on-chain, so a compromised Textile could take the cNGN of a payout the human approved. The first real payout ran on 23 November 2026, and Textile reported it complete with 97.18% of its face value reaching the bank. One payout doesn't show how Busha's cost changes with size. On the hosted service the sender's details pass through Bitdrum's server in memory on their way to Textile. Until Busha's ID check passes, a payout stops before any cNGN moves.
- **Swaps have had little real use so far.** A USDT to cNGN swap ran with real money on BNB Smart Chain on 22 November 2026. The other checks ran on local chain forks and in tests. Paying Celo gas in USDT during a swap has only run against a simulated chain. The price check relies on public price feeds, so if both were wrong in the same direction, a bad price could still pass within the 3% limit.
- **The link is known to the agent.** Claude relays the passkey page link, so a client holding it can still see a prompt, move it to a page of its own, or decline it. That only blocks a payment, which an agent can always do by not passing the link on. It can't approve or unlock a different wallet, because every answer has to carry the passkey's signature.
- **Stdio mode shares the machine with the agent** (C2, H6). As a stdio server, nothing Bitdrum stores can move money: auto-approve is off and every payment needs the passkey or the typed passphrase. But an agent that can read files can read the encrypted seed file (a mnemonic wallet is only as strong as its passphrase), and one that can write files can edit limits or swap in a wallet of its own. `scripts/install-service.sh` removes all of this by running Bitdrum as its own OS user (macOS launchd, Linux systemd), on localhost only, from a root-owned copy of the code and Node; it refuses folders anyone but root can write. Root on the machine can still do anything.
- **Older passkeys.** Approvals and sign-ins require a verified public key. ES256 migration first proves the committed wallet seed on the same pinned page. Unsupported legacy keys require trusted recovery; the server never falls back to PRF-only approval.
- **What the authenticator signs.** It signs a challenge that commits to the prompt; it doesn't display the payment itself (WebAuthn has no trusted display). The page shows the prompt, behind a strict CSP.
- **Token-leg payouts.** Breez documents that cross-chain sends with a token leg (paying out from a Bitcoin USD balance) refuse a caller-supplied idempotency key, so such a payout may fail with an invalid-input error until it's sent without one. That needs checking on mainnet with a Bitcoin USD balance.
- **Outbound networking.** Payment requests and redirects require HTTPS. The connector validates all DNS answers and dials a validated IP directly, with the original hostname retained for TLS certificate checks. An egress firewall remains useful defense in depth.
- **Proxy configuration.** `BITDRUM_TRUSTED_PROXY_IPS` accepts exact peer IPs, not CIDRs or hostnames. Enable it only when those peers overwrite `CF-Connecting-IP` with a verified address. Otherwise keep the default socket-peer limits. Canonical-host redirects do not enforce origin access restrictions.
