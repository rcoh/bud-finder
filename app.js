/* Bud Finder app: audio graph, auto-tune, guidance UI, motion sensors, trace recorder. */
'use strict';
const D = window.BudDSP;
const $ = s => document.querySelector(s);
const now = () => performance.now() / 1000;
$('#ver').textContent = D.VERSION + ' · Dec 17';

// Detection thresholds (dB above background), from real recorded noise: smoothed noise peaks ≈ 6 dB.
const TH = { faint: 6, hear: 8, range: 10, drift: 12, veryClose: 34, lost: 5 };

const S = {
  phase: 'idle', chan: 'B', vib: true,
  tones: null, cal: null, lastCal: -1e9, calRun: null, calProgress: 0,
  ema: null, met: null, hist: [], lowSince: null, highSince: null,
  range: 0, rangeRef: 0, drift: 0, vEma: 0, lastRangeT: -1e9,
  scan: null, scanT0: 0, scanRes: null, scanEma: null, stepsAtScan: 0, rescanBuzzed: false,
  lastBuzz: 0,
};
let ctx, wnode, sink, src, am, merger, master, micStream, micSrc, detector, wakeLock;
const SENS = { heading: null, hasOri: false, hasMot: false, rot: 0, accDev: 0, lastStep: -1e9, oriLogT: 0, stepper: new D.StepDetector() };

// ================= UI wiring
function seg(id, cb) {
  const el = $(id);
  el.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    el.querySelectorAll('button').forEach(x => x.classList.toggle('sel', x === b));
    cb(b.dataset.v);
  });
}
seg('#chanSeg', v => { S.chan = v; routeOutput(); tlog('ui', { chan: v }); });
seg('#vibSeg', v => { S.vib = v === '1'; });
seg('#recSeg', v => { v === '1' ? traceStart() : traceStop(); });
$('#mic').addEventListener('change', () => { if (S.phase !== 'idle') openMic($('#mic').value).catch(showErr); });
$('#go').addEventListener('click', () => { S.phase === 'idle' ? start().catch(e => { showErr(e); stop(); }) : stop(); });
$('#scanBtn').addEventListener('click', () => S.scan ? finishScan('manual') : startScan());
$('#tuneBtn').addEventListener('click', () => calibrate('manual'));
$('#noteBtn').addEventListener('click', addNote);
$('#noteIn').addEventListener('keydown', e => { if (e.key === 'Enter') addNote(); });
$('#foundBtn').addEventListener('click', () => {
  tlog('found', { ema: S.ema, range: S.range, heading: SENS.heading });
  toast(TR.on ? 'Marked “found it here”. Add a note about where it was, then Save trace.' : 'Marked. Turn on Record to keep traces.');
});
$('#saveBtn').addEventListener('click', saveTrace);

function warn(msg) { const w = $('#warn'); w.innerHTML = msg || ''; w.classList.toggle('show', !!msg); }
function showErr(e) { console.error(e); warn('⚠️ ' + (e && e.message ? e.message : e)); }
let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(toastT); toastT = setTimeout(() => t.style.display = 'none', 3500); }
function buzz(p) { if (S.vib && navigator.vibrate) try { navigator.vibrate(p); } catch (_) {} }

