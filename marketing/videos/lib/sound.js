/**
 * Bitdrum soundtrack, synthesized offline with Web Audio: an upbeat music bed
 * (C major, I–V–vi–IV, 118 BPM) and sound effects timed to the page's own cues.
 * Every sound is generated here, with no samples and no third-party music, and
 * the same page always renders the same audio.
 *
 * The bed builds quietly under the opening, lands on the first content scene
 * (the "drop"), grooves until the end card, then stops for a logo sting.
 */

const SR = 48000;
const BPM = 118;
const BEAT = 60 / BPM;
const BAR = 4 * BEAT;
const midi = (m) => 440 * 2 ** ((m - 69) / 12);
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const TINY = 0.0001;

// C, G, Am, F: pad voicing, bass root and arpeggio tones, voice-led close together.
const PROG = [
  { pad: [52, 55, 60, 64], root: 36, arp: [72, 76, 79, 84] },
  { pad: [50, 55, 59, 62], root: 43, arp: [71, 74, 79, 83] },
  { pad: [52, 57, 60, 64], root: 45, arp: [72, 76, 81, 84] },
  { pad: [53, 57, 60, 65], root: 41, arp: [72, 77, 81, 84] },
];
const ARP = [0, 1, 2, 3, 2, 1, 2, 3];
// C major pentatonic, for rising "plinks" when things pop in.
const PENTA = [84, 86, 88, 91, 93, 96, 98, 100];

function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let r = Math.imul(s ^ (s >>> 15), 1 | s);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/* --- Plumbing --------------------------------------------------------------- */

function noiseBuffer(ctx, rand, seconds) {
  const b = ctx.createBuffer(1, Math.floor(SR * seconds), SR);
  const d = b.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = rand() * 2 - 1;
  return b;
}

/** A stereo room: decaying noise, a little darker on the right. */
function impulse(ctx, rand, seconds, decay) {
  const len = Math.floor(SR * seconds);
  const b = ctx.createBuffer(2, len, SR);
  for (let ch = 0; ch < 2; ch++) {
    const d = b.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const n = rand() * 2 - 1;
      lp += (n - lp) * (ch ? 0.55 : 0.7);
      d[i] = lp * (1 - i / len) ** decay;
    }
  }
  return b;
}

function buses(ctx, rand) {
  const master = ctx.createGain();
  master.gain.value = 0.8;
  const glue = ctx.createDynamicsCompressor();
  glue.threshold.value = -16;
  glue.knee.value = 10;
  glue.ratio.value = 2.5;
  glue.attack.value = 0.012;
  glue.release.value = 0.22;
  master.connect(glue).connect(ctx.destination);

  const reverb = ctx.createConvolver();
  reverb.buffer = impulse(ctx, rand, 2.6, 2.6);
  const reverbOut = ctx.createGain();
  reverbOut.gain.value = 0.42;
  reverb.connect(reverbOut).connect(master);

  // Dotted-eighth echo, panned right, darkening as it repeats.
  const delay = ctx.createDelay(2);
  delay.delayTime.value = BEAT * 0.75;
  const tone = ctx.createBiquadFilter();
  tone.type = "lowpass";
  tone.frequency.value = 2600;
  const feedback = ctx.createGain();
  feedback.gain.value = 0.3;
  delay.connect(tone).connect(feedback).connect(delay);
  const pan = ctx.createStereoPanner();
  pan.pan.value = 0.4;
  const delayOut = ctx.createGain();
  delayOut.gain.value = 0.32;
  tone.connect(pan).connect(delayOut).connect(master);

  const music = ctx.createGain();
  music.gain.value = 0.4;
  // Dips the bed under chimes and typing, the way a mix makes room for a voice.
  const musicDuck = ctx.createGain();
  music.connect(musicDuck).connect(master);
  // Pad and bass go through here; the kick pumps it, the modern "sidechain" feel.
  const duck = ctx.createGain();
  duck.connect(music);
  const sfx = ctx.createGain();
  sfx.gain.value = 0.95;
  sfx.connect(master);
  const tail = ctx.createGain();
  tail.connect(master);

  const send = (node, rev = 0, echo = 0) => {
    if (rev) node.connect(gain(ctx, rev)).connect(reverb);
    if (echo) node.connect(gain(ctx, echo)).connect(delay);
  };
  return { master, music, musicDuck, duck, sfx, tail, send };
}

