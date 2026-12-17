/* Bud Finder signal processing.
 * Pure functions/classes with no DOM access, shared by the page (app.js) and tools/replay.js.
 *
 * Pipeline
 *   1. Auto-tune: play a stepped tone sweep, measure SNR per frequency from the raw mic,
 *      pick up to K well-spaced tones that this earbud + phone pass best.
 *   2. Probe: the best tone alone at full volume (one tone keeps all the speaker's power in one band:
 *      ~8-9 dB more sensitive than splitting it across 4 tones). The app steps to the next-best tone
 *      when it hears nothing for a while, to get around echo dead spots. makeMultitone handles 1..K tones.
 *   3. Detect: the audio worklet mixes the mic down at each tone and at reference bands ±REF_OFFSET Hz,
 *      giving one complex value per carrier every 10 ms. The Detector integrates them coherently over
 *      100 ms after removing a Doppler phase ramp (velocity search), so moving the phone doesn't smear the
 *      tone, and compares tone power to the reference bands treated identically (unbiased SNR).
 *      The winning velocity is the phone's speed toward (-) / away from (+) the earbud.
 */
(function (root) {
'use strict';
const D = {};
D.VERSION = 'v6';
D.BLOCK_RATE = 100;      // complex samples per second per carrier (10 ms blocks)
D.REF_OFFSET = 400;      // Hz; a multiple of BLOCK_RATE so a strong tone sits on the reference bands' nulls
D.K = 4;                 // max simultaneous tones
D.MIN_SPACING = 1000;    // Hz between chosen tones
D.C = 343;               // speed of sound, m/s
D.SPAN = 20;             // blocks per measurement (200 ms), updated every 5 blocks
D.SUB = 10;              // coherent integration length in blocks (100 ms)
D.V_MAX = 1.5;           // m/s velocity search range
D.V_STEP = 0.1;
D.FALLBACK_TONES = [3500, 5000, 6500, 8000];

D.blockSize = sr => Math.round(sr / D.BLOCK_RATE);

// ---------- small helpers
const median = a => { const b = Array.from(a).sort((x, y) => x - y), m = b.length >> 1; return b.length ? (b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2) : NaN; };
D.median = median;
const db10 = x => (x > 1e-30 && x < Infinity) ? 10 * Math.log10(x) : (x >= Infinity ? 300 : -300);
const _hann = {};
function hann(n) { if (!_hann[n]) { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n); _hann[n] = a; } return _hann[n]; }

// In-place radix-2 complex FFT.
D.fft = function (re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), h = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < h; k++) {
        const a = i + k, b = a + h;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
};

// ---------- 1. auto-tune sweep
D.sweepPlan = function (sr) {
  const top = Math.min(19500, Math.floor((sr / 2 - 1500) / 500) * 500);
  const freqs = []; for (let f = 1500; f <= top; f += 500) freqs.push(f);
  const lead = 1.0, step = 0.15, tail = 1.0;
  return { freqs, lead, step, tail, dur: lead + freqs.length * step + tail };
};

D.makeSweep = function (plan, sr) {
  const x = new Float32Array(Math.round(plan.dur * sr)), r = Math.round(0.01 * sr);
  plan.freqs.forEach((f, j) => {
    const s0 = Math.round((plan.lead + j * plan.step) * sr), n = Math.round(plan.step * sr), w = 2 * Math.PI * f / sr;
    for (let i = 0; i < n; i++) {
      let g = 0.98;
      if (i < r) g *= 0.5 - 0.5 * Math.cos(Math.PI * i / r); else if (i > n - r) g *= 0.5 - 0.5 * Math.cos(Math.PI * (n - i) / r);
      x[s0 + i] = g * Math.sin(w * i);
    }
  });
  return x;
};

