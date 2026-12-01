// Body locomotion replay (src/locomotion.js): % of time each phase reads as walking / running /
// steering left / right, and hops. On the movement-test recordings ("● Record movement test") the
// march / steer phases should fire and the rest shouldn't; on older sessions everything is a false alarm.
//   node research/tools/locobench.mjs research/recordings/<file>.json [...]   LOCO='{"yawDead":25}' to try settings
import fs from 'fs';
import { Locomotion } from '../../src/locomotion.js';
import { LandmarkFilter } from '../../src/filters.js';
const P = (a) => a.map(([x, y, z, vis]) => ({ x, y, z: z ?? 0, visibility: vis ?? 1 }));
for (const file of process.argv.slice(2)) {
  const j = JSON.parse(fs.readFileSync(file));
  const frames = j.frames.filter((f) => f.pose).map((f) => ({ t: f.pose.t ?? f.t, phase: f.phase, world: P(f.pose.world), image: P(f.pose.image), root: f.pose.root && { x: f.pose.root[0], y: f.pose.root[1], z: f.pose.root[2] } }));
  const L = new Locomotion(); Object.assign(L.T, JSON.parse(process.env.LOCO || '{}'));
  const fi = new LandmarkFilter(33, 1.5, 0.05), fw = new LandmarkFilter(33, 1.5, 0.05); // as the app's source filter
  let last = null, recentred = false; const by = {};
  for (const f of frames) {
    // The app re-learns your spot after calibration; here: at the first "still" phase.
    if (!recentred && f.phase === 'still') { L.recenter(); recentred = true; }
    const dt = last ? (f.t - last) / 1000 : 1 / 30; last = f.t;
    // As in the app: filtered image/world, plus the raw frame (pose.raw) that step detection uses.
    const a = L.update({ image: fi.apply(f.image, dt), world: fw.apply(f.world, dt), raw: { image: f.image, world: f.world }, root: f.root }, dt, f.t);
    const d = by[f.phase] ??= { n: 0, walk: 0, back: 0, run: 0, left: 0, right: 0, hop: 0 };
    d.n++; d.walk += a.moveY > 0; d.back += a.moveY < 0; d.run += a.sprint; d.left += a.turn < -0.05; d.right += a.turn > 0.05; d.hop += a.jump;
  }
  console.log(file.split(/[\/]/).pop());
  console.log('  phase          walk%  back%  run%  left%  right%  hops');
  for (const [ph, d] of Object.entries(by)) console.log('  ' + ph.padEnd(13) + [d.walk, d.back, d.run, d.left, d.right].map((x) => String(Math.round(100 * x / d.n)).padStart(6)).join('') + String(d.hop).padStart(6));
}
