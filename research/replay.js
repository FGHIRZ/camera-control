// Replay viewer: plays a recorded tracking session (recordings/*.json) through several avatar
// pipelines side by side, so a change can be *seen*, not just scored. Same pipelines as
// research/tools/bench.mjs. Everything is precomputed at 60 Hz, so scrubbing is instant.
// URL: replay.html?rec=<file>&p=solver,raw&t=42.5   (copy with the "Copy link" button)
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Character } from '../src/character.js';
import { BodySolver, SOLVER_TUNING } from '../src/bodysolver.js';
import { LandmarkFilter } from '../src/filters.js';
import { HandState } from '../src/handstate.js';

const $ = (s) => document.querySelector(s);
const TICK = 1000 / 60;
const COLORS = ['#ff8a3d', '#5ee8ff', '#a2ff5c', '#ff5dd6'];
const PHASE_COLORS = { move: '#2a3344', still: '#30475e', 'arms-fast': '#7a3b2e', 'arms-slow': '#6b5a2e', reach: '#2e6b4f', 'turn-side': '#2e4f7a',
  'turn-back': '#4a2e7a', squat: '#6b2e5a', 'legs-hidden': '#2e6b6b', step: '#5a6b2e', hands: '#7a2e3b', 'still-end': '#30475e' };

// ---------- pipelines (frames -> 33 joints, MediaPipe axes) ----------
const PIPES = {
  solver: { label: 'Current solver', params: { interp: 0 } },
  'old-solver': { label: 'Solver before teacher tuning (+ old hand smoothing)', hands: 'old', params: { interp: 45, armIK: true, fixTorso: true, legOn: 0.65, legOff: 0.45, footLock: true, legByKnee: false, beta: 1.5, dCutoff: 1.2, holdDecay: 1.2, hipInset: 0, thighMinSplay: null, outTau: 0 } },
  'no-blend': { label: 'Solver without motion blending', params: { interp: 0 } },
  filters: { label: 'Before the solver (2 filters)', filters: true },
  raw: { label: 'Raw MediaPipe', raw: true },
  teacher: { label: 'Teacher: InstantHMR', teacher: '' },
  'teacher-gvhmr': { label: 'Teacher: GVHMR (RGB MoCap)', teacher: '-gvhmr' },
  'teacher-exmr': { label: 'Teacher: ExMR (RGB MoCap)', teacher: '-exmr' },
  'teacher-consensus': { label: 'Teacher: GVHMR+ExMR consensus', teacher: '-consensus' },
  'teacher-gvhmr-clip': { label: 'Teacher: GVHMR (10 s test clip)', teacher: '-gvhmr-clip' },
  'teacher-exmr-clip': { label: 'Teacher: ExMR (10 s test clip)', teacher: '-exmr-clip' },
  // open-body-tracker run offline on this session's video (server/obt_offline.py), same timing.
  'obt-raw': { label: 'open-body-tracker v0.4 (raw)', raw: true, alt: '.obt-v0.4.0' },
  'obt-solver': { label: 'open-body-tracker v0.4 + solver', params: { interp: 0 }, alt: '.obt-v0.4.0' },
  'obts-raw': { label: 'open-body-tracker v0.5 small (raw)', raw: true, alt: '.obt-v0.5.0-small' },
};
function makePipe(id) {
  const P = PIPES[id];
  if (P.raw) { let last = null; return { update(f) { last = f.world; }, sample() { return last; } }; }
  if (P.teacher !== undefined) {
    // Offline reference (server/teacher.py): interpolated at the webm time of this render tick.
    let held = null;
    return { update() {}, sample(t) {
      const T = state.teachers?.[P.teacher], vt = state.toVideo?.(t);
      if (!T || vt === undefined) return held;
      const F = T.frames; let lo = 0, hi = F.length - 1;
      if (vt <= F[0].vt || vt >= F[hi].vt) return held;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (F[m].vt <= vt) lo = m; else hi = m; }
      const A = F[lo].world, B = F[hi].world; if (!A || !B) return held;
      const u = (vt - F[lo].vt) / (F[hi].vt - F[lo].vt);
      held = A.map((a, i) => ({ x: a[0] + (B[i][0] - a[0]) * u, y: a[1] + (B[i][1] - a[1]) * u, z: a[2] + (B[i][2] - a[2]) * u }));
      return held;
    } };
  }
  if (P.filters) {
    const a = new LandmarkFilter(33, 1.5, 0.05), b = new LandmarkFilter(33, 0.61, 2);
    let out = null, lt = null;
    return { update(f) { const dt = lt ? (f.t - lt) / 1000 : 1 / 30; lt = f.t; out = b.apply(a.apply(f.world, dt), dt); }, sample() { return out; } };
  }
  // "Current" solvers use the live app's per-model tuning (MediaPipe recordings vs obt copies).
  const tuned = P.params.interp === 0 ? SOLVER_TUNING[P.alt?.includes('obt') || state.source?.startsWith('obt') ? 'obt' : 'mediapipe'] : {};
  const s = new BodySolver({ ...tuned, ...P.params });
  return { update(f) { s.update({ world: f.world, image: f.image, t: f.t }); }, sample(t) { return s.sample(t); } };
}