// ================= start / stop
async function start() {
  if (!window.isSecureContext) throw new Error('The microphone needs a secure page (https://).');
  if (!navigator.mediaDevices?.getUserMedia) { showMicHelp('unsupported'); throw new Error('This browser can\'t use the microphone here.'); }
  warn(''); showMicHelp(null);
  // iOS needs motion permission from the tap; Android just works.
  for (const E of [window.DeviceOrientationEvent, window.DeviceMotionEvent]) {
    if (E && typeof E.requestPermission === 'function') { try { await E.requestPermission(); } catch (_) {} }
  }
  let stream;
  try { stream = await getMic($('#mic').value); }
  catch (e) { await explainMicError(e); throw new Error(micErrText(e)); }

  ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
  await ctx.resume();
  await ctx.audioWorklet.addModule('worklet.js?v=6');
  am = ctx.createGain();
  merger = ctx.createChannelMerger(2);
  master = ctx.createGain(); master.gain.value = 1;
  merger.connect(master); master.connect(ctx.destination);
  wnode = new AudioWorkletNode(ctx, 'bud-worklet', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
  sink = ctx.createGain(); sink.gain.value = 0;
  wnode.connect(sink); sink.connect(ctx.destination);
  wnode.port.onmessage = onWorklet;
  routeOutput();
  await openMic($('#mic').value, stream);

  S.phase = 'starting';
  $('#go').textContent = 'Stop'; $('#go').classList.add('on');
  $('#tuneBtn').disabled = false;
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch (_) {}
  if (TR.wanted) traceStart();
  tlog('start', { sampleRate: ctx.sampleRate, baseLatency: ctx.baseLatency, outputLatency: ctx.outputLatency });
  requestAnimationFrame(draw);
  calibrate('start');
}

function stop() {
  tlog('stop', {});
  S.phase = 'idle'; S.calRun = null; S.scan = null;
  $('#go').textContent = 'Start'; $('#go').classList.remove('on');
  $('#scanBtn').disabled = true; $('#tuneBtn').disabled = true; $('#scanBtn').classList.remove('active');
  try { micStream?.getTracks().forEach(t => t.stop()); } catch (_) {}
  try { ctx?.close(); } catch (_) {}
  try { wakeLock?.release(); } catch (_) {}
  ctx = null; detector = null; src = null;
  if (TR.on) traceStop();
  $('#pct').textContent = '–'; $('#status').textContent = 'Stopped'; $('#guide').textContent = 'Tap Start to search again.';
  ['#trend', '#dist', '#since'].forEach(s => $(s).textContent = '');
  $('#ring').style.setProperty('--p', 0); $('#ringInner').classList.remove('dir');
}

function routeOutput() {
  if (!ctx) return;
  try { am.disconnect(); } catch (_) {}
  if (S.chan !== 'R') am.connect(merger, 0, 0);
  if (S.chan !== 'L') am.connect(merger, 0, 1);
}

// Play a mono buffer (looped or once) starting at `when`, replacing whatever was playing.
function play(data, loop, when) {
  const b = ctx.createBuffer(1, data.length, ctx.sampleRate); b.copyToChannel(data, 0);
  const s = ctx.createBufferSource(); s.buffer = b; s.loop = loop; s.connect(am);
  const old = src; src = s;
  master.gain.cancelScheduledValues(ctx.currentTime);
  master.gain.setValueAtTime(master.gain.value, ctx.currentTime);
  master.gain.linearRampToValueAtTime(0, when - 0.005);
  if (old) try { old.stop(when); } catch (_) {}
  s.start(when);
  master.gain.setValueAtTime(0, when); master.gain.linearRampToValueAtTime(1, when + 0.03);
}

function updateCapture() { wnode?.port.postMessage({ type: 'capture', on: !!(TR.on || S.calRun) }); }

// ================= auto-tune
async function calibrate(reason) {
  if (!ctx || S.calRun) return;
  S.phase = 'calibrating'; S.lastCal = now(); S.calProgress = 0;
  if (S.scan) finishScan('interrupted');
  $('#scanBtn').disabled = true; $('#tuneBtn').disabled = true;
  wnode.port.postMessage({ type: 'nocfg' });
  const sr = ctx.sampleRate, plan = D.sweepPlan(sr), sweep = D.makeSweep(plan, sr);
  const when = ctx.currentTime + 0.15, startFrame = Math.round(when * sr), need = sweep.length;
  const buf = new Float32Array(need); let got = 0;
  const run = S.calRun = { plan, when, add(frame, data) { for (let i = 0; i < data.length; i++) { const k = frame + i - startFrame; if (k >= 0 && k < need) { buf[k] = data[i]; if (k + 1 > got) got = k + 1; } } } };
  updateCapture();
  play(sweep, false, when);
  tlog('probe', { kind: 'sweep', reason, ctxStart: when, startFrame, plan });
  const t0 = now();
  while (S.calRun === run && got < need && now() - t0 < plan.dur + 4) { S.calProgress = Math.min(1, (ctx.currentTime - when) / plan.dur); await new Promise(r => setTimeout(r, 100)); }
  if (S.calRun !== run || !ctx) return;
  const res = D.analyzeSweep(buf, sr, plan);
  const pick = D.chooseTones(res.curve, sr);
  S.cal = { reason, curve: res.curve, latency: res.latency, ok: pick.ok, best: pick.best, tones: pick.tones, ranked: pick.ranked, captured: got };
  tlog('cal_result', S.cal);
  S.calRun = null; updateCapture();
  S.ranked = pick.ranked; S.toneIdx = 0;
  setTones([S.ranked[0]]);
  if (!pick.ok) $('#toneInfo').textContent = 'couldn’t hear the bud yet: using defaults';
  if (!pick.ok) toast('Couldn’t hear the earbud while tuning. Using default tones; it re-tunes once it hears it.');
  S.phase = 'searching';
  $('#scanBtn').disabled = false; $('#tuneBtn').disabled = false;
}

function setTones(tones) {
  S.tones = tones;
  detector = new D.Detector(tones, ctx.sampleRate);
  wnode.port.postMessage({ type: 'cfg', freqs: detector.plan.freqs, N: D.blockSize(ctx.sampleRate) });
  const mt = D.makeMultitone(tones, ctx.sampleRate), when = ctx.currentTime + 0.05;
  play(mt.data, true, when);
  tlog('probe', { kind: 'multitone', tones, ctxStart: when, startFrame: Math.round(when * ctx.sampleRate), toneAmp: mt.toneAmp, carriers: detector.plan.freqs });
  S.ema = null; S.lowSince = null; S.highSince = null; S.toneSince = now();
  if (S.ranked) $('#toneInfo').textContent = S.ranked.map((f, i) => (i === S.toneIdx ? '▶ ' : '') + (f / 1000) + 'k').join(' · ');
  renderBars();
}

// ================= worklet messages
function onWorklet(e) {
  const d = e.data;
  if (d.type === 'raw') onRaw(d.frame, d.data);
  else if (d.type === 'rows') onRows(d.rows);
}

function onRows(rows) {
  if (S.phase !== 'searching' || !detector || rows[0].length !== 2 * detector.M + 1) return;
  detector.push(rows);
  if (!detector.ready()) return;
  const m = detector.metrics(), t = now(), dt = rows.length / D.BLOCK_RATE;
  if (!m || !Number.isFinite(m.snrDb)) return;                     // e.g. silent input while the mic warms up
  if (!Number.isFinite(S.ema)) S.ema = null;
  const peak = Math.max(...rows.map(r => r[r.length - 1]));
  S.ema = S.ema == null ? m.snrDb : S.ema + (S.scan ? 0.5 : 0.2) * (m.snrDb - S.ema);
  const still = isStill(t);
  // Doppler speed → range. While the phone is still, any measured speed is clock drift between earbud and phone.
  if (m.snrDb >= TH.drift && still && !m.edge) S.drift += 0.05 * (m.v - S.drift);
  const vc = m.v - S.drift;
  if (m.snrDb >= TH.range && !m.edge) { S.range += vc * dt; S.lastRangeT = t; S.vEma += 0.3 * (vc - S.vEma); }
  else S.vEma *= 0.9;
  // scan
  if (S.scan && SENS.heading != null) {
    S.scan.add(SENS.heading, Math.pow(10, m.snrDb / 10));
    if (S.scan.done() || t - S.scanT0 > 45) finishScan('complete');
  }
  // nothing heard: step to the next-best tone after 8 s (echo dead spot?), full re-tune after 40 s
  if (S.ema < TH.lost) {
    S.lowSince ??= t;
    if (t - S.lowSince > 40 && t - S.lastCal > 60) { calibrate('lost'); return; }
    if (S.ranked && S.ranked.length > 1 && t - S.toneSince > 8 && !S.scan) { S.toneIdx = (S.toneIdx + 1) % S.ranked.length; tlog('rotate', { tone: S.ranked[S.toneIdx] }); setTones([S.ranked[S.toneIdx]]); return; }
  } else S.lowSince = null;
  if (S.cal && !S.cal.ok && S.ema > 15) { S.highSince ??= t; if (t - S.highSince > 2 && t - S.lastCal > 20) { calibrate('found'); return; } } else S.highSince = null;
  S.met = m;
  S.hist.push(S.ema); if (S.hist.length > 600) S.hist.shift();
  tlog('met', { snr: +m.snrDb.toFixed(2), ema: +S.ema.toFixed(2), lvl: +m.levelDb.toFixed(1), nz: +m.noiseDb.toFixed(1), v: +m.v.toFixed(3), drift: +S.drift.toFixed(3),
    range: +S.range.toFixed(3), ts: m.toneSnr, still, h: SENS.heading == null ? null : +SENS.heading.toFixed(1), pk: +peak.toFixed(3), scan: !!S.scan });
}

// ================= motion sensors
window.addEventListener('deviceorientation', e => {
  if (e.alpha == null) return;
  const h = D.headingFromEuler(e.alpha, e.beta, e.gamma);
  if (h == null) return;
  if (SENS.heading == null) SENS.heading = h;
  else { const d = ((h - SENS.heading + 540) % 360) - 180; SENS.heading = (SENS.heading + 0.5 * d + 360) % 360; }
  SENS.hasOri = true;
  const t = now();
  if (TR.on && t - SENS.oriLogT >= 0.033) { SENS.oriLogT = t; tlog('ori', { a: +e.alpha.toFixed(1), b: +e.beta.toFixed(1), g: +e.gamma.toFixed(1), h: +SENS.heading.toFixed(1), abs: !!e.absolute }); }
});
window.addEventListener('devicemotion', e => {
  const a = e.accelerationIncludingGravity, r = e.rotationRate; if (!a || a.x == null) return;
  SENS.hasMot = true;
  const t = now();
  const rot = r && r.alpha != null ? Math.hypot(r.alpha, r.beta, r.gamma) : 0;
  SENS.rot += 0.2 * (rot - SENS.rot);
  SENS.accDev += 0.2 * (Math.abs(Math.hypot(a.x, a.y, a.z) - 9.81) - SENS.accDev);
  if (SENS.stepper.update(a.x, a.y, a.z, t)) { SENS.lastStep = t; tlog('step', { n: SENS.stepper.steps }); }
  if (TR.on) tlog('mot', { a: [+a.x.toFixed(2), +a.y.toFixed(2), +a.z.toFixed(2)], r: r && r.alpha != null ? [+r.alpha.toFixed(1), +r.beta.toFixed(1), +r.gamma.toFixed(1)] : null, i: e.interval });
});
function isStill(t) { return SENS.hasMot ? (SENS.rot < 15 && SENS.accDev < 0.6 && t - SENS.lastStep > 1.5) : true; }

// ================= direction scan
function startScan() {
  if (!SENS.hasOri) { toast('This browser isn’t sharing the phone’s motion sensors, so direction scans can’t work here.'); return; }
  S.scan = new D.ScanPolar(); S.scanT0 = now();
  $('#scanBtn').classList.add('active'); $('#scanBtn').textContent = '✋ Stop scan';
  tlog('scan_start', { heading: SENS.heading });
  buzz(40);
}
function finishScan(why) {
  const sc = S.scan; S.scan = null;
  $('#scanBtn').classList.remove('active'); $('#scanBtn').textContent = '🧭 Scan around';
  if (!sc) return;
  const res = sc.result();
  tlog('scan_end', { why, res });
  if (!res || res.coverage < 0.5) { toast('Scan too short: turn a full circle, slowly.'); return; }
  S.scanRes = res; S.scanEma = S.ema; S.stepsAtScan = SENS.stepper.steps; S.rangeRef = S.range; S.rescanBuzzed = false;
  buzz([60, 60, 60]);
}

// ================= mic + permissions (unchanged behaviour from v4)
const BT_RX = /bluetooth|headset|hands.?free|\bbt\b|sco|buds|airpods|wireless|earbud/i;
function getMic(deviceId) {
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 };
  if (deviceId) audio.deviceId = { exact: deviceId };
  return navigator.mediaDevices.getUserMedia({ audio });
}
async function openMic(deviceId, stream) {
  try { micStream?.getTracks().forEach(t => t.stop()); } catch (_) {}
  try { micSrc?.disconnect(); } catch (_) {}
  micStream = stream || await getMic(deviceId);
  await fillMics();
  const tr = micStream.getAudioTracks()[0];
  if (!deviceId && BT_RX.test(tr.label)) {
    const alt = [...$('#mic').options].find(o => o.value && !BT_RX.test(o.textContent));
    if (alt) { $('#mic').value = alt.value; return openMic(alt.value); }
  }
  const st = tr.getSettings ? tr.getSettings() : {};
  if (st.deviceId) $('#mic').value = st.deviceId;
  micSrc = ctx.createMediaStreamSource(micStream);
  micSrc.connect(wnode);
  TR.mic = { label: tr.label, settings: st };
  tlog('mic', TR.mic);
  if (BT_RX.test(tr.label)) warn('⚠️ Listening through a <b>Bluetooth/headset mic</b>. Pick the phone’s own mic in the Microphone list.');
  else if (st.sampleRate && st.sampleRate < 32000) warn(`⚠️ The mic is running at only ${st.sampleRate} Hz. Pick the phone’s own mic.`);
}
async function fillMics() {
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
  const sel = $('#mic'), keep = sel.value;
  sel.innerHTML = '<option value="">Default</option>' + devs.map((d, i) => `<option value="${d.deviceId}">${(d.label || ('Mic ' + (i + 1))).replace(/</g, '&lt;')}</option>`).join('');
  if ([...sel.options].some(o => o.value === keep)) sel.value = keep;
}
const UA = navigator.userAgent;
const IN_APP = /; wv\)|FBAN|FBAV|Instagram|Line\/|GSA\/|Snapchat|Twitter|LinkedInApp|Claude/i.test(UA);
const IS_ANDROID = /Android/i.test(UA);
const chromeIntentUrl = () => 'intent://' + location.host + location.pathname + location.search + '#Intent;scheme=https;package=com.android.chrome;end';
function micErrText(e) {
  const n = e && e.name;
  if (n === 'NotAllowedError' || n === 'SecurityError') return 'Microphone permission was denied. See the steps below to allow it.';
  if (n === 'NotFoundError') return 'No microphone was found.';
  if (n === 'NotReadableError') return 'The microphone is busy. Close any app that is recording and try again.';
  if (n === 'OverconstrainedError') return 'That microphone isn’t available. Choose "Default" in the Microphone list.';
  return (e && e.message) || String(e);
}
async function micPermState() { try { return (await navigator.permissions.query({ name: 'microphone' })).state; } catch (_) { return 'unknown'; } }
async function explainMicError(e) {
  const n = e && e.name;
  if (n === 'NotAllowedError' || n === 'SecurityError') showMicHelp(IN_APP ? 'inapp' : (await micPermState()) === 'denied' ? 'site' : 'os');
}
function showMicHelp(kind) {
  const el = $('#micHelp');
  if (!kind) { el.style.display = 'none'; el.innerHTML = ''; return; }
  const openChrome = IS_ANDROID ? `<a class="btn" href="${chromeIntentUrl()}">Open in Chrome</a>` : '';
  el.innerHTML = {
    inapp: `<b>🎤 This looks like an in-app browser</b>, which usually blocks the microphone without asking. Open this page in Chrome instead.<br>${openChrome}<div class="note">Or use the ⋮ menu here → “Open in Chrome” / “Open in browser”.</div>`,
    site: `<b>🎤 Chrome has the microphone blocked for this site.</b><ol><li>Tap the <b>tune / lock icon</b> left of the address bar.</li><li><b>Permissions</b> (or <b>Site settings</b>) → <b>Microphone</b> → <b>Allow</b>.</li><li>Reload and tap Start.</li></ol>`,
    os: `<b>🎤 The microphone was refused before Chrome could ask.</b> Usually Android hasn’t given Chrome the mic:<ol><li><b>Settings → Apps → Chrome → Permissions → Microphone</b> → <b>Allow only while using the app</b>.</li><li>Check <b>Settings → Security &amp; privacy → Privacy → Microphone access</b> is on.</li><li>Come back, reload, tap Start.</li></ol>${openChrome}`,
    unsupported: `<b>🎤 This browser can’t use the microphone here.</b> Open the page in Chrome.<br>${openChrome}`
  }[kind];
  el.style.display = 'block';
}
(async () => {
  if (IN_APP) showMicHelp('inapp');
  try {
    const st = await navigator.permissions.query({ name: 'microphone' });
    if (st.state === 'denied' && !IN_APP) showMicHelp('site');
    st.onchange = () => { if (st.state !== 'denied') { showMicHelp(null); warn(''); } };
  } catch (_) {}
})();

