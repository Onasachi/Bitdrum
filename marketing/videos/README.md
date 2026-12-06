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
| `06-long-tail-solana.html` | Bitdrum on Solana, the Long Tail demo: the CoinGecko endpoints it uses, the BONK check, the swap | 128 s |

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

Output, in `out/` (not committed):

| Path | What |
|---|---|
| `bitdrum-<name>.mp4` | The finished video: H.264 1080p, BT.709, AAC 256 kbps at −14 LUFS |
| `silent/bitdrum-<name>.mp4` | The same picture with no sound |
| `audio/bitdrum-<name>.wav` | The soundtrack on its own, before levelling |
| `posters/bitdrum-<name>.png` | A thumbnail frame |

## Sound

`lib/sound.js` synthesizes every sound with Web Audio: no samples, no stock
music, nothing to license. The music bed is C major, I–V–vi–IV at 118 BPM. It
builds under the opening, drops on the first scene after it, pumps with the
kick, and stops for a logo sting on the end card. The effects come from the
same timeline as the picture: typing, button clicks, pop-ins, the passkey scan,
approval and "settled" chimes, scene whooshes. Retime a scene and its sounds
move with it. `data-sfx="swap@1.4"` adds a cue by hand. The music dips under
chimes and typing, and the mix is levelled to −14 LUFS with a −1.5 dB true-peak
ceiling, which is where social platforms play.

```sh
node marketing/videos/render.mjs --audio-only    # new soundtracks over the existing silent videos
node marketing/videos/render.mjs 03 --cues       # list what the soundtrack marks, and when
node marketing/videos/render.mjs 03 --stems      # music and effects as separate WAVs, to check the balance
node marketing/videos/render.mjs --no-audio      # picture only
```

## Editing

Scenes are plain HTML. `data-t="4-9.5"` shows a scene from 4 s to 9.5 s, and
`data-in` / `data-out` on anything inside it say when it enters and leaves,
counted from the scene's start. `lib/engine.js` lists the animation presets.

## The Long Tail demo (06)

`06-long-tail-solana.html` is the demo for Long Tail (CoinGecko × Superteam, AI Agents track). It shows the Solana flow only, and a scene names the four CoinGecko on-chain endpoints Bitdrum calls (Search Pools, Token Data, Token Info, Token Price, as in `src/solana/coingecko.ts`) and what each is for. Unlike the others, its figures are real: the BONK check and the 2 USDT swap ran on mainnet on 6 December 2026, and the scenes say "Real figures". Wallet addresses are left out. `media/` holds its two screenshots: the GitHub repo and bitdrum.xyz's Solana card.

It has a voiceover, mixed in after the render: ElevenLabs' Brian voice (`eleven_multilingual_v2`), one clip per scene, each placed where its scene starts (the times are in the page's comments). The rendered soundtrack goes down 12 dB from 0.3 s to 121.8 s and back up for the end card, then the mix is levelled to −14 LUFS. Ducking by fixed times was used because ffmpeg's `sidechaincompress` gave the same music level whatever went in.

The page adds three effects of its own, driven by its script: `data-hl="a-b"` lights an element while the voice is on it, `data-dim="a-b"` dims it, and a `.cam[data-cam]` wrapper moves the camera between `time:scale:x:y` keys. A step tracker (Search, Check, Swap, Settle) runs across the flow scenes, and each scene fades out before the next one builds.

## Keep the claims true

Every claim in these videos is checked against the product: the swap pairs in
`src/wallet/swap-pairs.ts`, the 2% price check, the Naira fee (0.25%, ₦10 to
₦500, taken after the bank is paid), Paycrest's 1,000 USDT a day, and the
setup steps on the landing page. Change a video when the product changes.
Amounts, names, account numbers and transaction hashes are made up, and scenes
that show them say "Example figures". Partners appear by name only, never by
logo.