// ---------- state ----------
const state = { frames: [], ticks: 0, t0: 0, phases: [], panels: [], out: {}, raw: null, snaps: {}, speed: {}, cur: 0, playing: false };
const params = new URLSearchParams(location.search);

// ---------- loading ----------
async function listRecordings() {
  const html = await (await fetch('recordings/')).text();
  // Teacher files aren't recordings; model-swapped copies (.obt-…) are, but list real sessions first.
  const all = [...html.matchAll(/href="([^"]+\.json)"/g)].map((m) => decodeURIComponent(m[1])).filter((n) => !/\.teacher(-[\w-]+)?\.json$/.test(n));
  const base = all.filter((n) => !n.includes('.obt-')).sort().reverse(), copies = all.filter((n) => n.includes('.obt-')).sort().reverse();
  return [...base, ...copies];
}
async function loadRecording(name) {
  state.name = name; state.alt = {};
  $('#loading').style.display = 'grid'; $('#loading').textContent = `Loading ${name}…`;
  const j = await (await fetch('recordings/' + encodeURIComponent(name))).json();
  state.source = j.source;
  const Pt = (a) => a.map(([x, y, z, v]) => ({ x, y, z: z ?? 0, visibility: v ?? 1 }));
  state.frames = j.frames
    ? j.frames.filter((f) => f.pose).map((f) => ({ t: f.pose.t ?? f.t, vt: f.pose.vt ?? null, phase: f.phase, world: Pt(f.pose.world), image: Pt(f.pose.image) }))
    : j.map((f) => ({ t: f.t, phase: f.ph, world: f.w.map(([x, y, z]) => ({ x, y, z, visibility: 1 })), image: f.im.map(([x, y, v]) => ({ x, y, z: 0, visibility: v })) }));
  state.t0 = state.frames[0].t;
  state.ticks = Math.floor((state.frames.at(-1).t - state.t0) / TICK);
  // raw frame + phase per tick
  state.raw = new Array(state.ticks); state.phaseAt = new Array(state.ticks); state.vtAt = new Float64Array(state.ticks).fill(NaN);
  let k = 0;
  for (let i = 0; i < state.ticks; i++) {
    const t = state.t0 + i * TICK;
    while (k + 1 < state.frames.length && state.frames[k + 1].t <= t) k++;
    state.raw[i] = state.frames[k].world; state.phaseAt[i] = state.frames[k].phase;
    if (state.frames[k].vt !== null && j.vt0 !== null && j.vt0 !== undefined) state.vtAt[i] = state.frames[k].vt - j.vt0;
  }
  // Recorded MediaPipe hands (what the live app uses with any body model), latest per tick.
  state.handsAt = new Array(state.ticks).fill(null);
  if (j.frames) {
    const hf = j.frames.filter((f) => f.hands);
    let h = 0, cur = null;
    for (let i = 0; i < state.ticks; i++) {
      const t = state.t0 + i * TICK;
      while (h < hf.length && hf[h].t <= t) { cur = hf[h].hands; h++; }
      state.handsAt[i] = cur;
    }
    // The live hand pipeline (src/handstate.js) run over the session, as the app would have shown it:
    // 'live' = current motion model, 'old' = the per-point filter it replaced.
    const P3 = (a) => a.map((q) => (Array.isArray(q) ? { x: q[0], y: q[1], z: q[2] ?? 0, visibility: q[3] ?? 1 } : q));
    const runHands = (mode) => {
      const hs = new HandState(); hs.mode = mode;
      const out = new Array(state.ticks).fill(null);
      let fi = 0, body = null, last = null;
      const ev = j.frames;
      for (let i = 0; i < state.ticks; i++) {
        const t = state.t0 + i * TICK;
        let raw = last;
        while (fi < ev.length && ev[fi].t <= t) {
          const e = ev[fi++];
          if (e.pose) { const b = { world: P3(e.pose.world), image: P3(e.pose.image) }; body = { ...b, raw: b }; }
          if (e.hands) raw = last = Object.fromEntries(['left', 'right'].map((sd) => [sd, e.hands[sd] ? { world: P3(e.hands[sd].world), image: P3(e.hands[sd].image) } : undefined]));
        }
        const o = hs.update(raw, TICK / 1000, body, t);
        out[i] = { left: o.left && { world: o.left.world.map((p) => ({ ...p })) }, right: o.right && { world: o.right.world.map((p) => ({ ...p })) } };
      }
      return out;
    };
    state.handsLive = runHands('motion');
    state.handsOld = runHands('filter');
  }
  state.phases = [];
  for (let i = 0; i < state.ticks; i++) if (!state.phases.length || state.phases.at(-1).name !== state.phaseAt[i]) state.phases.push({ name: state.phaseAt[i], a: i, b: i }); else state.phases.at(-1).b = i;
  state.out = {}; state.snaps = {}; state.speed = {};
  // Teacher (pseudo ground truth) if server/teacher.py was run on this session; time mapping
  // performance-time (ms) -> webm time (s) is a least-squares line through the pose frames.
  state.teacher = null; state.teachers = {}; state.toVideo = null;
  const pts = state.frames.filter((f) => f.vt !== null).map((f) => [f.t, f.vt - (j.vt0 ?? 0)]);
  if (pts.length > 10) {
    const n = pts.length, mx = pts.reduce((a, p) => a + p[0], 0) / n, my = pts.reduce((a, p) => a + p[1], 0) / n;
    const a = pts.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / pts.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
    state.toVideo = (t) => my + a * (t - mx);
    // Every reference made for this session: server/teacher.py (InstantHMR) and server/rgbmocap_teacher.py.
    const stem = name.includes('.obt-') ? name.split('.obt-')[0] : name.replace(/\.json$/, '');
    state.teachers = {};
    for (const suffix of ['', '-gvhmr', '-exmr', '-consensus', '-gvhmr-clip', '-exmr-clip']) {
      const r = await fetch('recordings/' + encodeURIComponent(`${stem}.teacher${suffix}.json`));
      if (r.ok) state.teachers[suffix] = await r.json();
    }
    state.teacher = state.teachers[''] ?? null;
  }
  // Webcam video recorded with the session (if any).
  const vid = $('#vid');
  if (state.videoURL) { URL.revokeObjectURL(state.videoURL); state.videoURL = null; }
  vid.removeAttribute('src'); $('#vidWrap').classList.remove('on');
  if (j.video) {
    $('#loading').textContent = 'Loading webcam video…';
    const r = await fetch('recordings/' + encodeURIComponent(j.video));
    if (r.ok) {
      state.videoURL = URL.createObjectURL(await r.blob());
      vid.src = state.videoURL;
      await new Promise((res) => { vid.onloadedmetadata = res; vid.onerror = res; });
      $('#vidWrap').classList.add('on');
    }
  }
  resize();
}

