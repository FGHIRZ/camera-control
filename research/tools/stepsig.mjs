// Which signal counts walking-in-place steps best: alternations per second (hysteresis ±thr)
// of knee / ankle height difference, per phase. Raw recorded pose, source-filtered like the app.
//   node research/tools/stepsig.mjs research/recordings/<movement test>.json [...]
import fs from 'fs';
import { LandmarkFilter } from '../../src/filters.js';
const P = (a) => a.map(([x, y, z, v]) => ({ x, y, z: z ?? 0, visibility: v ?? 1 }));
const SIG = {
  knee: (im, tl) => (im[25].y - im[26].y) / tl,
  ankle: (im, tl) => (im[27].y - im[28].y) / tl,
  'knee+ankle': (im, tl) => (im[25].y - im[26].y + im[27].y - im[28].y) / tl,
};
const THR = [0.02, 0.03, 0.04, 0.06, 0.08];
for (const file of process.argv.slice(2)) {
  const j = JSON.parse(fs.readFileSync(file));
  const fi = new LandmarkFilter(33, 1.5, 0.05); let last = null;
  const rows = [];
  for (const f of j.frames) {
    if (!f.pose) continue;
    const t = f.pose.t ?? f.t, dt = last ? (t - last) / 1000 : 1 / 30; last = t;
    const im = process.env.FILTERED ? fi.apply(P(f.pose.image), dt) : P(f.pose.image); // the app passes pose.raw
    const tl = Math.hypot((im[11].x + im[12].x) / 2 - (im[23].x + im[24].x) / 2, (im[11].y + im[12].y) / 2 - (im[23].y + im[24].y) / 2) || 0.1;
    rows.push({ t, phase: f.phase, v: Object.fromEntries(Object.entries(SIG).map(([k, fn]) => [k, fn(im, tl)])) });
  }
  console.log(file.split(/[\/]/).pop(), '— alternations per second');
  const phases = [...new Set(rows.map((r) => r.phase))].filter((p) => p !== 'move');
  console.log('signal@thr'.padEnd(18) + phases.map((p) => p.slice(0, 10).padStart(11)).join(''));
  for (const [k] of Object.entries(SIG)) for (const thr of THR) {
    const out = phases.map((ph) => {
      const r = rows.filter((x) => x.phase === ph); let st = 0, n = 0;
      for (const x of r) { const s = x.v[k] > thr ? 1 : x.v[k] < -thr ? -1 : 0; if (s && s !== st) { if (st) n++; st = s; } }
      return n / ((r.at(-1).t - r[0].t) / 1000);
    });
    console.log(`${k}@${thr}`.padEnd(18) + out.map((x) => x.toFixed(2).padStart(11)).join(''));
  }
}
