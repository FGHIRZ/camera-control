// Hand bench: replays the recorded MediaPipe hands through the live hand pipeline (src/handstate.js:
// re-acquire gate, physics checks, motion model, lost-hand fallback) at 60 Hz render ticks and
// scores what the avatar would receive. Only while the body sees that wrist (visibility > 0.5).
//   node research/tools/handgt.mjs research/recordings/<session>.json      ONLY_PHASES=...  TEACHER=exmr (curl reference)
//   VARIANTS='{"old":{"mode":"filter"},"new":{},"slower":{"motion":{"rotSlow":0.2}}}'
// Naturalness (lower is better):
//   track°   palm angle vs the latest raw MediaPipe hand (<= 50 ms old): lag + over-smoothing
//   curl°    finger flexion vs the teacher's (ExMR) when it exists: are the fingers right
//   pops/min palm turning > 10° in one 60 Hz tick (600°/s+) or a fingertip moving > 2 cm in the palm
//   shake    mean change of palm turn speed between ticks (°/s): jitter / stutter
//   flips/min the palm turned > 100° within 0.25 s (back/palm swap)
//   fjit     fingertip jitter in the palm: mean second difference per tick (mm)
//   lost%    ticks showing a held or relaxed hand (no fresh measurement)
//   palm°    vs the teacher's palm (offset-corrected; teachers are weak on wrists: indicative only)
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { loadSession } from './gt.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '../..');
const url = (f) => pathToFileURL(path.join(root, 'src', f)).href;
let clock = 0;
Object.defineProperty(globalThis, 'performance', { value: { now: () => clock }, configurable: true });
const tmp = null; if (false) path.join(root, 'tools', `.hands-node-${process.pid}.mjs`);
if (false) fs.writeFileSync(tmp, fs.readFileSync(path.join(root, 'src/hands.js'), 'utf8')
  .replace(/import \{[^}]*\} from '@mediapipe\/tasks-vision';/, 'const FilesetResolver = null, HandLandmarker = null;')
  .replace(/from '\.\/(\w+\.js)'/g, (_, f) => `from '${url(f)}'`));
const { HandState } = await import(url('handstate.js'));
const { HandMotion } = await import(url('handmotion.js'));
const { palmFrame } = await import(url('handphysics.js'));
const { LandmarkFilter } = await import(url('filters.js'));

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const len = (a) => Math.hypot(a.x, a.y, a.z);
const norm = (a) => { const l = len(a) || 1; return { x: a.x / l, y: a.y / l, z: a.z / l }; };
const DEG = 180 / Math.PI;
// Rotation angle between two orthonormal frames (columns normal, fwd, across).
function frameAngle(A, B) {
  const tr = dot(A.normal, B.normal) + dot(A.fwd, B.fwd) + dot(A.across, B.across);
  return Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2))) * DEG;
}
// Flexion of each finger joint: angle between consecutive segments (0 = straight).
const CHAINS = [[0, 5, 6, 7, 8], [0, 9, 10, 11, 12], [0, 13, 14, 15, 16], [0, 17, 18, 19, 20]];
function curls(w) {
  const out = [];
  for (const c of CHAINS) for (let k = 1; k < 4; k++) {
    const a = norm(sub(w[c[k]], w[c[k - 1]])), b = norm(sub(w[c[k + 1]], w[c[k]]));
    out.push(Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) * DEG);
  }
  return out;
}
const pt = (a) => a.map(([x, y, z]) => ({ x, y, z }));
// The teacher's palm frame is built from SMPL-X joints, which sit differently in the hand from
// MediaPipe's (wrist and knuckles inside the palm): a constant ~20° tilt that isn't tracking error.
// OFFSET[side][r][c] = MediaPipe palm axis r · teacher palm axis c, averaged over raw MediaPipe hands
// (fitted on s1 vs ExMR with CALIB=1, nearest rotation; checked on s2). Applied to the teacher frame.
const OFFSET = JSON.parse(process.env.PALM_OFFSET || 'null') ?? null;
const ax = (F) => [F.normal, F.fwd, F.across];
const comb = (vs, c) => vs.reduce((s, v, i) => ({ x: s.x + v.x * c[i], y: s.y + v.y * c[i], z: s.z + v.z * c[i] }), { x: 0, y: 0, z: 0 });
// MediaPipe-equivalent palm frame from the teacher's: axis r = sum_c R[r][c] * teacher axis c.
const corrected = (B, side) => { const R = OFFSET?.[side]; if (!R) return B; const b = ax(B); const [normal, fwd, across] = R.map((row) => comb(b, row)); return { normal, fwd, across }; };
// Nearest rotation to a 3x3 matrix (polar decomposition by iteration).
function nearestRot(M) {
  let R = M.map((r) => r.slice());
  for (let it = 0; it < 30; it++) {
    const [[a, b, c], [d, e, f], [g, h, i]] = R;
    const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    const invT = [[(e * i - f * h) / det, -(d * i - f * g) / det, (d * h - e * g) / det],
      [-(b * i - c * h) / det, (a * i - c * g) / det, -(a * h - b * g) / det],
      [(b * f - c * e) / det, -(a * f - c * d) / det, (a * e - b * d) / det]];
    R = R.map((r, x) => r.map((v, y) => (v + invT[x][y]) / 2));
  }
  return R.map((r) => r.map((v) => +v.toFixed(4)));
}