// Companion file of this session made by another model (e.g. '.obt-v0.4.0'), or null.
async function loadAlt(suffix) {
  state.alt ??= {};
  if (suffix in state.alt) return state.alt[suffix];
  const base = state.name.split('.obt-')[0].replace(/\.json$/, '');
  const r = await fetch('recordings/' + encodeURIComponent(base + suffix + '.json'));
  if (!r.ok) return (state.alt[suffix] = null);
  const j = await r.json();
  const Pt = (a) => a.map(([x, y, z, v]) => ({ x, y, z: z ?? 0, visibility: v ?? 1 }));
  return (state.alt[suffix] = j.frames.filter((f) => f.pose).map((f) => ({ t: f.pose.t ?? f.t, world: Pt(f.pose.world), image: Pt(f.pose.image) })));
}

// Run one pipeline over the whole recording (in chunks, so the page stays responsive).
async function compute(id) {
  if (state.out[id]) return;
  if (PIPES[id].teacher !== undefined && !state.teachers?.[PIPES[id].teacher]) { state.out[id] = new Array(state.ticks).fill(null); state.snaps[id] = []; state.speed[id] = new Float32Array(state.ticks); return; }
  // Pipelines on another model's copy of this session read that copy's frames (same timestamps).
  let frames = state.frames;
  if (PIPES[id].alt) {
    frames = await loadAlt(PIPES[id].alt);
    if (!frames) { state.out[id] = new Array(state.ticks).fill(null); state.snaps[id] = []; state.speed[id] = new Float32Array(state.ticks); return; }
  }
  const pipe = makePipe(id), out = new Array(state.ticks);
  let k = 0;
  for (let i = 0; i < state.ticks; i++) {
    const t = state.t0 + i * TICK;
    while (k < frames.length && frames[k].t <= t) pipe.update(frames[k++]);
    const w = pipe.sample(t);
    out[i] = w ? w.map((p) => ({ x: p.x, y: p.y, z: p.z })) : (out[i - 1] ?? null);
    if (i % 600 === 0) { $('#loading').textContent = `Computing "${PIPES[id].label}" ${Math.round(100 * i / state.ticks)}%`; await new Promise((r) => setTimeout(r)); }
  }
  state.out[id] = out;
  // Snaps (same rule as research/tools/trackdiag.mjs) + wrist speed for the timeline.
  const J = [13, 14, 15, 16, 25, 26, 27, 28], snaps = [], speed = new Float32Array(state.ticks);
  const disp = (a, b, j) => (out[a] && out[b] ? Math.hypot(out[a][j].x - out[b][j].x, out[a][j].y - out[b][j].y, out[a][j].z - out[b][j].z) : 0);
  // Wrist speed over 1/6 s (per-tick speed of a stepped signal is unreadable).
  for (let i = 10; i < state.ticks; i++) speed[i] = Math.max(disp(i, i - 10, 15), disp(i, i - 10, 16)) * 6;
  for (let i = 7; i < state.ticks - 7; i++) for (const j of J) {
    const s = disp(i, i - 1, j); if (s <= 0.05) continue;
    const around = []; for (let q = i - 6; q <= i + 6; q++) if (q !== i) around.push(disp(q, q - 1, j));
    around.sort((a, b) => a - b);
    if (s > 4 * around[6]) { snaps.push(i); break; }
  }
  state.snaps[id] = snaps; state.speed[id] = speed;
}

