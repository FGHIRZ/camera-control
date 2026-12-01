// Tracking smoothness diagnostic: replays a recorded session through the page's pipeline at 60 Hz
// (body solver for the avatar + HandState for hands) and reports, per phase:
//   cam fps   body camera frames per second
//   pops/min  avatar joint (elbow/wrist/knee/ankle) moves > 5 cm in one render frame AND > 4x its
//             local median speed: visible snaps / teleports
//   stair %   render frames where a joint that is moving (> 0.3 m/s over 200 ms) doesn't move at all:
//             the avatar only updates at camera rate -> stepping
//   handL/R   % of time the hand is "lost" (held pose), raw % = hand present in the tracker output,
//             plus why frames were dropped (far = too far from the body wrist, phys = physics reject)
//   node research/tools/trackdiag.mjs research/recordings/<file>.json        (SOLVER='{"...":...}' to override params)
import fs from 'fs'; import path from 'path'; import { pathToFileURL } from 'url';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '../..');
const url = (f) => pathToFileURL(path.join(root, 'src', f)).href;

// Replay clock: the page code reads performance.now().
let clock = 0;
Object.defineProperty(globalThis, 'performance', { value: { now: () => clock }, configurable: true });

// hands.js imports MediaPipe from the CDN: load a copy with that import stubbed out.
const tmp = path.join(root, 'tools', '.hands-node.mjs');
fs.writeFileSync(tmp, fs.readFileSync(path.join(root, 'src/hands.js'), 'utf8')
  .replace(/import \{[^}]*\} from '@mediapipe\/tasks-vision';/, 'const FilesetResolver = null, HandLandmarker = null;')
  .replace(/from '\.\/(\w+\.js)'/g, (_, f) => `from '${url(f)}'`));
const { HandState } = await import(pathToFileURL(tmp).href);
fs.unlinkSync(tmp);
const { BodySolver } = await import(url('bodysolver.js'));
const { LandmarkFilter } = await import(url('filters.js'));

const file = process.argv[2];
const j = JSON.parse(fs.readFileSync(file));
const P = (a) => a.map(([x, y, z, vis]) => ({ x, y, z: z ?? 0, visibility: vis ?? 1 }));
const H = (h) => h && { world: P(h.world), image: P(h.image) };
const ev = j.frames.map((f) => ({ t: f.t, phase: f.phase, pose: f.pose && { world: P(f.pose.world), image: P(f.pose.image), t: f.pose.t ?? f.t },
  hands: f.hands && { left: H(f.hands.left), right: H(f.hands.right) } }));

const solver = new BodySolver(JSON.parse(process.env.SOLVER || '{}'));
const hs = new HandState();
const fi = new LandmarkFilter(33, 1.5, 0.05), fw = new LandmarkFilter(33, 1.5, 0.05);
let pose = null, handsRaw = null, lastPoseT = null, k = 0, prevOut = null, phase = ev[0].phase;
const J = [13, 14, 15, 16, 25, 26, 27, 28];
const ticks = []; const popJ = {}, popVis = { same: 0, visFlip: 0 };
const by = {};
const ph = (p) => (by[p] ??= { cam: 0, hands: 0, rawL: 0, rawR: 0, staleL: 0, staleR: 0, far: 0, phys: 0, n: 0, dur: 0 });
const t0 = ev[0].t;
for (clock = t0; clock <= ev.at(-1).t; clock += 1000 / 60) {
  while (k < ev.length && ev[k].t <= clock) {
    const e = ev[k++]; phase = e.phase;
    if (e.pose) {
      const dt = lastPoseT ? (e.pose.t - lastPoseT) / 1000 : 1 / 30; lastPoseT = e.pose.t;
      pose = { image: fi.apply(e.pose.image, dt), world: fw.apply(e.pose.world, dt), raw: e.pose };
      solver.update(e.pose); ph(phase).cam++;
    }
    if (e.hands) { handsRaw = e.hands; ph(phase).hands++; if (e.hands.left) ph(phase).rawL++; if (e.hands.right) ph(phase).rawR++; }
  }
  const d = ph(phase); d.n++; d.dur += 1 / 60;
  const far0 = hs.stats.rejectFar, phys0 = hs.physics.stats.rejectWrist + hs.physics.stats.rejectSpin;
  const out = hs.update(handsRaw, 1 / 60, pose);
  d.far += hs.stats.rejectFar - far0; d.phys += hs.physics.stats.rejectWrist + hs.physics.stats.rejectSpin - phys0;
  if (out.left?.stale) d.staleL++; if (out.right?.stale) d.staleR++;
  const w = solver.sample(clock);
  if (w) ticks.push({ phase, w, vis: solver.visible.slice() });
}
// pops + stair-stepping
for (let i = 7; i < ticks.length - 7; i++) {
  const d = by[ticks[i].phase];
  for (const jn of J) {
    const disp = (a, b) => Math.hypot(ticks[a].w[jn].x - ticks[b].w[jn].x, ticks[a].w[jn].y - ticks[b].w[jn].y, ticks[a].w[jn].z - ticks[b].w[jn].z);
    const s = disp(i, i - 1);
    const around = []; for (let q = i - 6; q <= i + 6; q++) if (q !== i) around.push(disp(q, q - 1));
    around.sort((a, b) => a - b);
    if (s > 0.05 && s > 4 * around[6]) { d.pops = (d.pops || 0) + 1; popJ[jn] = (popJ[jn] || 0) + 1; if (ticks[i].vis) popVis[ticks[i].vis[jn] === ticks[i - 1].vis[jn] ? 'same' : 'visFlip']++; }
    const avg = disp(i + 6, i - 6) / (12 / 60);
    if (avg > 0.3) { d.mov = (d.mov || 0) + 1; if (s < 0.001) d.stair = (d.stair || 0) + 1; }
  }
}
const pc = (a, b) => (b ? Math.round(100 * a / b) + '%' : '—');
console.log(path.basename(file));
console.log('phase'.padEnd(12) + ['cam fps', 'pops/min', 'stair', 'handL lost', 'handR lost', 'raw L', 'raw R', 'drop far', 'drop phys'].map((s) => s.padStart(11)).join(''));
const tot = {};
for (const [p, d] of Object.entries(by)) {
  for (const [kk, vv] of Object.entries(d)) tot[kk] = (tot[kk] || 0) + vv;
  const row = (d) => [(d.cam / d.dur).toFixed(1), ((d.pops || 0) / (d.dur / 60)).toFixed(1), pc(d.stair || 0, d.mov || 0), pc(d.staleL, d.n), pc(d.staleR, d.n),
    pc(d.rawL, d.hands), pc(d.rawR, d.hands), String(d.far), String(d.phys)];
  console.log(p.padEnd(12) + row(d).map((s) => s.padStart(11)).join(''));
  if (p === Object.keys(by).at(-1)) console.log('ALL'.padEnd(12) + row(tot).map((s) => s.padStart(11)).join(''));
}
console.log('pops by joint', JSON.stringify(popJ), 'on visibility change', JSON.stringify(popVis));
console.log('solver', JSON.stringify(solver.stats), 'hands', JSON.stringify(hs.stats), JSON.stringify(hs.physics.stats));