function gain(ctx, v) {
  const g = ctx.createGain();
  g.gain.value = v;
  return g;
}

function osc(ctx, type, freq, t, stop) {
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(freq, 0);
  o.start(t);
  o.stop(stop);
  return o;
}

function noiseSrc(ctx, noise, rand, t, stop) {
  const s = ctx.createBufferSource();
  s.buffer = noise;
  s.loop = true;
  s.start(t, rand() * 1.5);
  s.stop(stop);
  return s;
}

function filter(ctx, type, freq, q = 0.7) {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  f.Q.value = q;
  return f;
}

/** A gain that rises fast to `peak` and decays exponentially by `end`. */
function hit(ctx, t, peak, end, attack = 0.004) {
  const g = ctx.createGain();
  g.gain.setValueAtTime(TINY, Math.max(0, t - 0.001));
  g.gain.exponentialRampToValueAtTime(peak, t + attack);
  g.gain.exponentialRampToValueAtTime(TINY, end);
  return g;
}

/* --- Instruments ------------------------------------------------------------ */

function pad(ctx, dest, notes, t, dur, level = 0.026) {
  notes.forEach((n, i) => {
    for (const side of [-1, 1]) {
      const o = osc(ctx, "sawtooth", midi(n), t, t + dur + 0.8);
      o.detune.value = side * 9 + (i - 1.5) * 2;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(level, t + 0.4);
      g.gain.setValueAtTime(level, t + dur);
      g.gain.linearRampToValueAtTime(0, t + dur + 0.7);
      const p = ctx.createStereoPanner();
      p.pan.value = side * (0.2 + 0.12 * i);
      o.connect(g).connect(p).connect(dest);
    }
  });
}

function bass(ctx, dest, note, t, dur) {
  const f = midi(note);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(0.27, t + 0.012);
  g.gain.setTargetAtTime(0.19, t + 0.05, 0.12);
  g.gain.setValueAtTime(0.19, t + dur - 0.04);
  g.gain.linearRampToValueAtTime(0, t + dur);
  osc(ctx, "sine", f, t, t + dur + 0.02).connect(g);
  // An octave of triangle so phone speakers still hear the line.
  osc(ctx, "triangle", f * 2, t, t + dur + 0.02).connect(gain(ctx, 0.22)).connect(g);
  g.connect(dest);
}

function kick(ctx, dest, noise, rand, t, v = 1) {
  const o = osc(ctx, "sine", 150, t, t + 0.46);
  o.frequency.setValueAtTime(150, t);
  o.frequency.exponentialRampToValueAtTime(46, t + 0.11);
  o.connect(hit(ctx, t, 0.78 * v, t + 0.42)).connect(dest);
  noiseSrc(ctx, noise, rand, t, t + 0.02).connect(filter(ctx, "highpass", 2500)).connect(hit(ctx, t, 0.1 * v, t + 0.012, 0.001)).connect(dest);
}

function clap(ctx, dest, noise, rand, t, out) {
  const bp = filter(ctx, "bandpass", 1350, 0.9);
  const g = ctx.createGain();
  g.gain.setValueAtTime(TINY, Math.max(0, t - 0.001));
  for (const k of [0, 0.011, 0.022]) {
    g.gain.setValueAtTime(0.3, t + k);
    g.gain.exponentialRampToValueAtTime(0.03, t + k + 0.009);
  }
  g.gain.setValueAtTime(0.2, t + 0.031);
  g.gain.exponentialRampToValueAtTime(TINY, t + 0.26);
  noiseSrc(ctx, noise, rand, t, t + 0.3).connect(bp).connect(g).connect(dest);
  out.send(g, 0.35);
}

