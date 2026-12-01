// Replay bench: runs recorded tracking sessions through avatar pipelines and scores them.
//   node research/tools/bench.mjs [recording.json ...]     (default: every file in research/recordings/)
// Metrics (lower is better unless noted):
//   jitter   °/s   mean bone rotation speed while the user is truly still (raw arms moved < 3 cm in 0.5 s)
//   lag      ms    delay of the avatar's wrists vs the raw camera joints during arm motion
//   glitch   /min  spikes: a bone jumps > 25° in one frame and snaps back within 100 ms
//   slide    cm/s  horizontal ankle speed while standing / squatting / legs hidden
//   legY     cm    ankle height wobble while the legs are hidden
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '../..');
const imp = (f) => import(pathToFileURL(path.join(root, 'src', f)));
const { BodySolver } = await imp('bodysolver.js');
const { LandmarkFilter } = await imp('filters.js');

// ---------- load ----------
function load(file) {
  const j = JSON.parse(fs.readFileSync(file));
  const P = (a) => a.map(([x, y, z, vis]) => ({ x, y, z: z ?? 0, visibility: vis ?? 1 }));
  if (j.frames) { // recorder format
    return j.frames.filter((f) => f.pose).map((f) => ({ t: f.pose.t ?? f.t, phase: f.phase, world: P(f.pose.world), image: P(f.pose.image) }));
  }
  // older guided-test format (already filtered, 40 ms sampling)
  return j.map((f) => ({ t: f.t, phase: f.ph, world: f.w.map(([x, y, z]) => ({ x, y, z, visibility: 1 })),
    image: f.im.map(([x, y, vis]) => ({ x, y, z: 0, visibility: vis })) }))
    .map((f) => { f.world.forEach((p, i) => { p.visibility = f.image[i].visibility; }); return f; });
}

// ---------- pipelines: (frames) -> function(renderTime) -> 33 joints (MP axes) ----------
const PIPES = {
  // What the page did before the solver: source One-Euro + avatar One-Euro (70%, beta 2).
  current: () => {
    const a = new LandmarkFilter(33, 1.5, 0.05), b = new LandmarkFilter(33, 0.61, 2);
    let out = null, lastT = null;
    return { update(f) { const dt = lastT ? (f.t - lastT) / 1000 : 1 / 30; lastT = f.t; out = b.apply(a.apply(f.world, dt), dt); },
      sample() { return out; } };
  },
  solver: (params) => () => {
    const s = new BodySolver(params);
    return { update(f) { s.update({ world: f.world, image: f.image, t: f.t }); }, sample(t) { return s.sample(t); }, s };
  },
};

// ---------- metrics ----------
const SEGS = [[11, 13], [13, 15], [12, 14], [14, 16], [23, 25], [25, 27], [24, 26], [26, 28], [11, 23], [12, 24]];
const dir = (w, a, b) => { const x = w[b].x - w[a].x, y = w[b].y - w[a].y, z = w[b].z - w[a].z, n = Math.hypot(x, y, z) || 1; return [x / n, y / n, z / n]; };
const ang = (d1, d2) => Math.acos(Math.min(1, Math.max(-1, d1[0] * d2[0] + d1[1] * d2[1] + d1[2] * d2[2]))) * 180 / Math.PI;

