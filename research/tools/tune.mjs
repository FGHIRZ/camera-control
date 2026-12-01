// Auto-tuner: searches body-solver parameters for the lowest error against the offline teacher
// (research/tools/gt.mjs). Coordinate descent: try each parameter at a few multiples of its current value,
// keep any improvement, repeat. Objective = mean limb angle error (°, all scored limbs).
//   node research/tools/tune.mjs research/recordings/<a>.json [research/recordings/<b>.json ...]   (first = tuned on; others = held out)
//   MAX_SECONDS=600 caps the run; progress is printed after every evaluation.
//   A file can be given as path@phase1,phase2 to score only those phases (e.g. a half-usable session).
//   JIT_W=0.05 adds jitter (°/s beyond the teacher's own motion) to the objective: limb + JIT_W * jit.
//   TEACHER_SUFFIX=consensus uses <session>.teacher-consensus.json for every file.
import { loadSession, score, PIPES } from './gt.mjs';
import { DEFAULTS } from '../../src/bodysolver.js';


const files = process.argv.slice(2);
const JW = parseFloat(process.env.JIT_W) || 0;
const sessions = files.map((arg) => {
  const [f, ph] = arg.split('@');
  if (process.env.TEACHER_SUFFIX) process.env.TEACHER = f.split('.obt-')[0].replace(/\.json$/, '') + `.teacher-${process.env.TEACHER_SUFFIX}.json`;
  const S = loadSession(f); if (ph) S.only = ph.split(',');
  return { f: arg, S };
});
delete process.env.TEACHER;
for (const { f, S } of sessions) if (!S.teacher || !S.toVideo) { console.error(`${f}: needs video timing + teacher file`); process.exit(1); }
const [train, ...held] = sessions;
const maxMs = (parseFloat(process.env.MAX_SECONDS) || 600) * 1000, start = Date.now();

const SPACE = { // parameter -> candidate transforms of the current value
  minCutoff: (v) => [v * 0.5, v * 0.75, v * 1.4, v * 2],
  vFull: (v) => [v * 0.5, v * 2],
  beta: (v) => [v * 0.5, v * 0.75, v * 1.4, v * 2],
  dCutoff: (v) => [v * 0.5, v * 2],
  interp: (v) => [0, 15, 30, 45, 60].filter((x) => x !== v),
  poleTau: (v) => [v * 0.5, v * 2],
  reachTau: (v) => [v * 0.5, v * 2],
  holdDecay: (v) => [v * 0.5, v * 2],
  vMin: (v) => [v * 0.5, v * 2],
  legOn: (v) => [v * 0.5, Math.min(0.9, v * 1.5)],
  armIK: (v) => [!v],
  fixTorso: (v) => [!v],
  lockLengths: (v) => [!v],
  kneeHinge: (v) => [!v],
  legIK: (v) => [!v],
};
const evalP = (S, p) => { const r = score(S, () => PIPES.solver(p)).ALL; return r.limb + JW * r.jit; };
let best = { ...DEFAULTS, interp: 0, ...JSON.parse(process.env.START || '{}') }, bestE = evalP(train.S, best), n = 1;
console.log(`start: obj ${bestE.toFixed(2)}°  (${((Date.now() - start) / 1000).toFixed(0)}s per eval)`);
outer: for (let pass = 1; pass <= 3; pass++) {
  let improved = false;
  for (const [k, cand] of Object.entries(SPACE)) {
    for (const v of cand(best[k])) {
      if (Date.now() - start > maxMs) { console.log('time cap reached'); break outer; }
      const p = { ...best, [k]: typeof v === 'boolean' ? v : +v.toFixed(4) };
      if (k === 'legOn') p.legOff = +(p.legOn / 2).toFixed(3);
      const e = evalP(train.S, p); n++;
      const mark = e < bestE - 0.01 ? '  <- better' : '';
      console.log(`pass ${pass}  ${k}=${p[k]}  obj ${e.toFixed(2)}°${mark}`);
      if (mark) { best = p; bestE = e; improved = true; }
    }
  }
  if (!improved) break;
}
const changed = Object.fromEntries(Object.entries(best).filter(([k, v]) => DEFAULTS[k] !== v && !(k === "interp" && v === 0)));
console.log(`\nbest on ${train.f}: obj ${bestE.toFixed(2)}° after ${n} evals`);
console.log('changed params:', JSON.stringify(changed));
for (const { f, S } of held) {
  console.log(`held out ${f}: default ${evalP(S, { interp: 0 }).toFixed(2)}° -> tuned ${evalP(S, best).toFixed(2)}°`);
}