function hat(ctx, dest, noise, rand, t, v) {
  const p = ctx.createStereoPanner();
  p.pan.value = 0.25;
  noiseSrc(ctx, noise, rand, t, t + 0.07).connect(filter(ctx, "highpass", 7800)).connect(hit(ctx, t, 0.1 * v, t + 0.05, 0.001)).connect(p).connect(dest);
}

function pluck(ctx, dest, note, t, v) {
  const f = midi(note);
  const lp = filter(ctx, "lowpass", 4200, 2.2);
  lp.frequency.setValueAtTime(4200, t);
  lp.frequency.exponentialRampToValueAtTime(700, t + 0.2);
  const g = hit(ctx, t, 0.07 * v, t + 0.34, 0.003);
  osc(ctx, "square", f, t, t + 0.36).connect(lp);
  const o2 = osc(ctx, "sawtooth", f * 1.004, t, t + 0.36);
  o2.connect(gain(ctx, 0.6)).connect(lp);
  lp.connect(g).connect(dest);
}

/** A glassy bell: a sine and three softer partials, each decaying at its own pace. */
function bell(ctx, dest, note, t, v = 1, decay = 1.4) {
  const f = midi(note);
  for (const [mult, amp, dk] of [
    [1, 1, 1],
    [2, 0.32, 0.6],
    [3.01, 0.16, 0.42],
    [4.2, 0.07, 0.28],
  ]) {
    osc(ctx, "sine", f * mult, t, t + decay * dk + 0.05).connect(hit(ctx, t, 0.15 * v * amp, t + decay * dk, 0.003)).connect(dest);
  }
}

function riser(ctx, dest, noise, rand, t0, t1, peak) {
  if (t1 - t0 < 0.1) return;
  const bp = filter(ctx, "bandpass", 300, 1.1);
  bp.frequency.setValueAtTime(300, t0);
  bp.frequency.exponentialRampToValueAtTime(6500, t1);
  const g = ctx.createGain();
  g.gain.setValueAtTime(TINY, t0);
  g.gain.exponentialRampToValueAtTime(peak, t1 - 0.01);
  g.gain.linearRampToValueAtTime(0, t1 + 0.03);
  noiseSrc(ctx, noise, rand, t0, t1 + 0.05).connect(bp).connect(g).connect(dest);
  const s = osc(ctx, "sine", 220, t0, t1 + 0.05);
  s.frequency.setValueAtTime(220, t0);
  s.frequency.exponentialRampToValueAtTime(1100, t1);
  const sg = ctx.createGain();
  sg.gain.setValueAtTime(0, t0);
  sg.gain.linearRampToValueAtTime(peak * 0.18, t1 - 0.01);
  sg.gain.linearRampToValueAtTime(0, t1 + 0.03);
  s.connect(sg).connect(dest);
}

/** A soft landing: a sub thump and a wash of high noise. */
function impact(ctx, out, noise, rand, t, v) {
  const o = osc(ctx, "sine", 90, t, t + 1.3);
  o.frequency.setValueAtTime(90, t);
  o.frequency.exponentialRampToValueAtTime(38, t + 0.5);
  o.connect(hit(ctx, t, 0.75 * v, t + 1.2, 0.005)).connect(out.sfx);
  const crash = noiseSrc(ctx, noise, rand, t, t + 2.2).connect(filter(ctx, "highpass", 5500)).connect(hit(ctx, t, 0.07 * v, t + 2.0, 0.003));
  crash.connect(out.sfx);
  out.send(crash, 0.5);
}

/* --- Music bed -------------------------------------------------------------- */

