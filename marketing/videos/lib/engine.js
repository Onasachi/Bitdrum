/**
 * Bitdrum motion engine.
 *
 * Every frame is a pure function of time: the renderer seeks to t and takes a
 * screenshot, so the same t always gives the same picture. Pages describe their
 * scenes in HTML and this file animates them:
 *
 *   <section class="scene" data-t="4-9.5">           shown from 4 s to 9.5 s
 *     <h1 data-in="0.3" data-a="words">…</h1>        enters 0.3 s into the scene
 *     <p data-in="1" data-out="4" data-a="up">…</p>  leaves again 4 s in
 *
 * Presets (data-a): up, down, left, right, fade, scale, pop, blur, words, type,
 * count, draw, grow, growy, clip, reveal. Options: data-d (duration),
 * data-ease, data-dist, data-stagger, data-press (a button press at that time),
 * data-from / data-to / data-dec for counters, data-head on a drawn path.
 * Components (data-c): lockup, icon, chip, passkey, end.
 *
 * Opened in a browser without ?render, the page plays itself on a loop.
 */

export const E = {
  linear: (x) => x,
  inCubic: (x) => x * x * x,
  outCubic: (x) => 1 - (1 - x) ** 3,
  inOutCubic: (x) => (x < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2),
  outQuart: (x) => 1 - (1 - x) ** 4,
  outExpo: (x) => (x >= 1 ? 1 : 1 - 2 ** (-10 * x)),
  inOutSine: (x) => -(Math.cos(Math.PI * x) - 1) / 2,
  outBack: (x) => {
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return 1 + c3 * (x - 1) ** 3 + c1 * (x - 1) ** 2;
  },
};
export const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const lerp = (a, b, k) => a + (b - a) * k;
/** Eased progress of something that starts at `start` and lasts `dur`. */
export const at = (t, start, dur, ease = E.outCubic) => ease(clamp((t - start) / dur));

const DUR = { words: 0.85, type: 1.4, count: 1.3, draw: 1.1, grow: 1.0, growy: 1.0, clip: 0.9, reveal: 0.6, pop: 0.6 };
const EASE = { words: "outExpo", draw: "inOutCubic", pop: "linear", type: "linear" };
const EXIT = 0.45;
const SVG = "http://www.w3.org/2000/svg";
const MARK = "/assets/bitdrum-mark.png";

const ICONS = {
  bolt: '<path d="M37 5 15 36h16l-4 23 23-33H34z"/>',
  swap: '<path d="M10 22h42M42 12l10 10-10 10"/><path d="M54 42H12M22 32 12 42l10 10"/>',
  bank: '<path d="M8 25 32 11l24 14"/><path d="M12 29h40"/><path d="M17 33v15M27 33v15M37 33v15M47 33v15"/><path d="M9 54h46"/>',
  lock: '<rect x="13" y="28" width="38" height="27" rx="7"/><path d="M21 28v-7a11 11 0 0 1 22 0v7"/><path d="M32 39v6"/>',
  key: '<circle cx="21" cy="32" r="11"/><path d="M32 32h24M47 32v9M55 32v7"/>',
  shield: '<path d="M32 6 53 14v16c0 14-9 23-21 28-12-5-21-14-21-28V14z"/><path d="m22 31 7 7 13-14"/>',
  list: '<rect x="12" y="9" width="40" height="46" rx="7"/><path d="M21 22h22M21 32h22M21 42h14"/>',
  chat: '<path d="M10 13h44v30H31l-12 10V43h-9z"/>',
  gauge: '<path d="M9 45a23 23 0 0 1 46 0"/><path d="m32 45 13-15"/><circle cx="32" cy="45" r="3"/>',
  alert: '<path d="M32 8 58 54H6z"/><path d="M32 25v14M32 46v1"/>',
  check: '<path d="m14 33 12 12 24-26"/>',
  phone: '<rect x="18" y="5" width="28" height="54" rx="7"/><path d="M28 50h8"/>',
  plug: '<path d="M24 6v13M40 6v13"/><path d="M17 19h30v10a15 15 0 0 1-30 0z"/><path d="M32 44v14"/>',
  globe: '<circle cx="32" cy="32" r="24"/><path d="M8 32h48M32 8c8 8 8 40 0 48M32 8c-8 8-8 40 0 48"/>',
  eye: '<path d="M6 32s10-16 26-16 26 16 26 16-10 16-26 16S6 32 6 32z"/><circle cx="32" cy="32" r="7"/>',
  clock: '<circle cx="32" cy="32" r="24"/><path d="M32 18v14l9 6"/>',
};