// ================= trace recorder
// One .wav: mono 16-bit mic audio + a 'bfjs' RIFF chunk holding {meta, events} as JSON.
const TR = { wanted: false, on: false, t0: 0, events: [], chunks: [], samples: 0, firstFrame: null, nextFrame: null, mic: null, startISO: null, timer: null };
function tlog(type, o) { if (!TR.on) return; const e = Object.assign({ t: +(now() - TR.t0).toFixed(3), type }, o); TR.events.push(e); }
function traceStart() {
  TR.wanted = true;
  $('#saveOut').innerHTML = '';
  if (!ctx) { $('#traceInfo').textContent = 'Recording will start when you tap Start (so it includes tuning).'; return; }
  if (TR.on) return;
  Object.assign(TR, { on: true, t0: now(), events: [], chunks: [], samples: 0, firstFrame: null, nextFrame: null, startISO: new Date().toISOString() });
  tlog('trace_start', { ctxTime: ctx.currentTime, perf: performance.now(), sampleRate: ctx.sampleRate, tones: S.tones, cal: S.cal, mic: TR.mic });
  updateCapture();
  $('#saveBtn').disabled = false;
  clearInterval(TR.timer); TR.timer = setInterval(updTraceInfo, 500); updTraceInfo();
}
function traceStop() {
  TR.wanted = false;
  if (!TR.on) { $('#traceInfo').textContent = 'Off.'; return; }
  tlog('trace_stop', {});
  TR.on = false; updateCapture(); clearInterval(TR.timer); updTraceInfo();
  const r = $('#recSeg'); r.querySelectorAll('button').forEach(b => b.classList.toggle('sel', b.dataset.v === '0'));
}
function updTraceInfo() {
  const sr = ctx?.sampleRate || 48000, sec = TR.samples / sr, mb = (TR.samples * 2 + 200 * TR.events.length) / 1e6;
  const el = $('#traceInfo');
  el.classList.toggle('rec', TR.on);
  el.textContent = (TR.on ? '● Recording ' : 'Stopped · ') + `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')} · ~${mb.toFixed(1)} MB` + (mb > 25 ? ' · getting large: save soon' : '');
  if (TR.on && sec > 900) { traceStop(); toast('Trace stopped at 15 minutes. Save it now.'); }
}
function onRaw(frame, data) {
  if (S.calRun) S.calRun.add(frame, data);
  if (!TR.on) return;
  if (TR.firstFrame == null) { TR.firstFrame = frame; TR.nextFrame = frame; }
  if (frame > TR.nextFrame) { // fill dropped audio with silence so timing stays aligned
    const gap = Math.min(frame - TR.nextFrame, 48000 * 5); TR.chunks.push(new Int16Array(gap)); TR.samples += gap; tlog('gap', { frame, missing: frame - TR.nextFrame });
  }
  const a = new Int16Array(data.length);
  for (let i = 0; i < data.length; i++) { const v = Math.max(-1, Math.min(1, data[i])); a[i] = v < 0 ? v * 32768 : v * 32767; }
  TR.chunks.push(a); TR.samples += a.length; TR.nextFrame = frame + data.length;
  tlog('sync', { frame, ctxTime: +ctx.currentTime.toFixed(4) });
}
function addNote() {
  const v = $('#noteIn').value.trim(); if (!v) return;
  tlog('note', { text: v }); $('#noteIn').value = '';
  toast(TR.on ? 'Note added to the trace.' : 'Turn on Record first so notes are kept.');
}
function buildTraceWav() {
  const sr = ctx?.sampleRate || TR.sampleRate || 48000;
  const meta = { app: 'bud-finder', version: D.VERSION, started: TR.startISO, sampleRate: sr, firstFrame: TR.firstFrame, samples: TR.samples,
    userAgent: navigator.userAgent, mic: TR.mic, tones: S.tones, cal: S.cal, chan: S.chan, thresholds: TH,
    dsp: { BLOCK_RATE: D.BLOCK_RATE, REF_OFFSET: D.REF_OFFSET, SPAN: D.SPAN, SUB: D.SUB, V_MAX: D.V_MAX, V_STEP: D.V_STEP },
    timeBase: 'events.t = seconds since trace start (performance clock); sync events map audio frames to it; audio sample i is frame firstFrame+i' };
  const json = new TextEncoder().encode(JSON.stringify({ meta, events: TR.events }));
  const dataBytes = TR.samples * 2, jsonPad = json.length + (json.length & 1);
  const head = new ArrayBuffer(44), v = new DataView(head);
  const w4 = (o, s) => { for (let i = 0; i < 4; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w4(0, 'RIFF'); v.setUint32(4, 36 + dataBytes + 8 + jsonPad, true); w4(8, 'WAVE');
  w4(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true);
  v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w4(36, 'data'); v.setUint32(40, dataBytes, true);
  const jh = new ArrayBuffer(8), jv = new DataView(jh);
  ['b', 'f', 'j', 's'].forEach((c, i) => jv.setUint8(i, c.charCodeAt(0))); jv.setUint32(4, json.length, true);
  const parts = [head, ...TR.chunks, jh, json]; if (json.length & 1) parts.push(new Uint8Array(1));
  return new Blob(parts, { type: 'audio/wav' });
}
async function saveTrace() {
  if (TR.on) traceStop();
  if (!TR.samples) { toast('Nothing recorded yet.'); return; }
  const blob = buildTraceWav();
  const name = `budtrace-${(TR.startISO || new Date().toISOString()).replace(/[:.]/g, '-').slice(0, 19)}.wav`;
  const file = new File([blob], name, { type: 'audio/wav' });
  const url = URL.createObjectURL(blob);
  $('#saveOut').innerHTML = `Saved <b>${name}</b> (${(blob.size / 1e6).toFixed(1)} MB). <a href="${url}" download="${name}">Download again</a>`;
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: 'Bud Finder trace' }); return; }
  } catch (e) { if (e && e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
}

// ================= drawing
function colorFor(p) {
  const lerp = (a, b, t) => Math.round(a + (b - a) * t), c1 = [59, 130, 246], c2 = [245, 158, 11], c3 = [239, 68, 68];
  const [a, b, t] = p < 0.5 ? [c1, c2, p * 2] : [c2, c3, (p - 0.5) * 2];
  return `rgb(${lerp(a[0], b[0], t)},${lerp(a[1], b[1], t)},${lerp(a[2], b[2], t)})`;
}
function guideText(t) {
  if (S.phase === 'calibrating') return `Tuning to your earbud… ${Math.round(S.calProgress * 100)}%`;
  if (S.phase !== 'searching') return '';
  const e = S.ema ?? -99;
  if (e >= TH.veryClose) return 'Very close! Lower the phone and sweep it slowly over nearby surfaces. Follow the meter.';
  if (S.scan) return `Keep turning slowly… ${Math.round(S.scan.coverage() * 100)}% of the circle (phone upright against your chest).`;
  if (!SENS.hasOri) return e >= TH.hear ? 'Walk slowly and watch “closer / farther”.' : 'Walk around slowly; the meter rises when the phone hears the bud.';
  if (!S.scanRes) return 'Hold the phone upright against your chest, tap Scan around, and turn a slow full circle.';
  if (S.scanRes.contrast < 3) return 'No clear direction from here. Walk a few steps (try another room) and scan again.';
  const steps = SENS.stepper.steps - S.stepsAtScan;
  if (steps >= 6) { if (!S.rescanBuzzed) { S.rescanBuzzed = true; buzz([100, 80, 100]); } return 'Stop and scan again here to update the direction.'; }
  return 'Walk the way the arrow points (about 6 steps), then scan again.';
}
function draw() {
  if (S.phase === 'idle') return;
  requestAnimationFrame(draw);
  const t = now(), ring = $('#ring'), inner = $('#ringInner');
  $('#guide').textContent = guideText(t);
  if (S.phase === 'calibrating' || S.ema == null) {
    ring.style.setProperty('--p', (S.calProgress * 100).toFixed(1)); ring.style.setProperty('--c', '#475569');
    $('#pct').textContent = S.phase === 'calibrating' ? '🎚' : '…'; $('#status').textContent = S.phase === 'calibrating' ? 'Tuning' : 'Listening';
    inner.classList.remove('dir');
  } else {
    const e = S.ema, p = Math.max(0, Math.min(1, (e - TH.faint) / 34));
    ring.style.setProperty('--p', (p * 100).toFixed(1)); ring.style.setProperty('--c', colorFor(p));
    $('#pct').textContent = Math.round(p * 100);
    $('#status').textContent = e < TH.faint ? 'Not hearing it' : e < TH.hear ? 'Faint…' : e < 20 ? 'Hearing it' : e < TH.veryClose ? 'Getting close' : 'Very close';
    const showDir = S.scanRes && S.scanRes.contrast >= 3 && SENS.heading != null && !S.scan && e < TH.veryClose;
    inner.classList.toggle('dir', !!showDir);
    if (showDir) {
      const rel = S.scanRes.bearing - SENS.heading;
      $('#arrow').style.transform = `rotate(${rel}deg)`;
      $('#arrow').style.color = S.scanRes.contrast >= 6 ? 'var(--ok)' : 'var(--warm)';
    }
    // chips
    const fresh = t - S.lastRangeT < 1.2;
    $('#trend').innerHTML = !fresh ? '' : S.vEma < -0.12 ? '<span style="color:var(--hot)">▲ closer</span>' : S.vEma > 0.12 ? '<span style="color:var(--cold)">▼ farther</span>' : '● steady';
    const dr = S.range - S.rangeRef;
    $('#dist').textContent = fresh && Math.abs(dr) >= 0.1 ? `${dr < 0 ? '−' : '+'}${Math.abs(dr).toFixed(1)} m ${dr < 0 ? 'closer' : 'farther'}${S.scanRes ? ' since scan' : ''}` : '';
    $('#since').textContent = S.scanRes && S.scanEma != null ? `${e - S.scanEma >= 0 ? '+' : ''}${(e - S.scanEma).toFixed(0)} dB since scan` : '';
    if (e >= TH.hear && !S.scan && (t - S.lastBuzz) * 1000 > 900 - 780 * p) { buzz(p > 0.8 ? 45 : 25); S.lastBuzz = t; }
  }
  drawPolar(); drawHistory(); drawResp(); updBars();
}

function fit(c) {
  // CSS height comes from the original height attribute (remembered, since resizing the bitmap rewrites it)
  if (!c.dataset.h) { c.dataset.h = c.getAttribute('height'); c.style.height = c.dataset.h + 'px'; }
  const dpr = window.devicePixelRatio || 1, w = c.clientWidth, h = +c.dataset.h;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h); return [g, w, h];
}
function drawPolar() {
  const [g, w, h] = fit($('#polar')), cx = w / 2, cy = h / 2, R = Math.min(w, h) / 2 - 14;
  const head = SENS.heading ?? 0;
  g.strokeStyle = '#223040'; g.lineWidth = 1;
  for (const f of [0.33, 0.66, 1]) { g.beginPath(); g.arc(cx, cy, R * f, 0, 2 * Math.PI); g.stroke(); }
  const src = S.scan ? S.scan.result() : S.scanRes;
  if (src && src.binsDb) {
    const vals = src.binsDb.filter(v => v != null), lo = Math.min(...vals), hi = Math.max(...vals, lo + 6);
    const n = src.binsDb.length;
    src.binsDb.forEach((v, b) => {
      if (v == null) return;
      const a0 = ((b * 360 / n) - head - 90) * Math.PI / 180, a1 = (((b + 1) * 360 / n) - head - 90) * Math.PI / 180;
      const r = R * (0.15 + 0.85 * (v - lo) / (hi - lo));
      g.beginPath(); g.moveTo(cx, cy); g.arc(cx, cy, r, a0, a1); g.closePath();
      g.fillStyle = colorFor((v - lo) / (hi - lo)); g.globalAlpha = 0.75; g.fill(); g.globalAlpha = 1;
    });
    if (!S.scan && src.bearing != null) {
      const a = (src.bearing - head - 90) * Math.PI / 180;
      const clear = src.contrast >= 3;
      g.strokeStyle = src.contrast >= 6 ? '#22c55e' : clear ? '#f59e0b' : '#64748b'; g.lineWidth = clear ? 3 : 2; g.setLineDash(clear ? [] : [5, 5]);
      g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R); g.stroke(); g.setLineDash([]);
      $('#dirInfo').textContent = `contrast ${src.contrast.toFixed(1)} dB · ${src.contrast >= 6 ? 'clear' : src.contrast >= 3 ? 'weak' : 'unclear'}`;
    }
  }
  // "you face this way" marker
  g.fillStyle = '#e8eef5'; g.beginPath(); g.moveTo(cx, cy - R - 10); g.lineTo(cx - 7, cy - R + 2); g.lineTo(cx + 7, cy - R + 2); g.fill();
  if (!SENS.hasOri) { g.fillStyle = '#8a9bb0'; g.font = '13px system-ui'; g.textAlign = 'center'; g.fillText('Motion sensors not available', cx, cy); }
}
function drawHistory() {
  const [g, w, h] = fit($('#hist')), y = v => h - Math.max(0, Math.min(50, v)) / 50 * h;
  g.strokeStyle = 'rgba(138,155,176,.3)'; g.setLineDash([4, 4]); g.beginPath(); g.moveTo(0, y(TH.hear)); g.lineTo(w, y(TH.hear)); g.stroke(); g.setLineDash([]);
  const H = S.hist; if (H.length < 2) return;
  g.beginPath(); H.forEach((v, i) => { const x = w - (H.length - 1 - i) / 599 * w; i ? g.lineTo(x, y(v)) : g.moveTo(x, y(v)); });
  const gr = g.createLinearGradient(0, h, 0, 0); gr.addColorStop(0, '#3b82f6'); gr.addColorStop(.5, '#f59e0b'); gr.addColorStop(1, '#ef4444');
  g.strokeStyle = gr; g.lineWidth = 2; g.stroke();
}
function drawResp() {
  const [g, w, h] = fit($('#resp'));
  const c = S.cal?.curve; if (!c) { g.fillStyle = '#8a9bb0'; g.font = '13px system-ui'; g.textAlign = 'center'; g.fillText(S.phase === 'calibrating' ? 'Tuning…' : 'Appears after tuning', w / 2, h / 2); return; }
  const fx = f => 8 + (f - 1000) / 19000 * (w - 16), sy = v => h - 14 - Math.max(0, Math.min(60, v)) / 60 * (h - 24);
  g.fillStyle = '#8a9bb0'; g.font = '10px system-ui'; g.textAlign = 'center';
  for (const f of [2000, 5000, 10000, 15000, 20000]) g.fillText((f / 1000) + 'k', fx(f), h - 2);
  (S.tones || []).forEach(f => { g.fillStyle = 'rgba(34,197,94,.25)'; g.fillRect(fx(f) - 3, 0, 6, h - 14); });
  g.beginPath(); c.forEach((p, i) => i ? g.lineTo(fx(p.f), sy(p.snr)) : g.moveTo(fx(p.f), sy(p.snr)));
  g.strokeStyle = '#7dd3fc'; g.lineWidth = 2; g.stroke();
}
function renderBars() { $('#bars').innerHTML = (S.tones || []).map(f => `<div><span>${(f / 1000)}k now</span></div>`).join(''); }
function updBars() {
  const ts = S.met?.toneSnr; if (!ts) return;
  [...$('#bars').children].forEach((el, i) => { const v = ts[i] ?? 0, p = Math.max(0, Math.min(1, v / 40)); el.style.height = (3 + p * 51) + 'px'; el.style.background = colorFor(p); });
}
document.addEventListener('visibilitychange', async () => {
  if (S.phase !== 'idle' && document.visibilityState === 'visible') { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch (_) {} }
});
