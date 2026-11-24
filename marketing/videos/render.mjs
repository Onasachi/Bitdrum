#!/usr/bin/env node
/**
 * Renders the Bitdrum marketing videos. Each page draws itself as a pure
 * function of time; headless Chrome seeks it frame by frame, and ffmpeg encodes
 * the frames into an H.264 MP4 with BT.709 colour.
 *
 *   node marketing/videos/render.mjs                         every video, 1080p30
 *   node marketing/videos/render.mjs 03                      only those starting "03"
 *   node marketing/videos/render.mjs 01 --stills 2,6.5,12    PNG frames to check, no video
 *   node marketing/videos/render.mjs --fps 60 --scale 2      smoother, or 4K
 *   node marketing/videos/render.mjs --audio-only            new soundtrack over the existing silent video
 *   node marketing/videos/render.mjs --no-audio              silent video only
 *
 * Needs Google Chrome and ffmpeg. Output goes to marketing/videos/out/: the
 * finished videos, silent/ (picture only), audio/ (each soundtrack as WAV) and
 * posters/. The soundtrack is synthesized by lib/sound.js from the page's own
 * cues and levelled to -14 LUFS, the loudness social platforms play at.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.resolve(HERE, "../../src/web/assets");
const OUT = path.join(HERE, "out");
const CHROME =
  process.env.CHROME_PATH ??
  (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const [, value] = args.splice(i, 2);
  return value;
};
const fps = Number(flag("fps", "30"));
const scale = Number(flag("scale", "1"));
const stills = flag("stills", undefined)?.split(",").map(Number);
const toggle = (name) => {
  const i = args.indexOf(`--${name}`);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
};
const audioOnly = toggle("audio-only");
const silentOnly = toggle("no-audio");
const listCues = toggle("cues");
const stems = toggle("stems");
const only = args.filter((a) => !a.startsWith("--"));
const pages = fs
  .readdirSync(HERE)
  .filter((f) => /^\d\d-.+\.html$/.test(f))
  .filter((f) => only.length === 0 || only.some((o) => f.startsWith(o)))
  .sort();
if (pages.length === 0) throw new Error(`No video pages match ${only.join(", ")}`);

/** Serves the pages, and the brand assets at /assets/, on 127.0.0.1 only. */
function serve() {
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
    const [base, rel] = url.startsWith("/assets/") ? [ASSETS, url.slice(8)] : [HERE, url.slice(1)];
    const file = path.resolve(base, rel);
    if (!file.startsWith(base + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/** A minimal Chrome DevTools Protocol client over the built-in WebSocket. */
class Cdp {
  #next = 0;
  #waiting = new Map();
  constructor(ws) {
    this.ws = ws;
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.id === undefined) return;
      const w = this.#waiting.get(msg.id);
      this.#waiting.delete(msg.id);
      if (msg.error) w?.reject(new Error(`${msg.error.message} ${msg.error.data ?? ""}`));
      else w?.resolve(msg.result);
    };
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
    return new Cdp(ws);
  }
  send(method, params = {}, sessionId) {
    const id = ++this.#next;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.#waiting.set(id, { resolve, reject }));
  }
}

async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-video-"));
  const chrome = spawn(
    CHROME,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-scrollbars",
      "--mute-audio",
      "--force-color-profile=srgb",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const url = await new Promise((resolve, reject) => {
    let log = "";
    chrome.stderr.on("data", (d) => {
      log += String(d);
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(log);
      if (m) resolve(m[1]);
    });
    chrome.on("exit", () => reject(new Error(`Chrome exited: ${log}`)));
  });
  return { chrome, profile, cdp: await Cdp.connect(url) };
}

async function openPage(cdp, url) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method, params = {}) => cdp.send(method, params, sessionId);
  await page("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: scale, mobile: false });
  await page("Runtime.enable");
  await page("Page.navigate", { url });
  const evaluate = async (expression) => {
    const r = await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`${url}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  };
  for (let i = 0; ; i++) {
    const ok = await evaluate("document.readyState === 'complete' && !!window.__ready").catch(() => false);
    if (ok) break;
    if (i > 200) throw new Error(`${url} never became ready`);
    await new Promise((r) => setTimeout(r, 50));
  }
  const meta = await evaluate("window.__ready");
  const shot = async (t) => {
    await evaluate(`window.__seek(${t})`);
    const { data } = await page("Page.captureScreenshot", { format: "png" });
    return Buffer.from(data, "base64");
  };
  return { meta, shot, evaluate, close: () => cdp.send("Target.closeTarget", { targetId }) };
}

function encoder(file) {
  const ff = spawn(
    "ffmpeg",
    [
      "-y", "-loglevel", "error",
      "-f", "image2pipe", "-framerate", String(fps), "-c:v", "png", "-i", "-",
      "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
      "-c:v", "libx264", "-preset", "slow", "-crf", "16", "-profile:v", "high",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
      "-movflags", "+faststart",
      file,
    ],
    { stdio: ["pipe", "inherit", "inherit"] },
  );
  const done = new Promise((resolve, reject) => ff.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`)))));
  return {
    write: (buf) => (ff.stdin.write(buf) ? undefined : new Promise((r) => ff.stdin.once("drain", r))),
    end: () => (ff.stdin.end(), done),
  };
}