const FACE = `<div class="pk-face"><svg viewBox="0 0 100 100">
  <g class="pk-corners" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round">
    <path d="M8 30V16a8 8 0 0 1 8-8h14"/><path d="M70 8h14a8 8 0 0 1 8 8v14"/><path d="M92 70v14a8 8 0 0 1-8 8H70"/><path d="M30 92H16a8 8 0 0 1-8-8V70"/>
  </g>
  <g class="pk-glyph" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-linejoin="round">
    <path d="M35 36v8"/><path d="M65 36v8"/><path d="M50 38v17a5 5 0 0 1-5 5h-2"/><path d="M36 70c8 7 20 7 28 0"/>
  </g>
  <rect class="pk-scan" x="10" y="48" width="80" height="4" rx="2"/>
  <g class="pk-done"><circle cx="50" cy="50" r="46"/><path d="m29 52 14 14 28-30" fill="none" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/></g>
</svg></div>`;

const COMPONENTS = {
  lockup(n) {
    n.classList.add("lockup");
    n.innerHTML = `<img class="mark" src="${MARK}" alt=""><span class="wordmark">bitdrum</span>`;
  },
  icon(n) {
    n.classList.add("icon");
    n.innerHTML = `<svg viewBox="0 0 64 64">${ICONS[n.dataset.name] ?? ""}</svg>`;
  },
  chip(n) {
    n.classList.add("chip");
    const sym = n.dataset.sym;
    n.innerHTML = `<span class="glyph">${n.dataset.glyph ?? sym.slice(0, 1)}</span><span class="sym">${sym}</span>${n.dataset.name ? `<span class="nm">${n.dataset.name}</span>` : ""}`;
  },
  passkey(n) {
    n.classList.add("pk-wrap");
    n.innerHTML = `<div class="pk-dim"></div><div class="pk">${FACE}<p class="pk-title">${n.dataset.title ?? "Approve with Face ID"}</p><p class="pk-detail">${n.dataset.detail ?? ""}</p><p class="pk-state"><span class="pk-wait">Checking your passkey…</span><span class="pk-ok">${n.dataset.ok ?? "Approved"}</span></p></div>`;
  },
  end(n) {
    const tag = n.dataset.tag ?? "Your agent pays people.<br><em>You say when.</em>";
    n.innerHTML = `<div class="center end">
      <div data-c="lockup" class="lg" data-in="0.1" data-a="scale"></div>
      <p class="display h-md end-tag" data-in="0.55" data-a="words">${tag}</p>
      <div class="end-cta" data-in="1.25" data-a="up"><span class="cta-label">${n.dataset.label ?? "Get started"}</span><span class="cta-url">${n.dataset.url ?? "bitdrum.xyz"}</span></div>
      <p class="end-note" data-in="1.6" data-a="fade">${n.dataset.note ?? "Works in Claude on the web, desktop, iPhone and Android."}</p>
    </div>`;
  },
};

function expand(root) {
  for (let n = root.querySelector("[data-c]:not([data-built])"); n; n = root.querySelector("[data-c]:not([data-built])")) {
    n.dataset.built = "";
    COMPONENTS[n.dataset.c]?.(n);
  }
}