// ---------- 3D ----------
const canvas = $('#c');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setScissorTest(true);
const camera = new THREE.PerspectiveCamera(35, 1, 0.05, 50);
camera.position.set(0, 1.25, 3.6);
const controls = new OrbitControls(camera, canvas);
controls.target.set(0, 1.0, 0); controls.update();
// Preset views. Side matters: from the front, "arm toward the camera" and "arm raised" look alike.
const VIEWS = { front: [0, 1.25, 3.6], side: [3.6, 1.25, 0], top: [0, 4.2, 0.6] };
function setView(v) { camera.position.set(...(VIEWS[v] ?? VIEWS.front)); controls.target.set(0, 1.0, 0); controls.update(); }
document.querySelector('#view').addEventListener('change', (e) => setView(e.target.value));

function makeScene() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0d1118);
  scene.add(new THREE.HemisphereLight(0xbfd8ff, 0x20242c, 1.1));
  const d = new THREE.DirectionalLight(0xffffff, 1.6); d.position.set(2, 4, 3); scene.add(d);
  const grid = new THREE.GridHelper(6, 12, 0x31405a, 0x1d2533); scene.add(grid);
  const hero = new Character();
  scene.add(hero.root);
  // Raw MediaPipe ghost: thin lines between the raw joints (hip-centred, placed like the avatar).
  const EDGES = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28], [0, 11], [0, 12]];
  const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(EDGES.length * 6), 3));
  const ghost = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.55, depthTest: false }));
  ghost.renderOrder = 10; scene.add(ghost);
  return { scene, hero, ghost, EDGES };
}