function run(cmd, argv) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("exit", (code) => (code === 0 ? resolve(err) : reject(new Error(`${cmd} exited ${code}: ${err.slice(-600)}`))));
  });
}

/** Synthesizes the page's soundtrack in its own browser tab and saves it as WAV. */
async function soundtrack(p, file) {
  const size = await p.evaluate(`(async () => { const { soundtrack } = await import("./lib/sound.js"); return soundtrack(window.__sound()); })()`);
  const parts = [];
  for (let at = 0; at < size; at += 1 << 20) parts.push(Buffer.from(await p.evaluate(`window.__b64(${at}, ${1 << 20})`), "base64"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat(parts));
}

/** Puts the soundtrack under the picture, levelled to -14 LUFS with a -1.5 dB true-peak ceiling. */
async function mux(video, wav, out) {
  const target = "I=-14:TP=-1.5:LRA=11";
  const report = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", wav, "-af", `loudnorm=${target}:print_format=json`, "-f", "null", "-"]);
  const m = JSON.parse(report.slice(report.lastIndexOf("{"), report.lastIndexOf("}") + 1));
  const level = `loudnorm=${target}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
  await run("ffmpeg", ["-y", "-loglevel", "error", "-i", video, "-i", wav, "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-af", level, "-ar", "48000", "-c:a", "aac", "-b:a", "256k", "-shortest", "-movflags", "+faststart", out]);
}

const server = await serve();
const origin = `http://127.0.0.1:${server.address().port}`;
const { chrome, profile, cdp } = await launch();
try {
  for (const file of pages) {
    const name = file.replace(/\.html$/, "");
    const p = await openPage(cdp, `${origin}/${file}?render`);
    if (stems) {
      // Music and effects on their own, at the same scale, to check the balance.
      for (const only of ["music", "sfx"]) {
        const file = path.join(OUT, "stems", `bitdrum-${name}-${only}.wav`);
        const size = await p.evaluate(`(async () => { const { soundtrack } = await import("./lib/sound.js"); return soundtrack({ ...window.__sound(), only: "${only}", scale: 0.5 }); })()`);
        const parts = [];
        for (let at = 0; at < size; at += 1 << 20) parts.push(Buffer.from(await p.evaluate(`window.__b64(${at}, ${1 << 20})`), "base64"));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, Buffer.concat(parts));
      }
      console.log(`${name}: stems written`);
    } else if (listCues) {
      const plan = JSON.parse(await p.evaluate("JSON.stringify(window.__sound())"));
      console.log(`${name}: drop ${plan.drop.toFixed(2)}s, end card ${plan.end.toFixed(2)}s, ${plan.duration}s`);
      for (const c of plan.cues) console.log(`  ${c.t.toFixed(2).padStart(6)}  ${c.k}${c.d ? ` (${c.d}s)` : ""}`);
    } else if (stills) {
      fs.mkdirSync(path.join(OUT, "stills"), { recursive: true });
      for (const t of stills) fs.writeFileSync(path.join(OUT, "stills", `${name}@${t}.png`), await p.shot(t));
      console.log(`${name}: ${stills.length} stills`);
    } else {
      const silent = path.join(OUT, "silent", `bitdrum-${name}.mp4`);
      if (!audioOnly) {
        fs.mkdirSync(path.join(OUT, "posters"), { recursive: true });
        fs.mkdirSync(path.dirname(silent), { recursive: true });
        fs.writeFileSync(path.join(OUT, "posters", `bitdrum-${name}.png`), await p.shot(p.meta.poster));
        const enc = encoder(silent);
        const frames = Math.round(p.meta.duration * fps);
        const started = Date.now();
        for (let i = 0; i < frames; i++) {
          await enc.write(await p.shot(i / fps));
          if (i % (fps * 5) === 0) process.stdout.write(`\r${name}: ${Math.round((100 * i) / frames)}%   `);
        }
        await enc.end();
        console.log(`\r${name}: ${frames} frames in ${Math.round((Date.now() - started) / 1000)}s → ${path.relative(process.cwd(), silent)}`);
      }
      if (!silentOnly) {
        if (!fs.existsSync(silent)) throw new Error(`${silent} is missing: render the picture first`);
        const wav = path.join(OUT, "audio", `bitdrum-${name}.wav`);
        const out = path.join(OUT, `bitdrum-${name}.mp4`);
        await soundtrack(p, wav);
        await mux(silent, wav, out);
        console.log(`${name}: soundtrack → ${path.relative(process.cwd(), out)}`);
      }
    }
    await p.close();
  }
} finally {
  const exited = new Promise((resolve) => chrome.once("exit", resolve));
  chrome.kill();
  await exited;
  server.close();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