function duck(param, t) {
  param.setValueAtTime(1, Math.max(0, t - 0.004));
  param.linearRampToValueAtTime(0.38, t + 0.012);
  param.linearRampToValueAtTime(1, t + BEAT * 0.6);
}

function music(ctx, out, noise, rand, { duration, drop, end }) {
  const lead = Math.ceil(drop / BAR);
  const t0 = drop - lead * BAR; // a bar line falls exactly on the drop
  const padLP = filter(ctx, "lowpass", 380, 0.6);
  padLP.frequency.setValueAtTime(380, 0);
  padLP.frequency.exponentialRampToValueAtTime(1500, Math.max(0.5, drop));
  padLP.frequency.setValueAtTime(1900, drop);
  padLP.frequency.setValueAtTime(1900, Math.max(drop, end - BAR));
  padLP.frequency.exponentialRampToValueAtTime(5200, end);
  const padBus = gain(ctx, 0.9);
  padLP.connect(padBus).connect(out.duck);
  out.send(padBus, 0.3);
  const bassBus = gain(ctx, 1);
  bassBus.connect(out.duck);
  const drums = gain(ctx, 0.85);
  drums.connect(out.music);
  const arp = gain(ctx, 1);
  arp.connect(out.music);
  out.send(arp, 0.22, 0.45);

  for (let b = 0; t0 + b * BAR < end; b++) {
    const s = t0 + b * BAR;
    const chord = PROG[(((b - lead) % 4) + 4) % 4];
    const main = s >= drop - 1e-3;
    const from = Math.max(0, s);
    const to = Math.min(s + BAR, end);
    if (to <= from) continue;
    pad(ctx, padLP, chord.pad, from, to - from);
    for (let e = 0; e < 8; e++) {
      const t = s + (e * BEAT) / 2;
      if (t < 0.05 || t >= end - 0.03) continue;
      // The arpeggio creeps in during the last bars before the drop.
      if (!main && t < drop - 2 * BAR) continue;
      const v = main ? 1 : 0.25 + 0.6 * clamp((t - (drop - 2 * BAR)) / (2 * BAR));
      pluck(ctx, arp, chord.arp[ARP[e]], t, v * (e % 2 ? 0.78 : 1));
    }
    if (!main) continue;
    for (let k = 0; k < 4; k++) {
      const t = s + k * BEAT;
      if (t >= end - 0.03) break;
      kick(ctx, drums, noise, rand, t);
      duck(out.duck.gain, t);
      bass(ctx, bassBus, chord.root, t, BEAT * 0.92);
      if (k % 2) clap(ctx, drums, noise, rand, t, out);
      hat(ctx, drums, noise, rand, t + BEAT / 2, 1);
      hat(ctx, drums, noise, rand, t + BEAT / 4, 0.32);
      hat(ctx, drums, noise, rand, t + (3 * BEAT) / 4, 0.32);
      // 16th hats in the last bar lift into the end card.
      if (t >= end - BAR) hat(ctx, drums, noise, rand, t + (BEAT * 5) / 8, 0.5);
    }
  }

  // Lift into the drop, and land on it.
  riser(ctx, out.music, noise, rand, Math.max(0.2, drop - BAR / 2), drop, 0.16);
  impact(ctx, out, noise, rand, drop, 0.55);

  // The bed stops cleanly as the end card arrives.
  out.music.gain.setValueAtTime(0.4, Math.max(0, end - 0.05));
  out.music.gain.linearRampToValueAtTime(0, end + 0.04);

  // Under the end card: the home chord, drifting out.
  const home = filter(ctx, "lowpass", 1400, 0.5);
  const homeGain = gain(ctx, 0.9);
  home.connect(homeGain).connect(out.tail);
  out.send(homeGain, 0.4);
  const tailStart = end + 0.6;
  if (duration - tailStart > 1) pad(ctx, home, [48, 55, 60, 64, 67], tailStart, duration - tailStart - 0.9, 0.018);
  out.tail.gain.setValueAtTime(1, Math.max(0, duration - 1.6));
  out.tail.gain.linearRampToValueAtTime(0, duration - 0.05);
}

