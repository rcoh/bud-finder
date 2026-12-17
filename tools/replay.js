#!/usr/bin/env node
/* Replay a Bud Finder trace through the detector.
 *
 *   node tools/replay.js budtrace-....wav [--csv out.csv] [--tones 4000,6000,8000]
 *
 * A trace is a mono 16-bit WAV with an extra 'bfjs' chunk holding {meta, events} JSON.
 * Prints the trace summary (tuning result, notes, scans, found marks), then reruns the
 * worklet + Detector over every multitone segment and compares with what the phone logged live.
 * --tones overrides the tone set (to try alternatives on the same audio).
 */
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');
const D = require(path.join(__dirname, '..', 'dsp.js'));

function readTrace(file) {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  let o = 12, fmt = null, audio = null, json = null;
  while (o + 8 <= b.length) {
    const id = b.toString('ascii', o, o + 4), sz = b.readUInt32LE(o + 4), body = b.subarray(o + 8, o + 8 + sz);
    if (id === 'fmt ') fmt = { ch: body.readUInt16LE(2), sr: body.readUInt32LE(4), bits: body.readUInt16LE(14) };
    else if (id === 'data') audio = body;
    else if (id === 'bfjs') json = JSON.parse(body.toString('utf8'));
    o += 8 + sz + (sz & 1);
  }
  if (!fmt || !audio) throw new Error('missing fmt/data');
  const n = audio.length / 2 / fmt.ch, x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = audio.readInt16LE(i * 2 * fmt.ch) / 32768;
  return { sr: fmt.sr, x, meta: json ? json.meta : null, events: json ? json.events : [] };
}

function makeWorklet(sr) {
  let Proc; const msgs = [];
  const sb = { sampleRate: sr, currentFrame: 0, Math, Float32Array, Float64Array,
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage: m => msgs.push(m), onmessage: null }; } },
    registerProcessor: (n, c) => { Proc = c; } };
  vm.createContext(sb); vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'worklet.js'), 'utf8'), sb);
  return { p: new Proc(), msgs, sb };
}

function runSegment(x, sr, tones, i0, i1) {
  const { p, msgs } = makeWorklet(sr), det = new D.Detector(tones, sr), out = [];
  p.port.onmessage({ data: { type: 'cfg', freqs: det.plan.freqs, N: D.blockSize(sr) } });
  let blocks = 0;
  for (let s = i0; s + 128 <= i1; s += 128) {
    p.process([[x.subarray(s, s + 128)]]);
    while (msgs.length) {
      const m = msgs.shift(); if (m.type !== 'rows') continue;
      det.push(m.rows); blocks += m.rows.length;
      if (det.ready()) { const r = det.metrics(); r.sample = i0 + blocks * D.blockSize(sr); out.push(r); }
    }
  }
  return out;
}

function main() {
  const args = process.argv.slice(2);
  const file = args.find(a => !a.startsWith('--'));
  if (!file) { console.error('usage: node tools/replay.js trace.wav [--csv out.csv] [--tones a,b,c]'); process.exit(1); }
  const opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
  const tr = readTrace(file), { sr, x, meta, events } = tr;
  console.log(`${path.basename(file)}: ${(x.length / sr).toFixed(1)} s @ ${sr} Hz, ${events.length} events, app ${meta?.version}`);
  if (meta?.mic) console.log('mic:', meta.mic.label);
  // audio-sample index <-> trace time, from sync events
  const syncs = events.filter(e => e.type === 'sync');
  const f0 = meta?.firstFrame ?? (syncs[0]?.frame ?? 0);
  const tAtSample = i => { if (!syncs.length) return null; let best = syncs[0]; for (const s of syncs) { if (s.frame - f0 <= i) best = s; else break; } return best.t + (i - (best.frame - f0)) / sr; };
  for (const e of events) {
    if (e.type === 'cal_result') console.log(`[${e.t.toFixed(1)}s] tuned (${e.reason}): ok=${e.ok} best=${e.best} dB tones=${e.tones} BT latency≈${e.latency}s`);
    if (e.type === 'note') console.log(`[${e.t.toFixed(1)}s] NOTE: ${e.text}`);
    if (e.type === 'found') console.log(`[${e.t.toFixed(1)}s] FOUND mark (ema ${e.ema?.toFixed?.(1)} dB, range ${e.range?.toFixed?.(2)} m)`);
    if (e.type === 'scan_end') console.log(`[${e.t.toFixed(1)}s] scan ${e.why}: ${e.res ? `bearing ${e.res.bearing}° contrast ${e.res.contrast} dB coverage ${e.res.coverage}` : 'no result'}`);
    if (e.type === 'gap') console.log(`[${e.t.toFixed(1)}s] audio gap: ${e.missing} samples`);
  }
  const steps = events.filter(e => e.type === 'step').length; if (steps) console.log(`${steps} steps detected`);

  // multitone segments
  const probes = events.filter(e => e.type === 'probe');
  const segs = [];
  probes.forEach((p, k) => {
    if (p.kind !== 'multitone') return;
    const nxt = probes[k + 1], i0 = Math.max(0, p.startFrame - f0), i1 = Math.min(x.length, nxt ? nxt.startFrame - f0 : x.length);
    if (i1 - i0 > sr) segs.push({ tones: p.tones, i0, i1 });
  });
  if (!segs.length && meta?.tones) segs.push({ tones: meta.tones, i0: 0, i1: x.length });
  const override = opt('--tones') ? opt('--tones').split(',').map(Number) : null;
  const rows = [];
  for (const sg of segs) {
    const tones = override || sg.tones;
    const out = runSegment(x, sr, tones, sg.i0, sg.i1);
    const snr = out.map(r => r.snrDb).sort((a, b) => a - b), q = p => snr[Math.min(snr.length - 1, Math.floor(p * snr.length))];
    console.log(`segment ${(sg.i0 / sr).toFixed(1)}–${(sg.i1 / sr).toFixed(1)} s tones ${tones}: replay SNR p10 ${q(.1)?.toFixed(1)} p50 ${q(.5)?.toFixed(1)} p90 ${q(.9)?.toFixed(1)} dB`);
    for (const r of out) rows.push({ t: tAtSample(r.sample), audio_s: r.sample / sr, snr: r.snrDb, v: r.v, lvl: r.levelDb, ts: r.toneSnr.join('|') });
  }
  // compare with live
  const live = events.filter(e => e.type === 'met');
  if (live.length && rows.length && rows[0].t != null) {
    const diffs = [];
    for (const r of rows) { const l = live.find(e => Math.abs(e.t - r.t) < 0.03); if (l) diffs.push(Math.abs(l.snr - r.snr)); }
    diffs.sort((a, b) => a - b);
    if (diffs.length) console.log(`replay vs live SNR: median |diff| ${diffs[diffs.length >> 1].toFixed(2)} dB over ${diffs.length} matched readings`);
  }
  const csv = opt('--csv');
  if (csv) {
    fs.writeFileSync(csv, 't,audio_s,snr_db,v_mps,level_db,tone_snr\n' + rows.map(r => [r.t?.toFixed(3), r.audio_s.toFixed(3), r.snr.toFixed(2), r.v.toFixed(3), r.lvl.toFixed(1), r.ts].join(',')).join('\n'));
    console.log('wrote', csv);
  }
}
if (require.main === module) main();
module.exports = { readTrace, runSegment };