// x: mic samples aligned so x[0] is when the sweep started playing (Bluetooth delay is found here).
D.analyzeSweep = function (x, sr, plan) {
  const nfft = 4096, hop = Math.round(sr / 100), win = hann(nfft);
  const nfr = Math.max(0, Math.floor((x.length - nfft) / hop) + 1);
  const bins = plan.freqs.map(f => Math.round(f * nfft / sr));
  const P = plan.freqs.map(() => new Float32Array(nfr));
  const re = new Float64Array(nfft), im = new Float64Array(nfft);
  for (let fr = 0; fr < nfr; fr++) {
    const o = fr * hop;
    for (let i = 0; i < nfft; i++) { re[i] = x[o + i] * win[i]; im[i] = 0; }
    D.fft(re, im);
    for (let j = 0; j < bins.length; j++) {
      let p = 0; for (let k = bins[j] - 1; k <= bins[j] + 1; k++) p = Math.max(p, re[k] * re[k] + im[k] * im[k]);
      P[j][fr] = p;
    }
  }
  const tOf = fr => (fr * hop + nfft / 2) / sr;
  const curve = [], lats = [];
  plan.freqs.forEach((f, j) => {
    const p = P[j], q = new Float32Array(nfr);
    for (let i = 0; i < nfr; i++) { let s = 0, c = 0; for (let k = Math.max(0, i - 2); k <= Math.min(nfr - 1, i + 2); k++) { s += p[k]; c++; } q[i] = s / c; }
    const noise = median(q);
    const t0 = plan.lead + j * plan.step, t1 = t0 + plan.step + 0.9;   // allows up to ~0.9 s Bluetooth delay
    let best = 0, bi = -1;
    for (let i = 0; i < nfr; i++) { const t = tOf(i); if (t >= t0 && t <= t1 && q[i] > best) { best = q[i]; bi = i; } }
    const snr = bi < 0 ? 0 : db10(best / Math.max(noise, 1e-30));
    curve.push({ f, snr: +snr.toFixed(2) });
    if (snr > 15) lats.push(tOf(bi) - (t0 + plan.step / 2));
  });
  return { curve, latency: lats.length ? +median(lats).toFixed(3) : null };
};

// Pick up to K tones spaced >= MIN_SPACING from the (lightly smoothed) SNR curve.
D.chooseTones = function (curve, sr) {
  const nyq = (sr || 48000) / 2 - 1000;
  const c = curve.filter(p => p.f < nyq);
  const s = c.map((p, j) => median([c[Math.max(0, j - 1)].snr, p.snr, c[Math.min(c.length - 1, j + 1)].snr]));
  const best = Math.max(...s);
  if (!(best >= 12)) { const t = D.FALLBACK_TONES.filter(f => f < nyq); return { ok: false, best, tones: t, ranked: [8000, 5000, 3500, 6500].filter(f => f < nyq) }; }
  const order = s.map((v, j) => j).sort((a, b) => s[b] - s[a]);
  const pick = (thr, into) => {
    for (const j of order) {
      if (into.length >= D.K || s[j] < thr) continue;
      if (into.every(f => Math.abs(f - c[j].f) >= D.MIN_SPACING)) into.push(c[j].f);
    }
    return into;
  };
  // Prefer tones spread evenly across the good band (frequency diversity beats room-echo dropouts).
  const elig = c.filter((p, j) => s[j] >= Math.max(best - 8, 12)).map(p => p.f).sort((a, b) => a - b);
  let tones = [];
  if (elig.length) {
    const want = Math.min(D.K, 1 + Math.floor((elig[elig.length - 1] - elig[0]) / D.MIN_SPACING));
    for (let i = 0; i < want; i++) {
      const f = elig[Math.round(i * (elig.length - 1) / Math.max(1, want - 1))];
      if (tones.every(g => Math.abs(g - f) >= D.MIN_SPACING)) tones.push(f);
    }
  }
  if (tones.length < D.K) pick(Math.max(best - 8, 12), tones);
  if (tones.length < 2) pick(Math.max(best - 14, 9), tones);
  const sOf = f => { const j = c.findIndex(p => p.f === f); return s[j] + 0.3 * c[j].snr; };   // smoothed SNR, raw breaks ties
  // Played one at a time at full volume: the single strongest pitch first, then the spread set as fallbacks.
  const top = c.map(p => p.f).filter(f => s[c.findIndex(p => p.f === f)] >= best - 8).sort((a, b) => sOf(b) - sOf(a))[0];
  const ranked = [top, ...tones.filter(f => Math.abs(f - top) >= 500).sort((a, b) => sOf(b) - sOf(a))].slice(0, D.K);
  return { ok: true, best: +best.toFixed(1), tones: tones.sort((a, b) => a - b), ranked };
};