// Hands for a panel at tick i: a teacher's own fingers (GVHMR HandFlow / ExMR / InstantHMR), else the
// recorded MediaPipe hands. 21 points per hand in camera axes (only directions matter to the avatar).
function handsFor(panel, i) {
  const P = PIPES[panel.id], toObj = (a) => a && a.length === 21 ? { world: a.map(([x, y, z]) => ({ x, y, z })) } : null;
  if (P.teacher !== undefined) {
    const T = state.teachers?.[P.teacher], vt = state.toVideo?.(state.t0 + i * TICK);
    if (!T || vt === undefined) return null;
    const F = T.frames; let lo = 0, hi = F.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (F[m].vt <= vt) lo = m; else hi = m; }
    const f = Math.abs(F[hi].vt - vt) < Math.abs(F[lo].vt - vt) ? F[hi] : F[lo];
    const h = f?.hands;
    return h && (h.left || h.right) ? { left: toObj(h.left), right: toObj(h.right) } : null;
  }
  if (!P.raw) { const h = (P.hands === 'old' ? state.handsOld : state.handsLive)?.[i]; if (h) return h; }
  const h = state.handsAt?.[i];
  return h ? { left: toObj(h.left?.world), right: toObj(h.right?.world) } : null;
}

function poseAvatar(panel, i, settle) {
  const out = state.out[panel.id]?.[i];
  if (!out) return;
  const pose = { world: out.map((p) => ({ ...p, visibility: 1 })) };
  const s = { speed: 0, moveY: 0, grounded: true, crouch: false, block: false, cast: false, castCharge: 0, attack: false, shout: false,
    pose, hands: handsFor(panel, i), mirror: true, roomOffset: null, lean: { x: 0, y: 0 } };
  panel.hero.trackWeight = 1;
  for (let n = 0; n < (settle ? 12 : 1); n++) panel.hero.update(1 / 60, s);
  // Ghost: raw joints, aligned to the avatar's hips (the avatar root sits at the floor; hips at ~0.98 m).
  const raw = state.raw[i], pos = panel.ghost.geometry.attributes.position;
  const hip = { x: (raw[23].x + raw[24].x) / 2, y: (raw[23].y + raw[24].y) / 2, z: (raw[23].z + raw[24].z) / 2 };
  panel.hero.hips.updateWorldMatrix(true, false);
  const hy = new THREE.Vector3().setFromMatrixPosition(panel.hero.hips.matrixWorld).y;
  panel.EDGES.forEach(([a, b], e) => {
    for (const [k, j] of [[0, a], [1, b]]) pos.setXYZ(e * 2 + k, raw[j].x - hip.x, hy - (raw[j].y - hip.y), -(raw[j].z - hip.z));
  });
  pos.needsUpdate = true;
  panel.ghost.visible = $('#ghost').checked;
}

// ---------- panels ----------
function setPanels(ids) {
  state.panels.forEach((p) => p.hero.root.removeFromParent());
  state.panels = ids.map((id) => ({ id, ...makeScene() }));
  $('#pipes').innerHTML = state.panels.map((p, k) =>
    `<label style="color:${COLORS[k]}">${k + 1}<select data-k="${k}">${Object.entries(PIPES).map(([id, P]) => `<option value="${id}" ${id === p.id ? 'selected' : ''}>${P.label}</option>`).join('')}</select>${state.panels.length > 1 ? `<button data-rm="${k}" title="Remove panel">×</button>` : ''}</label>`).join(' ');
  $('#labels').style.gridTemplateColumns = `repeat(${ids.length}, 1fr)`;
  resize();
}
$('#pipes').addEventListener('change', async (e) => {
  const k = +e.target.dataset.k; if (Number.isNaN(k)) return;
  const ids = state.panels.map((p) => p.id); ids[k] = e.target.value;
  await ensureComputed(ids); setPanels(ids); show(state.cur, true);
});
$('#pipes').addEventListener('click', (e) => {
  if (e.target.dataset.rm === undefined) return;
  const ids = state.panels.map((p) => p.id); ids.splice(+e.target.dataset.rm, 1); setPanels(ids); show(state.cur, true);
});
$('#addPanel').addEventListener('click', async () => {
  const ids = state.panels.map((p) => p.id); if (ids.length >= 4) return;
  ids.push(Object.keys(PIPES).find((id) => !ids.includes(id)) ?? 'raw');
  await ensureComputed(ids); setPanels(ids); show(state.cur, true);
});
async function ensureComputed(ids) {
  $('#loading').style.display = 'grid';
  for (const id of ids) await compute(id);
  $('#loading').style.display = 'none';
}