function run(frames, makePipe) {
  const pipe = makePipe();
  const ticks = [];
  let fi = 0;
  const t0 = frames[0].t, t1 = frames[frames.length - 1].t;
  for (let t = t0; t <= t1; t += 1000 / 60) {
    while (fi < frames.length && frames[fi].t <= t) pipe.update(frames[fi++]);
    const w = pipe.sample(t);
    if (w) ticks.push({ t, phase: frames[Math.max(0, fi - 1)].phase, w, raw: frames[Math.max(0, fi - 1)].world });
  }
  // "Truly still" = the raw arm joints moved < 3 cm over the last 0.5 s (labels alone aren't enough).
  for (let i = 0; i < ticks.length; i++) {
    const j0 = ticks.findIndex((k) => k.t >= ticks[i].t - 500);
    let mv = 0;
    for (const j of [13, 14, 15, 16]) mv = Math.max(mv, Math.hypot(ticks[i].raw[j].x - ticks[j0].raw[j].x, ticks[i].raw[j].y - ticks[j0].raw[j].y));
    ticks[i].still = mv < 0.03;
  }
  const res = {};
  // jitter + glitches. A glitch is a spike: a bone jumps > 25° in one render frame and comes back
  // (within 10° of where it was) in the next 100 ms. Real fast motion doesn't come back that quickly.
  let jit = 0, jn = 0, gl = 0;
  for (let i = 1; i < ticks.length; i++) {
    const dt = (ticks[i].t - ticks[i - 1].t) / 1000;
    let m = 0;
    for (const [a, b] of SEGS) {
      const d0 = dir(ticks[i - 1].w, a, b), d1 = dir(ticks[i].w, a, b), jump = ang(d1, d0);
      m += jump / dt;
      if (jump > 25) for (let j = i + 1; j < Math.min(ticks.length, i + 7); j++) if (ang(dir(ticks[j].w, a, b), d0) < 10) { gl++; break; }
    }
    if (ticks[i].still) { jit += m / SEGS.length; jn++; }
  }
  res.jitter = jn ? jit / jn : NaN;
  res.glitch = gl / ((t1 - t0) / 60000);
  // lag: wrist relative to shoulder, output vs raw, best shift
  const mot = ticks.filter((k) => /^(arms|swing)/.test(k.phase));
  if (mot.length > 60) {
    const sig = (arr) => arr.map((k) => [15, 16].flatMap((j) => { const s = j === 15 ? 11 : 12; return [k.x[j].x - k.x[s].x, k.x[j].y - k.x[s].y]; }));
    const out = sig(mot.map((k) => ({ x: k.w }))), raw = sig(mot.map((k) => ({ x: k.raw })));
    let best = 0, bestErr = Infinity;
    for (let sh = -6; sh <= 18; sh++) { // ticks of 16.7 ms
      let e = 0, n = 0;
      for (let i = Math.max(0, sh); i < out.length && i - sh < raw.length; i++) {
        if (i - sh < 0) continue;
        for (let c = 0; c < 4; c++) { const d = out[i][c] - raw[i - sh][c]; e += d * d; } n++;
      }
      if (n && e / n < bestErr) { bestErr = e / n; best = sh; }
    }
    res.lag = best * 1000 / 60;
  } else res.lag = NaN;
  // feet
  let sl = 0, sn = 0; const ys = [];
  for (let i = 1; i < ticks.length; i++) {
    const ph = ticks[i].phase;
    if (!/^(still|squat|legs-hidden)/.test(ph)) continue;
    const dt = (ticks[i].t - ticks[i - 1].t) / 1000;
    for (const j of [27, 28]) { const a = ticks[i].w[j], b = ticks[i - 1].w[j]; sl += Math.hypot(a.x - b.x, a.z - b.z) / dt * 100; sn++; }
    if (ph === 'legs-hidden') ys.push((ticks[i].w[27].y + ticks[i].w[28].y) / 2);
  }
  res.slide = sn ? sl / sn : NaN;
  if (ys.length > 5) { const m = ys.reduce((a, b) => a + b) / ys.length; res.legY = Math.sqrt(ys.reduce((a, b) => a + (b - m) ** 2, 0) / ys.length) * 100; } else res.legY = NaN;
  // accuracy: distance to the raw camera joint (both hip-centred) when the camera saw it clearly.
  // Some error is expected (raw is noisy); a big rise means the solver drifts from the real pose.
  for (const [k, js] of [['wristErr', [15, 16]], ['elbowErr', [13, 14]]]) {
    let e = 0, n = 0;
    for (const tk of ticks) for (const j of js) if ((tk.raw[j].visibility ?? 1) > 0.7) { e += Math.hypot(tk.w[j].x - tk.raw[j].x, tk.w[j].y - tk.raw[j].y, tk.w[j].z - tk.raw[j].z); n++; }
    res[k] = n ? 100 * e / n : NaN;
  }
  if (pipe.s) res.stats = pipe.s.stats;
  return res;
}

// ---------- main ----------
const files = process.argv.slice(2).filter((a) => a.endsWith('.json'));
const dir0 = path.join(root, 'research', 'recordings');
const list = files.length ? files : (fs.existsSync(dir0) ? fs.readdirSync(dir0).filter((f) => f.endsWith('.json')).map((f) => path.join(dir0, f)) : []);
const variants = JSON.parse(process.env.VARIANTS || 'null') ?? { current: null, solver: {} };
for (const file of list) {
  const frames = load(file);
  console.log(`\n${path.basename(file)}  (${frames.length} frames, ${((frames.at(-1).t - frames[0].t) / 1000).toFixed(0)} s)`);
  console.log('pipeline'.padEnd(22) + ['jitter°/s', 'lag ms', 'glitch/min', 'slide cm/s', 'legY cm', 'wrist cm', 'elbow cm'].map((h) => h.padStart(11)).join(''));
  for (const [name, params] of Object.entries(variants)) {
    const r = run(frames, name === 'current' ? PIPES.current : PIPES.solver(params));
    const f = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : '—').padStart(11);
    console.log(name.padEnd(22) + f(r.jitter) + f(r.lag, 0) + f(r.glitch) + f(r.slide) + f(r.legY) + f(r.wristErr) + f(r.elbowErr) + (r.stats ? '   ' + JSON.stringify(r.stats) : ''));
  }
}
