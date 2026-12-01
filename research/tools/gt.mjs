// Ground-truth bench: scores avatar pipelines against the offline teacher (research/server/teacher.py:
// InstantHMR medium fit2 on every webcam frame, zero-phase smoothed).
//   node research/tools/gt.mjs research/recordings/<session>.json            (needs <session>.teacher.json)
//   VARIANTS='{"name":{solver params},...}' to compare solver settings; PHASES=1 for a per-phase table.
// Metrics (lower is better), measured at 60 Hz render ticks against the teacher at the same moment,
// so latency counts as error (as it does in a game):
//   limb°   mean angle between each limb segment (upper arm, forearm, thigh, shin) and the teacher's
//           -> what the avatar shows (it aims segments along directions)
//   arm°    same, arms only (legs are often out of frame)
//   MPJPE   mm, hip-centred, shoulders/elbows/wrists/hips/knees/ankles
//   PA      mm, after best rotation + scale alignment per frame (pose shape only)
//   jit     °/s of limb motion beyond the teacher's own: shaking that isn't there (smoothness)
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '../..');
const imp = (f) => import(pathToFileURL(path.join(root, 'src', f)));
const { BodySolver } = await imp('bodysolver.js');
const { LandmarkFilter } = await imp('filters.js');

export function loadSession(file) {
  const j = JSON.parse(fs.readFileSync(file));
  const P = (a) => a.map(([x, y, z, v]) => ({ x, y, z: z ?? 0, visibility: v ?? 1 }));
  const frames = j.frames.filter((f) => f.pose).map((f) => ({ t: f.pose.t ?? f.t, at: f.t, vt: f.pose.vt ?? null, phase: f.phase, world: P(f.pose.world), image: P(f.pose.image) }));
  // Which limbs get scored must not depend on the model being scored (a model that gives up on hard
  // frames would skip them): always use the original MediaPipe recording's visibility.
  const baseFile = file.includes('.obt-') ? file.split('.obt-')[0] + '.json' : file;
  const base = baseFile === file ? j : JSON.parse(fs.readFileSync(baseFile));
  const bvis = base.frames.filter((f) => f.pose).map((f) => f.pose.world.map((q) => q[3] ?? 1));
  frames.forEach((f, i) => { f.mask = bvis[i] ?? f.world.map((q) => q.visibility); });
  // Model-swapped copies (<session>.obt-<model>.json, research/server/obt_offline.py) share the session's teacher.
  const tf = process.env.TEACHER ?? (file.includes('.obt-') ? file.split('.obt-')[0] + '.teacher.json' : file.replace(/\.json$/, '.teacher.json'));
  const teacher = fs.existsSync(tf) ? JSON.parse(fs.readFileSync(tf)) : null;
  // performance-time (ms) -> webm time (s): least-squares line through the pose frames' (t, vt).
  const vt0 = j.vt0 ?? 0;
  const pts = frames.filter((f) => f.vt !== null).map((f) => [f.t, f.vt - vt0]);
  let toVideo = null;
  if (pts.length > 10) {
    const n = pts.length, mx = pts.reduce((a, p) => a + p[0], 0) / n, my = pts.reduce((a, p) => a + p[1], 0) / n;
    const a = pts.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / pts.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
    toVideo = (t) => my + a * (t - mx);
  }
  return { frames, teacher, toVideo };
}

// Teacher pose at webm time `vt` (linear interpolation; null in gaps).
export function teacherAt(teacher, vt) {
  const F = teacher.frames;
  let lo = 0, hi = F.length - 1;
  if (vt <= F[0].vt || vt >= F[hi].vt) return null;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (F[m].vt <= vt) lo = m; else hi = m; }
  const A = F[lo].world, B = F[hi].world;
  if (!A || !B) return null;
  const u = (vt - F[lo].vt) / (F[hi].vt - F[lo].vt);
  return A.map((a, i) => ({ x: a[0] + (B[i][0] - a[0]) * u, y: a[1] + (B[i][1] - a[1]) * u, z: a[2] + (B[i][2] - a[2]) * u }));
}

const POPJ = [13, 14, 15, 16, 25, 26, 27, 28];
const J = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
const LIMBS = [[11, 13], [13, 15], [12, 14], [14, 16], [23, 25], [25, 27], [24, 26], [26, 28]];
const sub = (a, b) => [a.x - b.x, a.y - b.y, a.z - b.z];
const nrm = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };
const angle = (u, v) => Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1] + u[2] * v[2]))) * 180 / Math.PI;
const centre = (w) => { const h = { x: (w[23].x + w[24].x) / 2, y: (w[23].y + w[24].y) / 2, z: (w[23].z + w[24].z) / 2 }; return J.map((j) => sub(w[j], h)); };