/* --- Sound effects ---------------------------------------------------------- */

function whoosh(ctx, out, noise, rand, t, dur = 0.6, v = 1, lo = 350, hi = 4200) {
  const t0 = Math.max(0, t - dur * 0.55);
  const bp = filter(ctx, "bandpass", lo, 1.3);
  bp.frequency.setValueAtTime(lo, t0);
  bp.frequency.exponentialRampToValueAtTime(hi, t0 + dur * 0.7);
  bp.frequency.exponentialRampToValueAtTime(hi * 0.45, t0 + dur);
  const g = ctx.createGain();
  g.gain.setValueAtTime(TINY, t0);
  g.gain.exponentialRampToValueAtTime(1.2 * v, t0 + dur * 0.6);
  g.gain.exponentialRampToValueAtTime(TINY, t0 + dur);
  const p = ctx.createStereoPanner();
  p.pan.setValueAtTime(-0.6, t0);
  p.pan.linearRampToValueAtTime(0.6, t0 + dur);
  noiseSrc(ctx, noise, rand, t0, t0 + dur + 0.02).connect(bp).connect(g).connect(p).connect(out.sfx);
  const body = ctx.createGain();
  body.gain.setValueAtTime(TINY, t0);
  body.gain.exponentialRampToValueAtTime(0.4 * v, t0 + dur * 0.6);
  body.gain.exponentialRampToValueAtTime(TINY, t0 + dur);
  noiseSrc(ctx, noise, rand, t0, t0 + dur + 0.02).connect(filter(ctx, "lowpass", 520)).connect(body).connect(out.sfx);
  out.send(g, 0.2);
}

function click(ctx, out, noise, rand, t) {
  osc(ctx, "sine", 2300, t, t + 0.05).connect(hit(ctx, t, 0.3, t + 0.03, 0.001)).connect(out.sfx);
  const thock = osc(ctx, "sine", 620, t, t + 0.08);
  thock.frequency.setValueAtTime(620, t);
  thock.frequency.exponentialRampToValueAtTime(380, t + 0.05);
  thock.connect(hit(ctx, t, 0.45, t + 0.07, 0.001)).connect(out.sfx);
  noiseSrc(ctx, noise, rand, t, t + 0.01).connect(filter(ctx, "highpass", 4000)).connect(hit(ctx, t, 0.15, t + 0.006, 0.001)).connect(out.sfx);
}

function tick(ctx, out, noise, rand, t, freq, v) {
  const p = ctx.createStereoPanner();
  p.pan.value = (rand() - 0.5) * 0.3;
  noiseSrc(ctx, noise, rand, t, t + 0.03).connect(filter(ctx, "bandpass", freq, 1.4)).connect(hit(ctx, t, v, t + 0.02, 0.0008)).connect(p).connect(out.sfx);
}

/** Keystrokes while text types itself, a little uneven like real typing. */
function typing(ctx, out, noise, rand, t, d, text) {
  const n = text.length;
  for (let i = 0; i < n; i++) {
    if (rand() < 0.18) continue;
    const at = t + (d * (i + 0.5)) / n + (rand() - 0.5) * 0.012;
    const space = text[i] === " ";
    tick(ctx, out, noise, rand, at, space ? 1500 : 3000 + rand() * 1600, space ? 0.42 : 0.32 + rand() * 0.12);
  }
}

function plink(ctx, out, note, t, v = 1) {
  const f = midi(note);
  const o = osc(ctx, "sine", f * 0.7, t, t + 0.3);
  o.frequency.setValueAtTime(f * 0.7, t);
  o.frequency.exponentialRampToValueAtTime(f, t + 0.018);
  const g = hit(ctx, t, 0.2 * v, t + 0.24, 0.003);
  o.connect(g).connect(out.sfx);
  osc(ctx, "triangle", f * 2, t, t + 0.15).connect(hit(ctx, t, 0.05 * v, t + 0.12, 0.002)).connect(out.sfx);
  out.send(g, 0.25);
}