/** Wraps each word in a mask so it can slide up into place, keeping inline markup. */
function splitWords(el) {
  const words = [];
  const walk = (node) => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === Node.TEXT_NODE) {
        const frag = document.createDocumentFragment();
        for (const part of child.textContent.split(/(\s+)/)) {
          if (!part) continue;
          if (/^\s+$/.test(part)) {
            frag.append(" ");
            continue;
          }
          const w = document.createElement("span");
          w.className = "w";
          const wi = document.createElement("span");
          wi.className = "wi";
          wi.textContent = part;
          w.append(wi);
          frag.append(w);
          words.push(wi);
        }
        child.replaceWith(frag);
      } else if (child.nodeType === Node.ELEMENT_NODE && child.tagName !== "BR") {
        walk(child);
      }
    }
  };
  walk(el);
  return words;
}

function item(n) {
  const a = n.dataset.a ?? "up";
  const it = {
    el: n,
    a,
    in: Number(n.dataset.in),
    d: Number(n.dataset.d ?? DUR[a] ?? 0.7),
    out: n.dataset.out === undefined ? null : Number(n.dataset.out),
    ease: E[n.dataset.ease ?? EASE[a] ?? "outCubic"],
    dist: Number(n.dataset.dist ?? 44),
    press: n.dataset.press === undefined ? null : Number(n.dataset.press),
  };
  if (a === "words") {
    it.words = splitWords(n);
    it.stagger = Number(n.dataset.stagger ?? 0.07);
  }
  if (a === "type") {
    it.text = n.textContent.trim().replace(/\s+/g, " ");
    n.style.minHeight = `${n.getBoundingClientRect().height}px`;
    n.textContent = "";
    it.span = n.appendChild(document.createElement("span"));
    it.caret = n.appendChild(Object.assign(document.createElement("span"), { className: "caret" }));
    it.hold = Number(n.dataset.hold ?? 0.7);
  }
  if (a === "count") {
    it.from = Number(n.dataset.from ?? 0);
    it.to = Number(n.dataset.to);
    const dec = Number(n.dataset.dec ?? 0);
    const f = new Intl.NumberFormat("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
    it.fmt = (v) => `${n.dataset.pre ?? ""}${f.format(v)}${n.dataset.post ?? ""}`;
    n.textContent = it.fmt(it.from);
  }
  if (a === "draw") {
    it.len = n.getTotalLength();
    n.style.strokeDasharray = `${it.len} ${it.len}`;
    if (n.dataset.head !== undefined) {
      it.head = document.createElementNS(SVG, "circle");
      it.head.setAttribute("r", n.dataset.head || "9");
      it.head.setAttribute("class", "pulse-head");
      n.after(it.head);
    }
  }
  if (a === "reveal") {
    it.h = n.getBoundingClientRect().height;
    it.mt = parseFloat(getComputedStyle(n).marginTop) || 0;
  }
  return it;
}

function apply(it, local) {
  const raw = clamp((local - it.in) / it.d);
  const p = it.ease(raw);
  const x = it.out === null ? 0 : E.inCubic(clamp((local - it.out) / EXIT));
  const st = it.el.style;
  const press = it.press === null ? "" : ` scale(${1 - 0.05 * Math.sin(Math.PI * clamp((local - it.press) / 0.3))})`;
  switch (it.a) {
    case "up":
    case "down":
    case "left":
    case "right": {
      const d = (1 - p) * it.dist;
      const dx = it.a === "left" ? -d : it.a === "right" ? d : 0;
      const dy = it.a === "up" ? d : it.a === "down" ? -d : 0;
      st.opacity = p * (1 - x);
      st.transform = `translate3d(${dx}px, ${dy - 18 * x}px, 0)${press}`;
      break;
    }
    case "fade":
      st.opacity = p * (1 - x);
      if (press) st.transform = press;
      break;
    case "scale":
      st.opacity = p * (1 - x);
      st.transform = `scale(${lerp(Number(it.el.dataset.from ?? 0.9), 1, p) - 0.03 * x})${press}`;
      break;
    case "pop":
      st.opacity = clamp(raw * 3) * (1 - x);
      st.transform = `scale(${lerp(0.4, 1, E.outBack(raw))})${press}`;
      break;
    case "blur":
      st.opacity = p * (1 - x);
      st.filter = `blur(${(1 - p) * 16 + x * 10}px)`;
      st.transform = `scale(${lerp(1.06, 1, p)})`;
      break;
    case "words":
      st.opacity = 1 - x;
      it.words.forEach((w, i) => {
        const q = it.ease(clamp((local - it.in - i * it.stagger) / it.d));
        w.style.transform = `translate3d(0, ${(1 - q) * 118}%, 0)`;
      });
      break;
    case "type": {
      const n = Math.round(it.text.length * raw);
      if (it.span.textContent.length !== n) it.span.textContent = it.text.slice(0, n);
      const after = local - (it.in + it.d);
      const blink = Math.floor(after / 0.45) % 2 === 0;
      it.caret.style.opacity = local < it.in ? 0 : after < 0 ? 1 : after < it.hold && blink ? 1 : 0;
      st.opacity = 1 - x;
      break;
    }
    case "count":
      it.el.textContent = it.fmt(lerp(it.from, it.to, p));
      st.opacity = 1 - x;
      break;
    case "draw":
      st.strokeDashoffset = String(it.len * (1 - p));
      st.opacity = local < it.in ? 0 : 1 - x;
      if (it.head) {
        const pt = it.el.getPointAtLength(it.len * p);
        it.head.setAttribute("cx", pt.x);
        it.head.setAttribute("cy", pt.y);
        it.head.style.opacity = raw > 0 && raw < 1 ? 1 - x : 0;
      }
      break;
    case "grow":
      st.transformOrigin = "0 50%";
      st.transform = `scaleX(${p})`;
      st.opacity = 1 - x;
      break;
    case "growy":
      st.transformOrigin = "50% 100%";
      st.transform = `scaleY(${p})`;
      st.opacity = 1 - x;
      break;
    case "clip":
      st.clipPath = `inset(-20% ${(1 - p) * 100}% -20% 0)`;
      st.opacity = 1 - x;
      break;
    case "reveal": {
      // Opens to its natural height; with data-out it closes again.
      const k = p * (1 - x);
      const open = k >= 1;
      st.height = open ? "" : `${it.h * k}px`;
      st.marginTop = open ? "" : `${it.mt * k}px`;
      st.overflow = open ? "" : "hidden";
      st.opacity = clamp(p * 1.6) * (1 - x);
      st.transform = `translate3d(0, ${(1 - p) * 16}px, 0)${press}`;
      break;
    }
    default:
      st.opacity = 1 - x;
  }
}

/** The passkey prompt: slides up, scans, turns into a gold check, then leaves. */
function passkey(n) {
  const T = Number(n.dataset.in);
  const hold = Number(n.dataset.hold ?? 2.8);
  const q = (s) => n.querySelector(s);
  const sheet = q(".pk");
  const dim = q(".pk-dim");
  const scan = q(".pk-scan");
  const glyph = q(".pk-glyph");
  const corners = q(".pk-corners");
  const done = q(".pk-done");
  const circle = done.querySelector("circle");
  const check = done.querySelector("path");
  const wait = q(".pk-wait");
  const ok = q(".pk-ok");
  const len = check.getTotalLength();
  check.style.strokeDasharray = `${len} ${len}`;
  return (local) => {
    const pin = E.outCubic(clamp((local - T) / 0.5));
    const pout = E.inCubic(clamp((local - T - hold) / 0.4));
    const vis = pin * (1 - pout);
    n.style.visibility = vis > 0 ? "" : "hidden";
    dim.style.opacity = vis;
    sheet.style.opacity = vis;
    sheet.style.transform = `translate3d(0, ${(1 - pin) * 70 + pout * 50}px, 0) scale(${0.95 + 0.05 * pin})`;
    const s = clamp((local - T - 0.55) / 1.25);
    scan.setAttribute("y", String(14 + 68 * (0.5 - 0.5 * Math.cos(s * 2 * Math.PI))));
    scan.style.opacity = s > 0 && s < 1 ? 1 : 0;
    const d = clamp((local - T - 1.9) / 0.5);
    const face = 1 - clamp((local - T - 1.85) / 0.2);
    glyph.style.opacity = face;
    corners.style.opacity = face;
    done.style.opacity = d > 0 ? 1 : 0;
    circle.style.transform = `scale(${d > 0 ? E.outBack(d) : 0})`;
    check.style.strokeDashoffset = String(len * (1 - E.outCubic(clamp((local - T - 2.05) / 0.35))));
    wait.style.opacity = String(1 - clamp((local - T - 1.9) / 0.2));
    ok.style.opacity = String(clamp((local - T - 2.0) / 0.25));
  };
}

/** Three dots that breathe while something is loading. */
function dots(n) {
  const T = Number(n.closest("[data-in]")?.dataset.in ?? 0);
  const ds = [...n.querySelectorAll("i")];
  return (local) =>
    ds.forEach((d, i) => {
      const k = 0.5 + 0.5 * Math.sin((local - T) * 7 - i * 0.9);
      d.style.opacity = String(0.3 + 0.7 * k);
      d.style.transform = `translateY(${-6 * k}px)`;
    });
}

function prepare(stage) {
  return [...stage.querySelectorAll(".scene")].map((el) => {
    const [start, end] = el.dataset.t.split("-").map(Number);
    const s = { el, start, end, exit: Number(el.dataset.x ?? 0.5), zoom: Number(el.dataset.zoom ?? 0), items: [], anims: [] };
    el.style.visibility = "visible";
    for (const n of el.querySelectorAll("[data-in]")) if (n.dataset.c !== "passkey") s.items.push(item(n));
    for (const n of el.querySelectorAll(".pk-wrap")) s.anims.push(passkey(n));
    for (const n of el.querySelectorAll(".dots")) s.anims.push(dots(n));
    el.style.visibility = "hidden";
    return s;
  });
}

function renderScene(s, t, hooks) {
  const on = t >= s.start && t < s.end;
  s.el.style.visibility = on ? "visible" : "hidden";
  if (!on) return;
  const local = t - s.start;
  const len = s.end - s.start;
  const x = s.exit > 0 ? E.inCubic(clamp((local - (len - s.exit)) / s.exit)) : 0;
  const z = 1 + s.zoom * E.inOutSine(clamp(local / len));
  s.el.style.opacity = String(1 - x);
  s.el.style.transform = `translate3d(0, ${-26 * x}px, 0) scale(${z})`;
  for (const it of s.items) apply(it, local);
  for (const fn of s.anims) fn(local);
  hooks[s.el.id]?.(local, s);
}

function background() {
  const bg = document.createElement("div");
  bg.className = "bg";
  bg.innerHTML = '<div class="bg-glow a"></div><div class="bg-glow b"></div><div class="bg-grid"></div><canvas class="bg-grain" width="960" height="540"></canvas><div class="bg-vignette"></div>';
  const c = bg.querySelector("canvas");
  const ctx = c.getContext("2d");
  const img = ctx.createImageData(c.width, c.height);
  let seed = 0x2e9bff;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let r = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = 0; i < img.data.length; i += 4) {
    const v = Math.round(rand() * 255);
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return bg;
}

function play(duration) {
  const fit = () => {
    const k = Math.min(innerWidth / 1920, innerHeight / 1080);
    document.body.style.transformOrigin = "0 0";
    document.body.style.transform = `scale(${k})`;
  };
  fit();
  addEventListener("resize", fit);
  const t0 = performance.now();
  const tick = (now) => {
    window.__seek(((now - t0) / 1000) % duration);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/**
 * What the soundtrack should mark, read from the same timeline the picture
 * uses, so the sound follows any change to the timing. `data-sfx="kind@time"`
 * on an element adds a cue by hand, counted from its scene's start.
 */
function cues(scenes) {
  const out = [];
  scenes.forEach((s, i) => {
    const endCard = s.el.dataset.c === "end";
    if (endCard) {
      out.push({ t: s.start + 0.1, k: "sting" });
      return;
    }
    if (i > 0) out.push({ t: s.start + 0.12, k: "whoosh" });
    for (const it of s.items) {
      const t = s.start + it.in;
      const el = it.el;
      if (it.press !== null) out.push({ t: s.start + it.press, k: "click" });
      if (el.matches(".lockup")) out.push({ t, k: "logo" });
      else if (el.matches(".ready-mark")) out.push({ t, k: "approve" });
      else if (el.matches("rect.fill, .lock")) out.push({ t, k: "click" });
      else if (el.matches(".verdict, .verified")) out.push({ t, k: "ok" });
      else if (el.matches(".tl-row") && !el.querySelector(".dot-settled")) out.push({ t, k: "pop" });
      else if (it.a === "type") out.push({ t, k: "type", d: it.d, text: it.text });
      else if (it.a === "pop") out.push({ t, k: "pop" });
      else if (it.a === "count") out.push({ t, k: "count", d: it.d });
      else if (it.a === "draw" && it.head) out.push({ t, k: "pulse", d: it.d });
      else if (it.a === "grow") out.push({ t, k: "rise", d: it.d });
      if (el.classList.contains("card") && i > 0 && it.in > 0.6) out.push({ t, k: "swish" });
      if (el.matches(".settled, .tx") || (el.matches(".tl-row") && el.querySelector(".dot-settled"))) out.push({ t, k: "success" });
      if (el.matches(".evil")) out.push({ t, k: "alert" });
      if (el.matches(".chosen")) out.push({ t, k: "select" });
    }
    for (const n of s.el.querySelectorAll(".pk-wrap")) {
      const T = s.start + Number(n.dataset.in);
      out.push({ t: T, k: "sheet" }, { t: T + 0.55, k: "scan", d: 1.25 }, { t: T + 1.9, k: "approve" });
    }
    for (const n of s.el.querySelectorAll("[data-sfx]")) {
      for (const cue of n.dataset.sfx.split(",")) {
        const [k, at] = cue.trim().split("@");
        out.push({ t: s.start + Number(at), k, d: 1.6 });
      }
    }
  });
  return out.sort((a, b) => a.t - b.t);
}

/** Starts the page. `hooks` maps a scene's id to extra drawing for that scene: (local, scene) => void. */
export function boot(hooks = {}) {
  const stage = document.getElementById("stage");
  const duration = Number(stage.dataset.duration);
  const poster = Number(stage.dataset.poster ?? duration / 2);
  window.__ready = (async () => {
    stage.prepend(background());
    expand(stage);
    await Promise.all([
      document.fonts.load("italic 850 100px Archivo"),
      document.fonts.load("850 100px Archivo"),
      document.fonts.load("400 100px Archivo"),
      document.fonts.load('400 100px "JetBrains Mono"'),
      document.fonts.load('700 100px "JetBrains Mono"'),
    ]);
    await document.fonts.ready;
    await Promise.all([...document.images].map((img) => img.decode().catch(() => {})));
    hooks.setup?.(stage);
    const scenes = prepare(stage);
    const endCard = scenes.find((sc) => sc.el.dataset.c === "end");
    // For the soundtrack: the beat drops on the first scene after the opening and stops for the end card.
    window.__sound = () => ({ duration, drop: scenes[1]?.start ?? 0, end: endCard ? endCard.start : duration, cues: cues(scenes) });
    const glowA = stage.querySelector(".bg-glow.a");
    const glowB = stage.querySelector(".bg-glow.b");
    window.__seek = (t) => {
      glowA.style.transform = `translate3d(${-560 + 130 * Math.sin(t / 6)}px, ${-780 + 90 * Math.cos(t / 7.5)}px, 0)`;
      glowB.style.transform = `translate3d(${880 + 150 * Math.cos(t / 7)}px, ${120 + 110 * Math.sin(t / 5.5)}px, 0)`;
      for (const s of scenes) renderScene(s, t, hooks);
      hooks.frame?.(t);
    };
    window.__seek(0);
    return { duration, poster };
  })();
  if (!new URLSearchParams(location.search).has("render")) window.__ready.then(({ duration }) => play(duration));
}
