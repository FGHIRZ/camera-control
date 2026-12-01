// Accuracy vs smoothness of the body solver on a small grid (few knobs = little overfitting), on
// every given session; prints limb° and jitter (°/s) per session. Same args as research/tools/tune.mjs
// (path@phases, TEACHER_SUFFIX=consensus). GRID='{"minCutoff":[...],"beta":[...],"interp":[...]}'.
import { loadSession, score, PIPES } from './gt.mjs';
const sessions = process.argv.slice(2).map((arg) => {
  const [f, ph] = arg.split('@');
  if (process.env.TEACHER_SUFFIX) process.env.TEACHER = f.split('.obt-')[0].replace(/\.json$/, '') + `.teacher-${process.env.TEACHER_SUFFIX}.json`;
  const S = loadSession(f); if (ph) S.only = ph.split(','); delete process.env.TEACHER; return S;
});
const G = JSON.parse(process.env.GRID || '{"minCutoff":[0.3,0.6,1.2],"beta":[0.63,1.5,3],"interp":[15,30]}');
const keys = Object.keys(G), combos = keys.reduce((acc, k) => acc.flatMap((c) => G[k].map((v) => ({ ...c, [k]: v }))), [{}]);
const base = JSON.parse(process.env.BASE || '{}');
console.log(keys.map((k) => k.padStart(10)).join('') + sessions.map((_, i) => `   s${i + 1} limb  jit pops stair`).join('') + '   mean limb  jit pops');
for (const c of combos) {
  const r = sessions.map((S) => score(S, () => PIPES.solver({ ...base, ...c })).ALL);
  const m = (k) => r.reduce((a, x) => a + x[k], 0) / r.length;
  console.log(keys.map((k) => String(c[k]).padStart(10)).join('') + r.map((x) => `${x.limb.toFixed(2).padStart(10)}${x.jit.toFixed(1).padStart(5)}${x.pops.toFixed(0).padStart(5)}${x.stair.toFixed(0).padStart(6)}`).join('') + `${m('limb').toFixed(2).padStart(12)}${m('jit').toFixed(1).padStart(5)}${m('pops').toFixed(0).padStart(5)}`);
}