// ---------- timeline ----------
const tl = $('#tl'), tctx = tl.getContext('2d');
function drawTimeline() {
  const W = tl.clientWidth * devicePixelRatio, H = tl.clientHeight * devicePixelRatio;
  if (tl.width !== W || tl.height !== H) { tl.width = W; tl.height = H; }
  tctx.clearRect(0, 0, W, H);
  if (!state.ticks) return;
  const x = (i) => (i / state.ticks) * W, bandH = 18 * devicePixelRatio;
  tctx.font = `${10 * devicePixelRatio}px JetBrains Mono, monospace`; tctx.textBaseline = 'middle';
  for (const p of state.phases) {
    tctx.fillStyle = PHASE_COLORS[p.name] ?? '#333'; tctx.fillRect(x(p.a), 0, x(p.b + 1) - x(p.a) - 1, bandH);
    if (x(p.b) - x(p.a) > 50 * devicePixelRatio) { tctx.fillStyle = '#dfe6f0'; tctx.fillText(p.name, x(p.a) + 4, bandH / 2); }
  }
  // wrist speed per panel (0..4 m/s)
  const gy = bandH + 4, gh = H - gy - 14 * devicePixelRatio;
  state.panels.forEach((pn, k) => {
    const sp = state.speed[pn.id]; if (!sp) return;
    tctx.strokeStyle = COLORS[k]; tctx.globalAlpha = 0.75; tctx.lineWidth = devicePixelRatio; tctx.beginPath();
    const step = Math.max(1, Math.floor(state.ticks / W));
    for (let i = 0; i < state.ticks; i += step) { const v = Math.min(sp[i] / 4, 1); const px = x(i), py = gy + gh * (1 - v); i ? tctx.lineTo(px, py) : tctx.moveTo(px, py); }
    tctx.stroke(); tctx.globalAlpha = 1;
    tctx.fillStyle = COLORS[k];
    for (const i of state.snaps[pn.id] ?? []) tctx.fillRect(x(i) - devicePixelRatio, H - (10 - k * 2.5) * devicePixelRatio, 2 * devicePixelRatio, 3 * devicePixelRatio);
  });
  tctx.fillStyle = '#fff'; tctx.fillRect(x(state.cur) - devicePixelRatio, 0, 2 * devicePixelRatio, H);
}
let dragging = false;
const scrub = (e) => { const r = tl.getBoundingClientRect(); show(Math.round(((e.clientX - r.left) / r.width) * (state.ticks - 1)), true); };
tl.addEventListener('pointerdown', (e) => { dragging = true; tl.setPointerCapture(e.pointerId); scrub(e); });
tl.addEventListener('pointermove', (e) => { if (dragging) scrub(e); });
tl.addEventListener('pointerup', () => { dragging = false; });

