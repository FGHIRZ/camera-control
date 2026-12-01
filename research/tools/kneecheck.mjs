// Knees caving in / legs crossing: compares the leg shape of a pipeline with the teacher's.
// For each leg, in the pelvis frame: "inward" = how far the knee sits inside the hip->ankle line
// (cm, + = toward the other leg, knock-kneed), "cross%" = ticks where the knees (or ankles) are on
// the wrong side of each other. Binned by how well MediaPipe saw that knee (its visibility).
//   node research/tools/kneecheck.mjs research/recordings/<session>.json [...]   VARIANTS='{"name":{solver params}}'
import { loadSession, teacherAt, PIPES } from './gt.mjs';
import { SOLVER_TUNING } from '../../src/bodysolver.js';
const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const nrm = (a) => { const l = Math.hypot(a.x, a.y, a.z) || 1; return { x: a.x / l, y: a.y / l, z: a.z / l }; };
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 });
function legShape(w) {
  const pl = nrm(sub(w[23], w[24])), c = mid(w[23], w[24]);
  const r = {};
  for (const [h, k, a, s, name] of [[23, 25, 27, 1, 'L'], [24, 26, 28, -1, 'R']]) {
    const d = sub(w[a], w[h]), L2 = dot(d, d) || 1, u = Math.max(0, Math.min(1, dot(sub(w[k], w[h]), d) / L2));
    const onLine = { x: w[h].x + d.x * u, y: w[h].y + d.y * u, z: w[h].z + d.z * u };
    r['in' + name] = -s * dot(sub(w[k], onLine), pl) * 100; // cm toward the other leg
  }
  const hw = Math.abs(dot(sub(w[23], w[24]), pl)) || 0.2;
  r.knee = dot(sub(w[25], w[26]), pl) * 100; r.ankle = dot(sub(w[27], w[28]), pl) * 100; r.hip = hw * 100; // cm
  // thigh splay: angle of each thigh away from straight down, sideways only (° outward, + = legs apart)
  const up = nrm(sub(mid(w[11], w[12]), c));
  r.splay = [[23, 25, 1], [24, 26, -1]].reduce((acc, [h, k, s]) => { const d = nrm(sub(w[k], w[h])); return acc + Math.atan2(s * dot(d, pl), -dot(d, up)) * 180 / Math.PI / 2; }, 0);
  r.cross = dot(sub(w[25], c), pl) < dot(sub(w[26], c), pl) || dot(sub(w[27], c), pl) < dot(sub(w[28], c), pl);
  return r;
}
const BINS = [['seen', (v) => v >= 0.5], ['weak', (v) => v >= 0.15 && v < 0.5], ['hidden', (v) => v < 0.15]];
const variants = JSON.parse(process.env.VARIANTS || 'null') ?? { current: {} };
for (const arg of process.argv.slice(2)) {
  const [f, ph] = arg.split('@');
  process.env.TEACHER = f.replace(/\.json$/, '') + '.teacher-consensus.json';
  const S = loadSession(f); delete process.env.TEACHER;
  const only = ph ? ph.split(',') : null;
  console.log(f.split(/[\/]/).pop() + (only ? ' @' + ph : ''));
  console.log('pipeline'.padEnd(18) + BINS.map(([b]) => `${b.padStart(7)} n  hipcm teach kneecm teach anklecm teach splay° teach`).join(''));
  const rows = { ...Object.fromEntries(Object.entries(variants).map(([k, p]) => [k, () => PIPES.solver({ interp: 0, ...SOLVER_TUNING.mediapipe, ...p })])), raw: PIPES.raw };
  for (const [name, mk] of Object.entries(rows)) {
    const pipe = mk(), acc = BINS.map(() => ({ n: 0, inw: 0, tin: 0, kn: 0, tkn: 0, an: 0, tan: 0 }));
    let fi = 0;
    for (let t = S.frames[0].t; t <= S.frames.at(-1).t; t += 1000 / 60) {
      while (fi < S.frames.length && (S.frames[fi].at ?? S.frames[fi].t) <= t) pipe.update(S.frames[fi++]);
      const w = pipe.sample(t), gt = w && teacherAt(S.teacher, S.toVideo(t));
      if (!gt) continue;
      const fr = S.frames[Math.max(0, fi - 1)];
      if (only && !only.includes(fr.phase)) continue;
      const a = legShape(w), b = legShape(gt), vis = Math.min(fr.mask[25], fr.mask[26]);
      const bi = BINS.findIndex(([, ok]) => ok(vis)), o = acc[bi];
      o.n++; o.inw += a.hip; o.tin += b.hip; o.kn += a.knee; o.tkn += b.knee; o.an += a.ankle; o.tan += b.ankle; o.sp = (o.sp ?? 0) + a.splay; o.tsp = (o.tsp ?? 0) + b.splay;
    }
    console.log(name.padEnd(18) + acc.map((o) => `${String(o.n).padStart(9)}${(o.inw / (o.n || 1)).toFixed(1).padStart(7)}${(o.tin / (o.n || 1)).toFixed(1).padStart(6)}${(o.kn / (o.n || 1)).toFixed(1).padStart(7)}${(o.tkn / (o.n || 1)).toFixed(1).padStart(6)}${(o.an / (o.n || 1)).toFixed(1).padStart(7)}${(o.tan / (o.n || 1)).toFixed(1).padStart(6)}${((o.sp ?? 0) / (o.n || 1)).toFixed(1).padStart(7)}${((o.tsp ?? 0) / (o.n || 1)).toFixed(1).padStart(6)}`).join(''));
  }
}