function chime(ctx, out, notes, t, v = 1, gap = 0.085, decay = 1.4) {
  const g = gain(ctx, 1);
  g.connect(out.sfx);
  out.send(g, 0.4, 0.15);
  notes.forEach((n, i) => bell(ctx, g, n, t + i * gap, v * (i === notes.length - 1 ? 0.9 : 1), decay));
}

/** The passkey scan: a soft tone that follows the scan line down and back. */
function scan(ctx, out, noise, rand, t, d) {
  const curve = new Float32Array(64);
  for (let i = 0; i < curve.length; i++) curve[i] = 620 + 420 * (0.5 - 0.5 * Math.cos((i / (curve.length - 1)) * 2 * Math.PI));
  const o = osc(ctx, "sine", 620, t, t + d + 0.05);
  o.frequency.setValueCurveAtTime(curve, t, d);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(0.06, t + 0.1);
  g.gain.setValueAtTime(0.06, t + d - 0.15);
  g.gain.linearRampToValueAtTime(0, t + d);
  const trem = osc(ctx, "sine", 13, t, t + d + 0.05);
  const depth = gain(ctx, 0.025);
  trem.connect(depth).connect(g.gain);
  o.connect(g).connect(out.sfx);
  const bp = filter(ctx, "bandpass", 2400, 3);
  bp.frequency.setValueCurveAtTime(curve.map((f) => f * 3.5), t, d);
  const ng = ctx.createGain();
  ng.gain.setValueAtTime(0, t);
  ng.gain.linearRampToValueAtTime(0.09, t + 0.1);
  ng.gain.setValueAtTime(0.09, t + d - 0.15);
  ng.gain.linearRampToValueAtTime(0, t + d);
  noiseSrc(ctx, noise, rand, t, t + d + 0.05).connect(bp).connect(ng).connect(out.sfx);
}

function rise(ctx, out, t, d) {
  const o = osc(ctx, "sine", 300, t, t + d + 0.1);
  o.frequency.setValueAtTime(300, t);
  o.frequency.exponentialRampToValueAtTime(900, t + d);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(0.075, t + d * 0.3);
  g.gain.linearRampToValueAtTime(0, t + d);
  o.connect(g).connect(out.sfx);
}

/** A counter rolling up: ticks that slow down as the number settles. */
function countTicks(ctx, out, noise, rand, t, d) {
  const n = 14;
  for (let k = 1; k <= n; k++) {
    const u = 1 - (1 - k / n) ** (1 / 3); // inverse of the counter's ease-out
    tick(ctx, out, noise, rand, t + u * d, 4200, 0.16);
  }
}

/** The pulse line: a rising sweep while it draws, and a monitor beep at the spike. */
function pulse(ctx, out, t, d) {
  const o = osc(ctx, "sine", 220, t, t + d + 0.1);
  o.frequency.setValueAtTime(220, t);
  o.frequency.exponentialRampToValueAtTime(660, t + d);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(0.05, t + d * 0.4);
  g.gain.linearRampToValueAtTime(0, t + d);
  o.connect(g).connect(out.sfx);
  const b = t + d * 0.5;
  const beep = ctx.createGain();
  beep.gain.setValueAtTime(0, b);
  beep.gain.linearRampToValueAtTime(0.16, b + 0.006);
  beep.gain.setValueAtTime(0.16, b + 0.1);
  beep.gain.linearRampToValueAtTime(0, b + 0.14);
  osc(ctx, "sine", 988, b, b + 0.16).connect(beep);
  osc(ctx, "sine", 1976, b, b + 0.16).connect(gain(ctx, 0.15)).connect(beep);
  beep.connect(out.sfx);
  out.send(beep, 0.3, 0.2);
}