// ---------- 2. probe
// One second of the tones summed with Schroeder phases (low crest factor), peak-normalized.
// Tones are whole Hz, so the buffer loops seamlessly.
D.makeMultitone = function (tones, sr) {
  const n = sr, K = tones.length, x = new Float32Array(n);
  tones.forEach((f, k) => {
    const ph = -Math.PI * k * (k - 1) / K, w = 2 * Math.PI * Math.round(f) / sr;
    for (let i = 0; i < n; i++) x[i] += Math.cos(w * i + ph);
  });
  let pk = 0; for (let i = 0; i < n; i++) pk = Math.max(pk, Math.abs(x[i]));
  const g = 0.98 / pk; for (let i = 0; i < n; i++) x[i] *= g;
  return { data: x, toneAmp: g };
};

// ---------- 3. detector
D.carrierPlan = function (tones) {
  const K = tones.length;
  const freqs = [...tones, ...tones.map(f => f - D.REF_OFFSET), ...tones.map(f => f + D.REF_OFFSET)];
  const idx = (a) => Array.from({ length: K }, (_, i) => a + i);
  return { tones: tones.slice(), freqs, groups: { tone: idx(0), lo: idx(K), hi: idx(2 * K) } };
};

class Detector {
  constructor(tones, sr) {
    this.plan = D.carrierPlan(tones);
    this.K = tones.length;
    this.M = this.plan.freqs.length;
    this.T = D.blockSize(sr) / sr;
    this.vs = []; for (let v = -D.V_MAX; v <= D.V_MAX + 1e-9; v += D.V_STEP) this.vs.push(+v.toFixed(3));
    // per carrier, per velocity: the per-block phase step that undoes the Doppler ramp
    this.rot = this.plan.freqs.map(f => this.vs.map(v => { const th = 2 * Math.PI * f * v * this.T / D.C; return [Math.cos(th), Math.sin(th)]; }));
    this.hist = [];
  }
  push(rows) { for (const r of rows) this.hist.push(r); if (this.hist.length > D.SPAN) this.hist.splice(0, this.hist.length - D.SPAN); }
  ready() { return this.hist.length >= D.SPAN; }
  // Mean over sub-blocks of |coherent mean after derotation|² for carrier c, velocity index j.
  pow(c, j) {
    const [cr, ci] = this.rot[c][j], H = this.hist; let tot = 0, nsub = 0;
    for (let s = 0; s + D.SUB <= H.length; s += D.SUB) {
      let pr = 1, pi = 0, re = 0, im = 0;
      for (let n = s; n < s + D.SUB; n++) {
        const zr = H[n][2 * c], zi = H[n][2 * c + 1];
        re += zr * pr - zi * pi; im += zr * pi + zi * pr;
        const npr = pr * cr - pi * ci; pi = pr * ci + pi * cr; pr = npr;
      }
      re /= D.SUB; im /= D.SUB; tot += re * re + im * im; nsub++;
    }
    return tot / nsub;
  }
  group(ids) {
    let best = -1, bj = 0; const all = new Float64Array(this.vs.length);
    for (let j = 0; j < this.vs.length; j++) {
      let s = 0; for (const c of ids) s += this.pow(c, j);
      s /= ids.length; all[j] = s; if (s > best) { best = s; bj = j; }
    }
    return { max: best, j: bj, all };
  }
  metrics() {
    const g = this.plan.groups;
    const T = this.group(g.tone), L = this.group(g.lo), H = this.group(g.hi);
    const noise = (L.max + H.max) / 2;
    // refine velocity with a parabola through the peak
    let v = this.vs[T.j];
    if (T.j > 0 && T.j < this.vs.length - 1) {
      const a = T.all[T.j - 1], b = T.all[T.j], c = T.all[T.j + 1], den = a - 2 * b + c;
      if (den < 0) v += D.V_STEP * Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den));
    }
    if (!(noise > 1e-24) || !(T.max > 0)) return null;               // silent input (mic warming up): no reading
    const toneSnr = g.tone.map(c => +db10(this.pow(c, T.j) / noise).toFixed(2));
    return { snrDb: db10(T.max / noise), levelDb: db10(T.max), noiseDb: db10(noise), v, toneSnr, edge: T.j === 0 || T.j === this.vs.length - 1 };
  }
}
D.Detector = Detector;