// ---------- playback ----------
function show(i, settle = false) {
  state.cur = Math.max(0, Math.min(state.ticks - 1, i));
  for (const p of state.panels) poseAvatar(p, state.cur, settle);
  const ph = state.phaseAt[state.cur];
  $('#phaseNow').textContent = ph ?? '';
  syncVideo();
  $('#time').textContent = `${(state.cur * TICK / 1000).toFixed(2)} s / ${(state.ticks * TICK / 1000).toFixed(1)} s`;
  // per-panel labels: snaps total and in the current phase
  const phase = state.phases.find((p) => state.cur >= p.a && state.cur <= p.b);
  $('#labels').innerHTML = state.panels.map((p, k) => {
    const sn = state.snaps[p.id] ?? [], inPh = phase ? sn.filter((i) => i >= phase.a && i <= phase.b).length : 0;
    const perMin = (sn.length / (state.ticks * TICK / 60000)).toFixed(0);
    return `<div style="color:${COLORS[k]}"><b>${PIPES[p.id].label}</b><span class="m">snaps ${perMin}/min · ${inPh} in this phase</span></div>`;
  }).join('');
  drawTimeline();
}
let last = performance.now(), acc = 0;
function loop(now) {
  requestAnimationFrame(loop);
  const dt = Math.min(now - last, 100); last = now; // capped: a stalled tab must not jump ahead
  if (state.playing && state.ticks) {
    acc += dt * parseFloat($('#speed').value);
    const n = Math.floor(acc / TICK);
    if (n > 0) { acc -= n * TICK; show(state.cur + n >= state.ticks ? 0 : state.cur + n); }
  }
  render();
}
function render() {
  const W = canvas.clientWidth, H = canvas.clientHeight, n = state.panels.length || 1;
  state.panels.forEach((p, k) => {
    const x = Math.floor((k * W) / n), w = Math.floor(W / n);
    renderer.setViewport(x, 0, w, H); renderer.setScissor(x, 0, w, H);
    camera.aspect = w / H; camera.updateProjectionMatrix();
    renderer.render(p.scene, camera);
  });
}
function resize() { renderer.setSize(canvas.clientWidth, canvas.clientHeight, false); drawTimeline(); }
new ResizeObserver(resize).observe($('#view3d'));
addEventListener('resize', resize);
// Keep the webcam video on the replay time: seek when scrubbing, let it play (with drift correction).
function syncVideo() {
  const vid = $('#vid');
  if (!state.videoURL || !vid.duration) return;
  const target = state.vtAt[state.cur];
  if (!Number.isFinite(target)) return;
  const rate = parseFloat($('#speed').value);
  if (state.playing) {
    if (vid.paused) vid.play().catch(() => {});
    if (vid.playbackRate !== rate) vid.playbackRate = rate;
    if (Math.abs(vid.currentTime - target) > 0.15) vid.currentTime = target;
  } else {
    if (!vid.paused) vid.pause();
    if (Math.abs(vid.currentTime - target) > 0.01) vid.currentTime = target;
  }
}
const togglePlay = () => { state.playing = !state.playing; $('#play').textContent = state.playing ? '❚❚ Pause' : '▶ Play'; acc = 0; syncVideo(); };
$('#play').addEventListener('click', togglePlay);
$('#back').addEventListener('click', () => show(state.cur - 1, true));
$('#fwd').addEventListener('click', () => show(state.cur + 1, true));
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'SELECT') return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  if (e.code === 'ArrowLeft') show(state.cur - (e.shiftKey ? 30 : 1), true);
  if (e.code === 'ArrowRight') show(state.cur + (e.shiftKey ? 30 : 1), true);
});
$('#ghost').addEventListener('change', () => show(state.cur, true));
$('#copyLink').addEventListener('click', async () => {
  const u = new URL(location.href);
  u.search = new URLSearchParams({ rec: $('#rec').value, p: state.panels.map((p) => p.id).join(','), t: (state.cur * TICK / 1000).toFixed(2), view: $('#view').value });
  try { await navigator.clipboard.writeText(u.href); $('#copyLink').textContent = 'Copied ✓'; } catch { prompt('Link', u.href); }
  setTimeout(() => { $('#copyLink').textContent = 'Copy link'; }, 1500);
});
$('#rec').addEventListener('change', async () => { await openRecording($('#rec').value, state.panels.map((p) => p.id), 0); });

async function openRecording(name, ids, t) {
  state.playing = false; $('#play').textContent = '▶ Play';
  try {
    await loadRecording(name);
    if (!state.frames.length) throw new Error('no pose frames in this file');
    await ensureComputed(ids);
    setPanels(ids);
    show(Math.round(t * 1000 / TICK), true);
  } catch (e) {
    console.error(e);
    $('#loading').style.display = 'grid';
    $('#loading').textContent = `Can't open ${name}: ${e.message || e}`;
  }
}

// ---------- start ----------
const recs = await listRecordings();
$('#rec').innerHTML = recs.map((r) => `<option>${r}</option>`).join('');
const want = params.get('rec') && recs.includes(params.get('rec')) ? params.get('rec') : recs.find((r) => r.startsWith('session') && !r.includes('.obt-')) ?? recs[0];
$('#rec').value = want;
const ids = (params.get('p') ?? 'solver,raw').split(',').filter((id) => PIPES[id]);
if (params.get('view')) { $('#view').value = params.get('view'); setView(params.get('view')); }
await openRecording(want, ids.length ? ids : ['solver', 'raw'], parseFloat(params.get('t') ?? '0'));
requestAnimationFrame(loop);
window.__replay = { state, show, PIPES };
