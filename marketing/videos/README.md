# Bitdrum marketing videos

Five 1080p motion-graphics videos in Bitdrum's brand (Ink ground, gold for
approvals, Pulse blue for live activity, green only once money has moved).

| File | Video | Length |
|---|---|---|
| `01-meet-bitdrum.html` | Meet Bitdrum: ask, approve with Face ID, settled | 32 s |
| `02-set-up.html` | Set up in about two minutes | 41.5 s |
| `03-swaps.html` | Swaps with Textile FX, with the 2% market check | 43.5 s |
| `04-naira-payouts.html` | Cash out to Naira through Busha or Paycrest | 44.5 s |
| `05-safety.html` | You hold the brake: passkeys, limits, recovery | 44 s |

## Render

```sh
node marketing/videos/render.mjs                      # all five, 1080p30, into marketing/videos/out/
node marketing/videos/render.mjs 03                   # one video
node marketing/videos/render.mjs 01 --stills 2,7.4    # PNG frames to check, no video
node marketing/videos/render.mjs --fps 60 --scale 2   # 60 fps, or 4K
```

Needs Google Chrome and ffmpeg (`brew install ffmpeg`). Each page draws itself
as a pure function of time, so a render is the same every time. Open a page
through any local web server that also serves `src/web/assets/` at `/assets/`
to watch it play in a browser; the render script does this for you.

Output: `out/bitdrum-<name>.mp4` (H.264, BT.709) and a poster frame for each in
`out/posters/`. The `out/` folder is not committed.

## Editing

Scenes are plain HTML. `data-t="4-9.5"` shows a scene from 4 s to 9.5 s, and
`data-in` / `data-out` on anything inside it say when it enters and leaves,
counted from the scene's start. `lib/engine.js` lists the animation presets.

## Keep the claims true

Every claim in these videos is checked against the product: the swap pairs in
`src/wallet/swap-pairs.ts`, the 2% price check, the Naira fee (0.25%, ₦10 to
₦500, taken after the bank is paid), Paycrest's 1,000 USDT a day, and the
setup steps on the landing page. Change a video when the product changes.
Amounts, names, account numbers and transaction hashes are made up, and scenes
that show them say "Example figures". Partners appear by name only, never by
logo.