const METRICS = ['track', 'curl', 'pops', 'flips', 'shake', 'fjit', 'lost', 'palm'];
export function scoreHands(file, { teacher = 'exmr', hsParams = {}, only = null } = {}) {
  const stem = file.replace(/\.json$/, '');
  const tfile = `${stem}.teacher-${teacher}.json`;
  const T = fs.existsSync(tfile) ? JSON.parse(fs.readFileSync(tfile)) : null;
  const S = loadSession(file);
  const j = JSON.parse(fs.readFileSync(file));
  const P = (a) => a.map(([x, y, z, vis]) => ({ x, y, z: z ?? 0, visibility: vis ?? 1 }));
  const H = (h) => h && { world: P(h.world), image: P(h.image) };
  const ev = j.frames.map((f) => ({ t: f.t, phase: f.phase, pose: f.pose && { world: P(f.pose.world), image: P(f.pose.image) },
    hands: f.hands && { left: H(f.hands.left), right: H(f.hands.right) } }));
  const hs = new HandState();
  const { filter, motion, ...rest } = hsParams;
  if (motion) hs.motion = new HandMotion(motion); // filter: [minCutoff, beta] of the per-hand One-Euro
  Object.assign(hs, rest);
  if (filter) hs.filters = { left: new LandmarkFilter(21, ...filter), right: new LandmarkFilter(21, ...filter) };
  const TF = T?.frames ?? null;
  const tAt = (vt) => { let lo = 0, hi = TF.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (TF[m].vt <= vt) lo = m; else hi = m; } return Math.abs(TF[hi].vt - vt) < Math.abs(TF[lo].vt - vt) ? TF[hi] : TF[lo]; };
  const acc = {}, add = (ph, k, v) => { for (const o of [(acc[ph] ??= {}), (acc.ALL ??= {})]) { o[k] = (o[k] ?? 0) + v; o[k + 'N'] = (o[k + 'N'] ?? 0) + 1; } };
  let k = 0, body = null, raw = null, phase = ev[0].phase;
  const prev = {}, lastRaw = { left: null, right: null };
  for (clock = ev[0].t; clock <= ev.at(-1).t; clock += 1000 / 60) {
    while (k < ev.length && ev[k].t <= clock) {
      const e = ev[k++]; phase = e.phase;
      if (e.pose) body = { world: e.pose.world, image: e.pose.image, raw: e.pose };
      if (e.hands) { raw = e.hands; for (const sd of ['left', 'right']) if (e.hands[sd]) lastRaw[sd] = { t: e.t, w: e.hands[sd].world }; }
    }
    const out = hs.update(raw, 1 / 60, body);
    if (!body || (only && !only.includes(phase))) continue;
    const vt = S.toVideo(clock);
    const tf = TF && vt > TF[0].vt && vt < TF.at(-1).vt ? tAt(vt) : null;
    for (const side of ['left', 'right']) {
      const wi = side === 'left' ? 15 : 16;
      if ((body.world[wi].visibility ?? 1) < 0.5) { prev[side] = null; continue; }
      const o = out[side];
      const live = o && !o.stale;
      add(phase, 'lost', live ? 0 : 100);
      if (!o) { prev[side] = null; continue; }
      const A = palmFrame(o.world, side);
      const lr = lastRaw[side];
      if (lr && clock - lr.t <= 50) add(phase, 'track', frameAngle(A, palmFrame(lr.w, side)));
      if (tf?.hands?.[side]) {
        const tw = pt(tf.hands[side]);
        add(phase, 'palm', frameAngle(A, corrected(palmFrame(tw, side), side)));
        const ca = curls(o.world), cb = curls(tw);
        add(phase, 'curl', ca.reduce((s, x, i) => s + Math.abs(x - cb[i]), 0) / ca.length);
      }
      // shape in the palm frame (fingertips), for finger pops
      const tips = [4, 8, 12, 16, 20].map((i) => { const d = sub(o.world[i], o.world[0]); return { x: dot(d, A.fwd), y: dot(d, A.across), z: dot(d, A.normal) }; });
      if (prev[side]) {
        const turn = frameAngle(A, prev[side].A), speed = turn * 60;
        const tipJump = Math.max(...tips.map((p, i) => len(sub(p, prev[side].tips[i]))));
        add(phase, 'pops', turn > 10 || tipJump > 0.02 ? 3600 : 0); // per tick -> per minute at 60 Hz
        if (prev[side].speed !== undefined) add(phase, 'shake', Math.abs(speed - prev[side].speed));
        // finger jitter: fingertip acceleration in the palm (second difference, mm per tick)
        if (prev[side].tips0) add(phase, 'fjit', 1000 * tips.reduce((s, p, i) => s + len(sub(sub(p, prev[side].tips[i]), sub(prev[side].tips[i], prev[side].tips0[i]))), 0) / tips.length);
        // flips: the palm turned > 100° within 0.25 s (a back/palm swap; real 180° roll takes longer)
        const hist = [...(prev[side].hist ?? []).filter((x) => clock - x.t <= 250), { t: clock, A }];
        let flip = 0;
        if (clock - (prev[side].lastFlip ?? -1e9) > 500 && frameAngle(A, hist[0].A) > 100) {
          flip = 3600; prev[side].lastFlip = clock;
          if (process.env.FLIPLOG) console.log(`flip ${side} t=${((clock - ev[0].t) / 1000).toFixed(2)} ${phase} stale=${o.stale} relax=${(o.relax ?? 0).toFixed(2)} sinceLive=${((clock - (prev[side].liveT ?? 0)) / 1000).toFixed(2)} sinceLost=${((clock - (prev[side].lostT ?? 0)) / 1000).toFixed(2)}`);
        }
        add(phase, 'flips', flip);
        const liveT = live ? clock : prev[side].liveT, lostT = live && !prev[side].wasLive ? clock : prev[side].lostT;
        prev[side] = { A, tips, speed, tips0: prev[side].tips, hist, lastFlip: prev[side].lastFlip, liveT, lostT, wasLive: live };
      } else prev[side] = { A, tips };
    }
  }
  const res = {};
  for (const [ph, o] of Object.entries(acc)) res[ph] = Object.fromEntries(METRICS.map((m) => [m, o[m + 'N'] ? o[m] / o[m + 'N'] : NaN]));
  return res;
}