// Procrustes (rotation + scale + translation) via Horn's quaternion method; returns mean error (m).
function paError(P, Q) {
  const n = P.length, mp = [0, 0, 0], mq = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { mp[k] += P[i][k] / n; mq[k] += Q[i][k] / n; }
  const p = P.map((v) => v.map((x, k) => x - mp[k])), q = Q.map((v) => v.map((x, k) => x - mq[k]));
  const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < n; i++) for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) S[a][b] += p[i][a] * q[i][b];
  const [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz]] = S;
  const N = [[xx + yy + zz, yz - zy, zx - xz, xy - yx], [yz - zy, xx - yy - zz, xy + yx, zx + xz],
    [zx - xz, xy + yx, -xx + yy - zz, yz + zy], [xy - yx, zx + xz, yz + zy, -xx - yy + zz]];
  // Largest eigenvector by power iteration on N + cI (shift makes it positive definite).
  const c = Math.abs(xx) + Math.abs(yy) + Math.abs(zz) + Math.abs(xy) + Math.abs(xz) + Math.abs(yx) + Math.abs(yz) + Math.abs(zx) + Math.abs(zy) + 1e-9;
  let v = [1, 0.1, 0.1, 0.1];
  for (let it = 0; it < 60; it++) {
    const w = N.map((r, i) => r.reduce((s, x, k) => s + x * v[k], 0) + c * v[i]);
    const l = Math.hypot(...w); v = w.map((x) => x / l);
  }
  const [w0, x, y, z] = v;
  const R = [[w0 * w0 + x * x - y * y - z * z, 2 * (x * y - w0 * z), 2 * (x * z + w0 * y)],
    [2 * (x * y + w0 * z), w0 * w0 - x * x + y * y - z * z, 2 * (y * z - w0 * x)],
    [2 * (x * z - w0 * y), 2 * (y * z + w0 * x), w0 * w0 - x * x - y * y + z * z]];
  // rotate p, best scale
  const rp = p.map((v) => R.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]));
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { num += rp[i][k] * q[i][k]; den += rp[i][k] ** 2; }
  const s = num / (den || 1);
  let e = 0;
  for (let i = 0; i < n; i++) e += Math.hypot(...rp[i].map((x, k) => s * x - q[i][k]));
  return e / n;
}

export const PIPES = {
  raw: () => { let w = null; return { update(f) { w = f.world; }, sample() { return w; } }; },
  filters: () => {
    const a = new LandmarkFilter(33, 1.5, 0.05), b = new LandmarkFilter(33, 0.61, 2);
    let out = null, lt = null;
    return { update(f) { const dt = lt ? (f.t - lt) / 1000 : 1 / 30; lt = f.t; out = b.apply(a.apply(f.world, dt), dt); }, sample() { return out; } };
  },
  solver: (params) => { const s = new BodySolver(params); return { update(f) { s.update({ world: f.world, image: f.image, t: f.t }); }, sample(t) { return s.sample(t); } }; },
};

