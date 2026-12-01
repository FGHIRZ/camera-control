// Walking in place shifts your weight left / right each step: the hips sway sideways at the stride
// rhythm (~0.5-1.5 Hz). Per phase, over a sliding window: sideways sway of the hip centre (std,
// torso lengths), its periodicity (best autocorrelation at 0.4-1.6 s lag), and vertical bob periodicity.
//   node research/tools/swaysig.mjs research/recordings/<file>.json [...]   WIN=2
import fs from 'fs';
const WIN = parseFloat(process.env.WIN || '2') * 1000;
function periodic(xs, ts, lo, hi) { // best normalised autocorrelation for lags in [lo, hi] s (resampled 30 Hz)
  const n = Math.floor((ts.at(-1) - ts[0]) / 33.3); if (n < 20) return 0;
  const r = []; let k = 0;
  for (let i = 0; i < n; i++) { const t = ts[0] + i * 33.3; while (k + 1 < ts.length && ts[k + 1] <= t) k++; r.push(xs[k]); }
  const m = r.reduce((a, b) => a + b, 0) / n, v = r.reduce((a, b) => a + (b - m) ** 2, 0) || 1e-12;
  let best = -1;
  for (let lag = Math.round(lo * 30); lag <= Math.round(hi * 30) && lag < n - 5; lag++) {
    let c = 0; for (let i = 0; i + lag < n; i++) c += (r[i] - m) * (r[i + lag] - m);
    best = Math.max(best, c / v * n / (n - lag));
  }
  return best;
}
for (const file of process.argv.slice(2)) {
  const j = JSON.parse(fs.readFileSync(file)); const buf = [], by = {};
  for (const f of j.frames) {
    if (!f.pose) continue; const t = f.pose.t ?? f.t, im = f.pose.image;
    const sx = (im[11][0] + im[12][0]) / 2, sy = (im[11][1] + im[12][1]) / 2, hx = (im[23][0] + im[24][0]) / 2, hy = (im[23][1] + im[24][1]) / 2;
    const tl = Math.hypot(sx - hx, sy - hy) || 0.1;
    buf.push({ t, x: hx / tl, y: hy / tl, sx: sx / tl });
    while (buf[0].t < t - WIN) buf.shift();
    if (buf.length < 30) continue;
    const xs = buf.map((b) => b.x), ys = buf.map((b) => b.y), ts = buf.map((b) => b.t);
    const m = xs.reduce((a, b) => a + b, 0) / xs.length, sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
    (by[f.phase] ??= []).push([sd, periodic(xs, ts, 0.5, 1.6), periodic(ys, ts, 0.25, 0.8)]);
  }
  console.log(file.split(/[\/]/).pop(), `window ${WIN} ms`);
  console.log('phase          sway p50   p90   sway-period p50  p90   bob-period p50  p90');
  for (const [ph, a] of Object.entries(by)) {
    const q = (i, p) => { const s = a.map((x) => x[i]).sort((x, y) => x - y); return s[Math.floor(p * (s.length - 1))]; };
    console.log(ph.padEnd(14), q(0, .5).toFixed(3).padStart(8), q(0, .9).toFixed(3).padStart(6), q(1, .5).toFixed(2).padStart(12), q(1, .9).toFixed(2).padStart(6), q(2, .5).toFixed(2).padStart(13), q(2, .9).toFixed(2).padStart(6));
  }
}
