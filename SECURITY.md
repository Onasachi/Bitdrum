# Security

Bitdrum treats the AI agent as untrusted: it may be prompt-injected, run commands, or be a malicious MCP client. The human's passkey is the only approval authority. This page records how Bitdrum answered the security audit of 30 October 2026 (at `e619986`), and the limits that remain.

Report a vulnerability privately to the maintainers through Bitbucket rather than in a public issue.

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
| M3 | Spoofable `X-Forwarded-For` | Fixed: Cloudflare's `CF-Connecting-IP` is preferred, and global caps hold whatever addresses claim | `46d276a` |
| M4 | Codes on stderr and public ntfy topics | Fixed: the server log is a last resort; ntfy topics need 20+ characters | `5d2a236` |
| M5 | A send that timed out but went out is recorded as failed | Fixed: the Lightning payment hash is saved before sending; a failed send is retried once with the same idempotency key (the SDK sends a payment at most once), then looked up by key and hash. An outcome nobody can confirm stays counted against the limit; interrupted sends are reconciled when the wallet opens and when the agent checks status, and marked failed only once the wallet has had no record of them for 10 minutes | `29ec39a` |
| M6 | Fee could rise 50% after approval | Fixed: at most 5 sats or 10%, and the approval shows that ceiling | `511c666` |
| M7 | Unbounded maps and rows | Fixed: expired codes and actions dropped, unpaid quotes pruned after a week, audit log capped, sessions capped per user | `46d276a` |
| M8 | Waiter flooding on the passkey page | Fixed: at most 8 open polls per page; a closed poll no longer swallows a job | `46d276a`, `71b1c14` |
| M9 | No per-user rate limits | Fixed: per-wallet tool limits; registration limits | `46d276a`, `7c34d4e` |
| M10 | Approval isn't cryptographically bound to the payment | Fixed: each approval is a WebAuthn assertion whose challenge commits to exactly the prompt shown, checked for origin, relying party and user verification, and verified against the passkey's public key. New wallets record the key at registration; existing ES256 wallets recover it from their first signed approval, so nobody re-enrols. Hosted sign-in checks the signature too | `767de22` |
| M11 | Quote expiry not re-checked at send | Fixed: no send more than 10 minutes after the quote expired | `511c666` |
| M12 | Payout floor skipped without an estimate | Fixed: fails closed | `511c666` |
| M13 | `/authorize` CSRF | Fixed: double-submit token, `Origin` and `Sec-Fetch-Site` checks | `7c34d4e` |
| M14 | Internal errors returned to callers | Fixed: generic message with a reference; details only in the log | `33ea1b3` |
| L1–L15 | Hardening | Fixed: L1–L6, L9–L15. L7 partly (normalised, invisible characters refused; lookalike scripts allowed, since the address row is what to check). L8 by design (tightening limits or removing payees only takes power away from the agent) | `33ea1b3` and the commits above |

`npm run e2e` drives the real passkey page in Chrome with a virtual authenticator (PRF, user verification) through registration, unlock, the one-time migration and signed approvals. The fixes also come with tests that replay the audit's proofs of concept against the real code: a forged unlock seed (`test/passkey.test.ts`), `1e308` limits and the agent-added payee (`test/payments.test.ts`), spoofed approval rows, an LNURL pointing at `127.0.0.1` and redirect hops (`test/net.test.ts`), a fake "Claude" client and cross-site consent posts (`test/oauth.test.ts`).

## Known limits

- **The link is known to the agent.** Claude relays the passkey page link, so a client holding it can still see a prompt, or claim and decline it. That only blocks a payment, which an agent can always do by not passing the link on; it can't approve, unlock a different wallet, or answer a prompt the human's page holds.
- **Stdio mode shares the machine with the agent** (C2, H6). As a stdio server, nothing Bitdrum stores can move money: auto-approve is off and every payment needs the passkey or the typed passphrase. But an agent that can read files can read the encrypted seed file (a mnemonic wallet is only as strong as its passphrase), and one that can write files can edit limits or swap in a wallet of its own. `scripts/install-service.sh` removes all of this by running Bitdrum as its own OS user (macOS launchd, Linux systemd), on localhost only, from a root-owned copy of the code and Node; it refuses folders anyone but root can write. Root on the machine can still do anything.
- **Signed approvals for older wallets.** A wallet created before signatures were checked learns its key from its first signed approval, trusted because the same answer carries the enrolled approval key; if that key had already leaked before then, that one approval is the window. Passkeys using RS256 (some Windows Hello keys), whose public key can't be recovered from a signature, keep approving with the approval key alone until re-registered.
- **What the authenticator signs.** It signs a challenge that commits to the prompt; it doesn't display the payment itself (WebAuthn has no trusted display). The page shows the prompt, behind a strict CSP.
- **Token-leg payouts.** Breez documents that cross-chain sends with a token leg (paying out from a Bitcoin USD balance) refuse a caller-supplied idempotency key, so such a payout may fail with an invalid-input error until it's sent without one. That needs checking on mainnet with a Bitcoin USD balance.
- **DNS rebinding.** The egress guard resolves a name, then the connection resolves it again; a name with a very short TTL could switch to a private address in between. An egress proxy or firewall closes that gap.