// ONLY_PHASES=still,arms-fast,... restricts scoring (e.g. a session where you stopped halfway).
const ONLY = process.env.ONLY_PHASES ? process.env.ONLY_PHASES.split(',') : null;
export function score({ frames, teacher, toVideo, only = ONLY }, makePipe, { offsetMs = 0 } = {}) {
  const pipe = makePipe();
  const acc = {};
  const add = (ph, k, v) => { const a = (acc[ph] ??= {}); const b = (acc.ALL ??= {}); for (const o of [a, b]) { o[k] = (o[k] ?? 0) + v; o[k + 'N'] = (o[k + 'N'] ?? 0) + 1; } };
  let fi = 0, prevW = null, prevG = null;
  const hist = [];
  const t0 = frames[0].t, t1 = frames.at(-1).t;
  for (let t = t0; t <= t1; t += 1000 / 60) {
    // Frames reach the pipeline when the app received them (f.at), ~20-40 ms after capture (f.t).
    while (fi < frames.length && (frames[fi].at ?? frames[fi].t) <= t) pipe.update(frames[fi++]);
    const w = pipe.sample(t);
    const gt = w && teacherAt(teacher, toVideo(t + offsetMs));
    if (!gt) continue;
    const ph = frames[Math.max(0, fi - 1)].phase;
    if (only && !only.includes(ph)) continue;
    const mask = frames[Math.max(0, fi - 1)].mask;
    // Only joints the camera saw at least roughly (teacher sees through occlusion; out-of-frame
    // limbs aren't fair to score): limbs need both ends with MediaPipe visibility > 0.3.
    let la = 0, ln = 0, aa = 0, an = 0, ga = 0, gn = 0;
    for (const [a, b] of LIMBS) {
      if (mask[a] < 0.3 || mask[b] < 0.3) continue;
      const e = angle(nrm(sub(w[b], w[a])), nrm(sub(gt[b], gt[a])));
      la += e; ln++;
      if (a <= 14) { aa += e; an++; } else { ga += e; gn++; }
    }
    if (ln) add(ph, 'limb', la / ln);
    if (an) add(ph, 'arm', aa / an);
    if (gn) add(ph, 'leg', ga / gn);
    // jitter: extra limb travel (°/s) beyond the teacher's own (smoothed) motion over the same tick.
    if (prevW && prevG) {
      let ex = 0, n = 0;
      for (const [a, b] of LIMBS) {
        if (mask[a] < 0.3 || mask[b] < 0.3) continue;
        ex += Math.max(0, angle(nrm(sub(w[b], w[a])), nrm(sub(prevW[b], prevW[a]))) - angle(nrm(sub(gt[b], gt[a])), nrm(sub(prevG[b], prevG[a])))); n++;
      }
      if (n) add(ph, 'jit', 60 * ex / n);
    }
    prevW = w.map((p) => ({ ...p })); prevG = gt;
    hist.push({ ph, w: POPJ.map((jn) => [w[jn].x, w[jn].y, w[jn].z]) });
    const P = centre(w), Q = centre(gt);
    add(ph, 'mpjpe', 1000 * P.reduce((s, p, i) => s + Math.hypot(p[0] - Q[i][0], p[1] - Q[i][1], p[2] - Q[i][2]), 0) / P.length);
    add(ph, 'pa', 1000 * paError(P, Q));
  }
  // Pops: a joint jumping > 5 cm in one tick and > 4x its neighbours' median step (teleport look).
  // Stair: a joint moving > 0.3 m/s on average around a tick but not at all in it (camera-rate steps).
  for (let i = 7; i < hist.length - 7; i++) {
    let pop = 0, mov = 0, stair = 0;
    for (let k = 0; k < POPJ.length; k++) {
      const d = (a, b) => Math.hypot(hist[a].w[k][0] - hist[b].w[k][0], hist[a].w[k][1] - hist[b].w[k][1], hist[a].w[k][2] - hist[b].w[k][2]);
      const st = d(i, i - 1), around = [];
      for (let q = i - 6; q <= i + 6; q++) if (q !== i) around.push(d(q, q - 1));
      around.sort((a, b) => a - b);
      if (st > 0.05 && st > 4 * around[6]) pop++;
      if (d(i + 6, i - 6) / 0.2 > 0.3) { mov++; if (st < 0.001) stair++; }
    }
    add(hist[i].ph, 'pops', pop * 3600);
    if (mov) add(hist[i].ph, 'stair', 100 * stair / mov);
  }
  const res = {};
  for (const [ph, o] of Object.entries(acc)) res[ph] = Object.fromEntries(['limb', 'arm', 'leg', 'mpjpe', 'pa', 'jit', 'pops', 'stair'].map((k) => [k, o[k + 'N'] ? o[k] / o[k + 'N'] : NaN]));
  return res;
}

// ---------- CLI ----------
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  const S = loadSession(file);
  if (!S.teacher) { console.error('no teacher file: run research/server/teacher.py on this session first'); process.exit(1); }
  if (!S.toVideo) { console.error('session has no video timing (vt): record a new session'); process.exit(1); }
  const variants = JSON.parse(process.env.VARIANTS || 'null') ?? { raw: 'raw', filters: 'filters', solver: { interp: 45 } };
  const f = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : '—').padStart(9);
  console.log(`${path.basename(file)}  teacher ${S.teacher.model}`);
  console.log('pipeline'.padEnd(26) + ['limb°', 'arm°', 'leg°', 'MPJPE mm', 'PA mm', 'jit°/s', 'pops/min', 'stair%'].map((h) => h.padStart(9)).join(''));
  const all = {};
  for (const [name, p] of Object.entries(variants)) {
    const r = score(S, p === 'raw' ? PIPES.raw : p === 'filters' ? PIPES.filters : () => PIPES.solver(p));
    all[name] = r;
    console.log(name.padEnd(26) + f(r.ALL.limb) + f(r.ALL.arm) + f(r.ALL.leg) + f(r.ALL.mpjpe, 0) + f(r.ALL.pa, 0) + f(r.ALL.jit) + f(r.ALL.pops, 0) + f(r.ALL.stair, 0));
  }
  if (process.env.PHASES) {
    const phases = Object.keys(Object.values(all)[0]).filter((p) => p !== 'ALL');
    console.log('\nlimb° per phase'.padEnd(27) + phases.map((p) => p.slice(0, 10).padStart(11)).join(''));
    for (const [name, r] of Object.entries(all)) console.log(name.padEnd(26) + phases.map((p) => (Number.isFinite(r[p]?.limb) ? r[p].limb.toFixed(1) : '—').padStart(11)).join(''));
  }
}