export function calibrate(file, teacher = 'exmr', only = null) {
  const T = JSON.parse(fs.readFileSync(file.replace(/\.json$/, `.teacher-${teacher}.json`))), S = loadSession(file), j = JSON.parse(fs.readFileSync(file));
  const out = {};
  for (const side of ['left', 'right']) {
    const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (const f of j.frames) {
      const h = f.hands?.[side]; if (!h || (only && !only.includes(f.phase))) continue;
      const vt = S.toVideo(f.t), tf = T.frames.reduce((b, x) => (Math.abs(x.vt - vt) < Math.abs(b.vt - vt) ? x : b));
      if (!tf.hands?.[side]) continue;
      const a = ax(palmFrame(pt(h.world), side)), b = ax(palmFrame(pt(tf.hands[side]), side));
      for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) M[r][c] += dot(a[r], b[c]);
    }
    out[side] = nearestRot(M);
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href && process.env.CALIB) {
  console.log(JSON.stringify(calibrate(process.argv[2], process.env.TEACHER ?? 'exmr', process.env.ONLY_PHASES?.split(',') ?? null)));
} else if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2], teacher = process.env.TEACHER ?? 'exmr';
  const only = process.env.ONLY_PHASES?.split(',') ?? null;
  const variants = JSON.parse(process.env.VARIANTS || 'null') ?? { live: JSON.parse(process.env.HANDSTATE || '{}') };
  const f = (x) => (Number.isFinite(x) ? x.toFixed(1) : '—').padStart(9);
  console.log(`${path.basename(file)}  hands vs ${teacher}`);
  const H = ['track°', 'curl°', 'pops/min', 'flips/min', 'shake', 'fjit mm', 'lost%', 'palm°'];
  const row = (o) => METRICS.map((m) => f(o?.[m])).join('');
  console.log('pipeline'.padEnd(20) + H.map((h) => h.padStart(9)).join(''));
  const all = {};
  for (const [name, p] of Object.entries(variants)) {
    const r = all[name] = scoreHands(file, { teacher, hsParams: p, only });
    console.log(name.padEnd(20) + row(r.ALL));
  }
  if (process.env.PHASES) {
    for (const [name, r] of Object.entries(all)) {
      console.log(`
${name} per phase`.padEnd(21) + H.map((h) => h.padStart(9)).join(''));
      for (const [ph, o] of Object.entries(r)) if (ph !== 'ALL') console.log(ph.padEnd(20) + row(o));
    }
  }
}
