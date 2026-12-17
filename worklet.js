/* Bud Finder audio worklet.
 * - 'cfg' {freqs, N}: mix the mic down at each carrier frequency; post one complex value per carrier
 *   every N samples (10 ms), batched 5 at a time as {type:'rows', rows:[Float32Array(2*M+1)]}
 *   (last element = input peak in that block).
 * - 'capture' {on}: also post raw mic audio as {type:'raw', frame, data:Float32Array(2048)},
 *   where frame is the audio-clock sample index of data[0] (same clock as AudioContext.currentTime).
 */
class BudWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false; this.capture = false;
    this.raw = new Float32Array(2048); this.rawN = 0; this.rawFrame = 0;
    this.port.onmessage = e => {
      const d = e.data;
      if (d.type === 'cfg') this.setup(d);
      else if (d.type === 'nocfg') this.on = false;
      else if (d.type === 'capture') { if (d.on && !this.capture) this.rawN = 0; this.capture = !!d.on; }
    };
  }
  setup(d) {
    const K = d.freqs.length; this.K = K; this.N = d.N; this.n = 0; this.out = []; this.peak = 0;
    this.zr = new Float64Array(K).fill(1); this.zi = new Float64Array(K);
    this.rr = new Float64Array(K); this.ri = new Float64Array(K);
    this.ar = new Float64Array(K); this.ai = new Float64Array(K);
    for (let k = 0; k < K; k++) { const w = 2 * Math.PI * d.freqs[k] / sampleRate; this.rr[k] = Math.cos(w); this.ri[k] = Math.sin(w); }
    this.on = true;
  }
  process(inputs) {
    const inp = inputs[0]; const x = inp && inp[0];
    if (!x) return true;
    if (this.capture) {
      for (let i = 0; i < x.length; i++) {
        if (this.rawN === 0) this.rawFrame = currentFrame + i;
        this.raw[this.rawN++] = x[i];
        if (this.rawN === this.raw.length) {
          this.port.postMessage({ type: 'raw', frame: this.rawFrame, data: this.raw }, [this.raw.buffer]);
          this.raw = new Float32Array(2048); this.rawN = 0;
        }
      }
    }
    if (!this.on) return true;
    const K = this.K, zr = this.zr, zi = this.zi, rr = this.rr, ri = this.ri, ar = this.ar, ai = this.ai;
    for (let i = 0; i < x.length; i++) {
      const s = x[i], as = s < 0 ? -s : s; if (as > this.peak) this.peak = as;
      for (let k = 0; k < K; k++) {
        const a = zr[k] * rr[k] - zi[k] * ri[k], b = zr[k] * ri[k] + zi[k] * rr[k];
        zr[k] = a; zi[k] = b; ar[k] += s * a; ai[k] -= s * b;
      }
      if (++this.n >= this.N) {
        const row = new Float32Array(2 * K + 1), g = 2 / this.N;
        for (let k = 0; k < K; k++) {
          row[2 * k] = ar[k] * g; row[2 * k + 1] = ai[k] * g; ar[k] = 0; ai[k] = 0;
          const m = Math.hypot(zr[k], zi[k]); zr[k] /= m; zi[k] /= m;
        }
        row[2 * K] = this.peak; this.peak = 0;
        this.out.push(row); this.n = 0;
        if (this.out.length >= 5) { this.port.postMessage({ type: 'rows', rows: this.out }); this.out = []; }
      }
    }
    return true;
  }
}
registerProcessor('bud-worklet', BudWorklet);
