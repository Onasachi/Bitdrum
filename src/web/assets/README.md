# Brand assets

Served at `/assets/` by the hosted server (`src/http.ts`) and by the local
passkey bridge (`src/passkey/bridge.ts`), ahead of any session-token check —
a stylesheet or font request carries no token.

| File | What it is |
|---|---|
| `brand.css` | Design tokens, type scale and controls from Bitdrum Brand Guidelines v1.0. Every page links it. |
| `bitdrum-mark.png` | The Pulse mark, 256×256. Minimum display size 24px; never stretch, recolour, rotate or add effects to it. |
| `favicon.png` | The same mark at 64×64, for the tab icon and small lockups. |
| `archivo-latin.woff2`, `archivo-latin-italic.woff2` | Archivo variable (weight 100–900, width 62–125%), latin subset. |
| `jetbrains-mono-latin.woff2` | JetBrains Mono variable (weight 400–700), latin subset. |

The fonts are self-hosted on purpose: the approval page keeps its
`default-src 'self'` policy and makes no third-party request while someone is
confirming a payment.

## Licences

Archivo (Omnibus-Type) and JetBrains Mono (JetBrains) are both licensed under
the [SIL Open Font License 1.1](https://openfontlicense.org/). The subsets here
were taken from Google Fonts unmodified. The Bitdrum mark is not covered by the
MIT licence on the source; it belongs to the Bitdrum project.