// ---------- 4. motion sensors
// Horizontal direction the phone faces, in degrees clockwise, from DeviceOrientation (Z-X'-Y'' Euler).
// Uses the back of the phone when it's held upright and the top edge when it's held flat; the two blend smoothly.
D.headingFromEuler = function (alpha, beta, gamma) {
  if (alpha == null || beta == null || gamma == null) return null;
  const r = Math.PI / 180, cA = Math.cos(alpha * r), sA = Math.sin(alpha * r), cB = Math.cos(beta * r), sB = Math.sin(beta * r), cG = Math.cos(gamma * r), sG = Math.sin(gamma * r);
  const back = [-(cG * sA * sB + cA * sG), -(sA * sG - cA * cG * sB)];  // -Z axis, horizontal part
  const top = [-cB * sA, cA * cB];                                     // +Y axis, horizontal part
  const hx = back[0] + top[0], hy = back[1] + top[1];
  if (Math.hypot(hx, hy) < 1e-3) return null;
  return (Math.atan2(hx, hy) / r + 360) % 360;
};

class StepDetector {
  constructor() { this.lp = 9.81; this.armed = true; this.last = -1e9; this.steps = 0; }
  // a: acceleration including gravity (m/s²), t: seconds. Returns true on a step.
  update(ax, ay, az, t) {
    const m = Math.hypot(ax, ay, az); this.lp += 0.25 * (m - this.lp);
    if (this.lp < 9.5) this.armed = true;
    if (this.armed && this.lp > 10.9 && t - this.last > 0.3) { this.armed = false; this.last = t; this.steps++; return true; }
    return false;
  }
}
D.StepDetector = StepDetector;

// Signal strength vs heading while the user turns in place (the body shades sound from behind).
class ScanPolar {
  constructor(n = 36) { this.n = n; this.sum = new Float64Array(n); this.cnt = new Uint16Array(n); this.turn = 0; this.last = null; }
  bin(h) { return Math.floor((((h % 360) + 360) % 360) / (360 / this.n)) % this.n; }
  add(h, lin) {
    const b = this.bin(h); this.sum[b] += lin; this.cnt[b]++;
    if (this.last != null) { const d = ((h - this.last + 540) % 360) - 180; this.turn += d; }
    this.last = h;
  }
  coverage() { let c = 0; for (const k of this.cnt) if (k) c++; return c / this.n; }
  done() { return Math.abs(this.turn) >= 340 || this.coverage() >= 0.92; }
  result() {
    const n = this.n, mean = Array.from({ length: n }, (_, b) => this.cnt[b] ? this.sum[b] / this.cnt[b] : null);
    const w = [0.4, 0.8, 1, 0.8, 0.4], sm = new Array(n).fill(null);
    for (let b = 0; b < n; b++) {
      if (mean[b] == null) continue;
      let s = 0, ws = 0;
      for (let k = -2; k <= 2; k++) { const v = mean[(b + k + n) % n]; if (v != null) { s += v * w[k + 2]; ws += w[k + 2]; } }
      sm[b] = s / ws;
    }
    const filled = sm.map((v, b) => v == null ? -1 : b).filter(b => b >= 0);
    if (!filled.length) return null;
    let p = filled[0]; for (const b of filled) if (sm[b] > sm[p]) p = b;
    let delta = 0;
    const l = sm[(p - 1 + n) % n], r = sm[(p + 1) % n];
    if (l != null && r != null) { const a = db10(l), b = db10(sm[p]), c = db10(r), den = a - 2 * b + c; if (den < 0) delta = Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den)); }
    const dbs = filled.map(b => db10(sm[b]));
    return {
      bearing: +(((p + 0.5 + delta) * 360 / n) % 360).toFixed(1),
      contrast: +(db10(sm[p]) - median(dbs)).toFixed(2),
      coverage: +this.coverage().toFixed(2),
      turn: +this.turn.toFixed(0),
      binsDb: mean.map(v => v == null ? null : +db10(v).toFixed(2))
    };
  }
}
D.ScanPolar = ScanPolar;

if (typeof module !== 'undefined' && module.exports) module.exports = D;
else root.BudDSP = D;
})(typeof self !== 'undefined' ? self : this);