function alert(ctx, out, t) {
  [
    [330, 0, 0.11],
    [262, 0.13, 0.17],
  ].forEach(([f, at, len]) => {
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t + at);
    g.gain.linearRampToValueAtTime(0.13, t + at + 0.006);
    g.gain.setValueAtTime(0.13, t + at + len - 0.03);
    g.gain.linearRampToValueAtTime(0, t + at + len);
    osc(ctx, "square", f, t + at, t + at + len + 0.02).connect(filter(ctx, "lowpass", 1300)).connect(g).connect(out.sfx);
  });
}

/** The end card: a lift, an impact, a wide chord and a run of bells. */
function sting(ctx, out, noise, rand, t, duration) {
  riser(ctx, out.sfx, noise, rand, Math.max(0, t - 1.1), t, 0.17);
  impact(ctx, out, noise, rand, t, 1);
  const lp = filter(ctx, "lowpass", 7000, 0.7);
  lp.frequency.setValueAtTime(7000, t);
  lp.frequency.exponentialRampToValueAtTime(1300, t + 2.4);
  const g = ctx.createGain();
  const release = Math.min(t + 4.6, duration - 0.1);
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(1, t + 0.008);
  g.gain.linearRampToValueAtTime(0.55, t + 0.7);
  g.gain.linearRampToValueAtTime(0, release);
  lp.connect(g).connect(out.sfx);
  out.send(g, 0.45);
  [36, 48, 55, 60, 64, 67, 74].forEach((n, i) => {
    for (const side of [-1, 1]) {
      const o = osc(ctx, "sawtooth", midi(n), t, release + 0.05);
      o.detune.value = side * 8;
      const p = ctx.createStereoPanner();
      p.pan.value = side * 0.12 * i;
      o.connect(gain(ctx, 0.028)).connect(p).connect(lp);
    }
  });
  chime(ctx, out, [84, 88, 91, 96], t + 0.03, 0.7, 0.065, 2.2);
}

function effects(ctx, out, noise, rand, cues, duration) {
  let dipUntil = -1;
  const dip = (t, hold, depth) => {
    if (t - 0.06 < dipUntil) return;
    const p = out.musicDuck.gain;
    p.setValueAtTime(1, t - 0.06);
    p.linearRampToValueAtTime(depth, t + 0.02);
    p.setValueAtTime(depth, t + hold);
    p.linearRampToValueAtTime(1, t + hold + 0.35);
    dipUntil = t + hold + 0.35;
  };
  const last = {};
  let run = 0;
  let lastPop = -1;
  for (const c of cues) {
    // One of each kind at a time, except pops and keystrokes.
    const gap = c.k === "pop" ? 0.035 : c.k === "type" ? 0 : c.k === "swish" ? 0.2 : 0.35;
    if (last[c.k] !== undefined && c.t - last[c.k] < gap) continue;
    if (c.k === "swish" && last.whoosh !== undefined && c.t - last.whoosh < 0.6) continue;
    last[c.k] = c.t;
    switch (c.k) {
      case "whoosh":
        whoosh(ctx, out, noise, rand, c.t, 0.62, 0.9);
        break;
      case "swish":
        whoosh(ctx, out, noise, rand, c.t + 0.1, 0.32, 0.75, 900, 5200);
        break;
      case "sheet":
        whoosh(ctx, out, noise, rand, c.t + 0.15, 0.36, 0.85, 700, 3600);
        break;
      case "click":
        click(ctx, out, noise, rand, c.t);
        break;
      case "type":
        dip(c.t, c.d, 0.72);
        typing(ctx, out, noise, rand, c.t, c.d, c.text);
        break;
      case "pop":
        run = c.t - lastPop < 0.45 ? run + 1 : 0;
        lastPop = c.t;
        {
          // Up the scale and back down again, for long runs like the 12 recovery words.
          const span = 2 * PENTA.length - 2;
          const at = run % span;
          plink(ctx, out, PENTA[at < PENTA.length ? at : span - at], c.t + 0.02, 0.9);
        }
        break;
      case "count":
        countTicks(ctx, out, noise, rand, c.t, c.d);
        break;
      case "rise":
        rise(ctx, out, c.t, c.d);
        break;
      case "pulse":
        pulse(ctx, out, c.t, c.d);
        break;
      case "scan":
        scan(ctx, out, noise, rand, c.t, c.d);
        break;
      case "approve":
        dip(c.t, 0.5, 0.6);
        chime(ctx, out, [79, 84], c.t, 1);
        break;
      case "success":
        dip(c.t, 0.6, 0.6);
        chime(ctx, out, [84, 88, 91, 96], c.t, 0.95, 0.07, 1.6);
        break;
      case "select":
        click(ctx, out, noise, rand, c.t);
        chime(ctx, out, [88], c.t + 0.02, 0.7);
        break;
      case "ok":
        dip(c.t, 0.4, 0.7);
        chime(ctx, out, [84, 88], c.t + 0.05, 0.7, 0.07, 1.1);
        break;
      case "swap":
        whoosh(ctx, out, noise, rand, c.t + 0.85, 1.5, 0.7, 300, 2600);
        break;
      case "alert":
        alert(ctx, out, c.t);
        break;
      case "logo":
        chime(ctx, out, [72, 79, 84], c.t, 0.6, 0.06, 1.8);
        impact(ctx, out, noise, rand, c.t, 0.45);
        break;
      case "sting":
        sting(ctx, out, noise, rand, c.t, duration);
        break;
    }
  }
}

