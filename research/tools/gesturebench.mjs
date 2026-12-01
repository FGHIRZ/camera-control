// Gesture replay: which actions fire in each phase of a recorded session.
//   node research/tools/gesturebench.mjs research/recordings/<file>.json
import fs from 'fs'; import path from 'path'; import { pathToFileURL } from 'url';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '../..');
const { GestureEngine } = await import(pathToFileURL(path.join(root, 'src/gestures.js')));
const { LandmarkFilter } = await import(pathToFileURL(path.join(root, 'src/filters.js')));
const j = JSON.parse(fs.readFileSync(process.argv[2]));
const P = (a) => a.map(([x, y, z, vis]) => ({ x, y, z: z ?? 0, visibility: vis ?? 1 }));
const frames = j.frames.filter((f) => f.pose).map((f) => ({ t: f.pose.t ?? f.t, phase: f.phase, world: P(f.pose.world), image: P(f.pose.image) }));
const g = new GestureEngine(); const fi = new LandmarkFilter(33, 1.5, 0.05), fw = new LandmarkFilter(33, 1.5, 0.05);
let last = null; const by = {};
g.startCalibration(2, frames[0].t); g.autoCalibrated = true;
for (const f of frames) {
  const dt = last ? (f.t - last) / 1000 : 1 / 30; last = f.t;
  const pose = { image: fi.apply(f.image, dt), world: fw.apply(f.world, dt) };
  const a = g.update(pose, dt, f.t);
  const d = by[f.phase] ??= { n: 0 };
  d.n++;
  for (const [k, v] of Object.entries(a)) {
    if (v === true) d[k] = (d[k] || 0) + 1;
    else if (typeof v === 'number' && Math.abs(v) > 0.05) d[k + (v > 0 ? '+' : '-')] = (d[k + (v > 0 ? '+' : '-')] || 0) + 1;
  }
  if (g.meters.bounce >= 3 && a.moveY > 0) d['(march by bounce)'] = (d['(march by bounce)'] || 0) + 1;
}
for (const [ph, d] of Object.entries(by)) {
  const n = d.n; delete d.n;
  console.log(ph.padEnd(12), Object.entries(d).map(([k, v]) => `${k} ${Math.round(100 * v / n)}%`).join('  '));
}
