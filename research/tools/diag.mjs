// Diagnostics for one recording: per-bone jitter (truly still), glitches by bone/phase, solver stats per phase.
//   node research/tools/diag.mjs research/recordings/<file>.json ['{"param":value}']
import fs from 'fs'; import path from 'path'; import { pathToFileURL } from 'url';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '../..');
const { BodySolver } = await import(pathToFileURL(path.join(root, 'src/bodysolver.js')));
const j = JSON.parse(fs.readFileSync(process.argv[2]));
const P = (a) => a.map(([x, y, z, vis]) => ({ x, y, z: z ?? 0, visibility: vis ?? 1 }));
const frames = j.frames.filter((f) => f.pose).map((f) => ({ t: f.pose.t ?? f.t, phase: f.phase, world: P(f.pose.world), image: P(f.pose.image) }));
const SEGS = { lUpArm: [11, 13], lFore: [13, 15], rUpArm: [12, 14], rFore: [14, 16], lThigh: [23, 25], lShin: [25, 27], rThigh: [24, 26], rShin: [26, 28], lSide: [11, 23], rSide: [12, 24] };
const dir = (w, a, b) => { const x = w[b].x - w[a].x, y = w[b].y - w[a].y, z = w[b].z - w[a].z, n = Math.hypot(x, y, z) || 1; return [x / n, y / n, z / n]; };
const ang = (d1, d2) => Math.acos(Math.min(1, Math.max(-1, d1[0] * d2[0] + d1[1] * d2[1] + d1[2] * d2[2]))) * 180 / Math.PI;
const s = new BodySolver(JSON.parse(process.argv[3] || '{}'));
let fi = 0; const ticks = [];
for (let t = frames[0].t; t < frames.at(-1).t; t += 1000 / 60) {
  let ph = null;
  while (fi < frames.length && frames[fi].t <= t) { const f = frames[fi++]; s.update(f); }
  const w = s.sample(t); if (!w) continue;
  ticks.push({ t, w, raw: frames[Math.max(0, fi - 1)].world, phase: frames[Math.max(0, fi - 1)].phase, vis: s.visible.slice(), stats: { ...s.stats } });
}
for (let i = 0; i < ticks.length; i++) { const j0 = ticks.findIndex((k) => k.t >= ticks[i].t - 500); let mv = 0; for (const q of [13, 14, 15, 16]) mv = Math.max(mv, Math.hypot(ticks[i].raw[q].x - ticks[j0].raw[q].x, ticks[i].raw[q].y - ticks[j0].raw[q].y)); ticks[i].still = mv < 0.03; }
const jit = {}, rjit = {}; let n = 0; const gl = {};
for (let i = 1; i < ticks.length; i++) {
  for (const [k, [a, b]] of Object.entries(SEGS)) {
    const d0 = dir(ticks[i - 1].w, a, b), jump = ang(dir(ticks[i].w, a, b), d0);
    if (ticks[i].still) { jit[k] = (jit[k] || 0) + jump * 60; rjit[k] = (rjit[k] || 0) + ang(dir(ticks[i].raw, a, b), dir(ticks[i - 1].raw, a, b)) * 60; }
    if (jump > 25) for (let q = i + 1; q < Math.min(ticks.length, i + 7); q++) if (ang(dir(ticks[q].w, a, b), d0) < 10) { const key = `${k} @${ticks[i].phase}`; gl[key] = (gl[key] || 0) + 1; break; }
  }
  if (ticks[i].still) n++;
}
console.log('still ticks', n);
console.log('jitter °/s (solver | raw camera):\n ' + Object.keys(SEGS).map((k) => `${k} ${(jit[k] / n).toFixed(1)} | ${(rjit[k] / n).toFixed(1)}`).join('\n '));
console.log('glitches:', JSON.stringify(gl));
const byPhase = {}; let prev = ticks[0].stats;
for (const k of ticks) { const d = byPhase[k.phase] ??= { outliers: 0, kneeFlips: 0, steps: 0, ticks: 0 }; for (const s2 of ['outliers', 'kneeFlips', 'steps']) d[s2] += k.stats[s2] - prev[s2]; d.ticks++; prev = k.stats; }
console.log('per phase:', JSON.stringify(byPhase));
const vis = {}; for (const k of ticks) { const d = vis[k.phase] ??= {}; for (const q of [13, 14, 15, 16, 25, 26, 27, 28]) d[q] = (d[q] || 0) + (k.vis[q] ? 1 : 0); d.n = (d.n || 0) + 1; }
console.log('visible %:', Object.entries(vis).map(([p, d]) => `${p}: ` + [13, 14, 15, 16, 25, 26, 27, 28].map((q) => `${q}=${Math.round(100 * d[q] / d.n)}`).join(' ')).join('\n  '));
