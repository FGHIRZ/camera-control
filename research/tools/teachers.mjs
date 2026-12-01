// How much do the reference models ("teachers") agree with each other? Per phase, mean limb angle
// between every pair. A teacher that tracked the wrong person, or a bad stretch, stands out here.
//   node research/tools/teachers.mjs research/recordings/<session>.json
// Also writes <session>.teacher-consensus.json: GVHMR + ExMR averaged (directions are what we
// score, so averaging the hip-centred joints is fine when the two agree), for research/tools/gt.mjs.
import fs from 'fs';
import { teacherAt, loadSession } from './gt.mjs';

const file = process.argv[2];
const stem = file.replace(/\.json$/, '');
const S = loadSession(file);
const T = {};
for (const [k, suf] of [['instanthmr', ''], ['gvhmr', '-gvhmr'], ['exmr', '-exmr']]) {
  const f = `${stem}.teacher${suf}.json`;
  if (fs.existsSync(f)) T[k] = JSON.parse(fs.readFileSync(f));
}
const LIMBS = [[11, 13], [13, 15], [12, 14], [14, 16], [23, 25], [25, 27], [24, 26], [26, 28], [11, 12], [23, 24]];
const dir = (w, a, b) => { const v = [w[b].x - w[a].x, w[b].y - w[a].y, w[b].z - w[a].z], n = Math.hypot(...v) || 1; return v.map((x) => x / n); };
const ang = (u, v) => Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1] + u[2] * v[2]))) * 180 / Math.PI;
const names = Object.keys(T), pairs = [];
for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) pairs.push([names[i], names[j]]);
// Phase of each pose frame, by webm time.
const vt0 = JSON.parse(fs.readFileSync(file)).vt0 ?? 0;
const ph = S.frames.filter((f) => f.vt !== null).map((f) => [f.vt - vt0, f.phase]);
const phaseAt = (vt) => { let p = ph[0][1]; for (const [t, q] of ph) { if (t > vt) break; p = q; } return p; };
const acc = {};
for (let vt = 0; vt < 100; vt += 1 / 30) {
  const P = Object.fromEntries(names.map((k) => [k, teacherAt(T[k], vt)]));
  const phase = phaseAt(vt);
  for (const [a, b] of pairs) {
    if (!P[a] || !P[b]) continue;
    const e = LIMBS.reduce((s, [x, y]) => s + ang(dir(P[a], x, y), dir(P[b], x, y)), 0) / LIMBS.length;
    const o = ((acc[phase] ??= {})[a + '~' + b] ??= [0, 0]); o[0] += e; o[1]++;
  }
}
const cols = pairs.map(([a, b]) => a + '~' + b);
console.log('phase'.padEnd(12) + cols.map((c) => c.padStart(18)).join(''));
for (const [p, o] of Object.entries(acc)) console.log(p.padEnd(12) + cols.map((c) => (o[c] ? (o[c][0] / o[c][1]).toFixed(1) + '°' : '—').padStart(18)).join(''));

// Consensus teacher: GVHMR and ExMR averaged frame by frame.
if (T.gvhmr && T.exmr) {
  const frames = T.gvhmr.frames.map((f, i) => {
    const g = f.world, e = T.exmr.frames[i]?.world;
    const avg = (A, B) => (A && B ? A.map((p, k) => p.map((v, c) => +((v + B[k][c]) / 2).toFixed(4))) : A ?? B ?? null);
    // Hands (21 points relative to the wrist each): ExMR's, not averaged. GVHMR's wrist rotation comes from
    // its body model, which barely turns the wrist (HandFlow only refines the fingers): with palms shown to
    // the camera it leaves them ~50° off, aimed down, while ExMR matches MediaPipe (research/tools/palmcheck.mjs).
    const hands = {};
    for (const side of ['left', 'right']) { const h = T.exmr.frames[i]?.hands?.[side] ?? f.hands?.[side]; if (h) hands[side] = h; }
    return { vt: f.vt, world: g && e ? avg(g, e) : null, hands };
  });
  fs.writeFileSync(`${stem}.teacher-consensus.json`, JSON.stringify({ model: 'consensus(gvhmr,exmr)', fps: T.gvhmr.fps, frames }));
  console.log(`\nwrote ${stem}.teacher-consensus.json`);
}