/* --- Render ----------------------------------------------------------------- */

function wav16(buffer, peak, scale) {
  const ch = [buffer.getChannelData(0), buffer.getChannelData(1)];
  let max = 0;
  for (const d of ch) for (let i = 0; i < d.length; i++) max = Math.max(max, Math.abs(d[i]));
  const k = scale ?? (max > 0 ? peak / max : 1);
  const n = buffer.length;
  const bytes = new Uint8Array(44 + n * 4);
  const v = new DataView(bytes.buffer);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  v.setUint32(4, 36 + n * 4, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 2, true);
  v.setUint32(24, SR, true);
  v.setUint32(28, SR * 4, true);
  v.setUint16(32, 4, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, n * 4, true);
  for (let i = 0, o = 44; i < n; i++) {
    for (const d of ch) {
      v.setInt16(o, Math.round(clamp(d[i] * k, -1, 1) * 32767), true);
      o += 2;
    }
  }
  return bytes;
}

/** Renders the soundtrack for a page's cues and returns it as a 16-bit WAV, peaking at −1 dBFS. */
export async function soundtrack({ duration, drop, end, cues, only, scale }) {
  const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: Math.ceil(duration * SR), sampleRate: SR });
  const rand = prng(0xb17d);
  const noise = noiseBuffer(ctx, rand, 2);
  const out = buses(ctx, rand);
  // `only` renders one stem ("music" or "sfx") for checking the balance; `scale` then
  // replaces peak normalisation so stems keep their levels relative to each other.
  if (only !== "sfx") music(ctx, out, noise, rand, { duration, drop, end });
  if (only !== "music") effects(ctx, out, noise, rand, cues, duration);
  const buffer = await ctx.startRendering();
  const bytes = wav16(buffer, 0.89, scale);
  window.__wav = bytes;
  window.__b64 = (start, len) => {
    const sub = bytes.subarray(start, start + len);
    let s = "";
    for (let i = 0; i < sub.length; i += 0x8000) s += String.fromCharCode.apply(null, sub.subarray(i, i + 0x8000));
    return btoa(s);
  };
  return bytes.length;
}
