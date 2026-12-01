// Body solver: turns raw per-camera-frame joints into a stable, plausible avatar skeleton.
// Pure math (no three.js / DOM) so the replay bench (research/tools/bench.mjs) runs it exactly like the page.
//
// Input  (update, once per camera frame): MediaPipe-33 world joints (metres, hip-centred,
//        x = image right, y = down, z = away), image joints (normalised) and a timestamp (ms).
// Output (sample, once per render frame): same 33-joint layout and axes, every joint filled in.
//
// Pipeline: L/R swap fix -> outlier gate -> per-joint filter (+ velocity) -> render-time prediction
// -> occluded limbs held in the torso frame (then eased to rest) -> fixed bone lengths
// -> knee hinge -> legs: foot locking when visible, IK + planted feet when not.

import { LM } from './landmarks.js';

// ---------- small vector kit (plain {x,y,z}) ----------
const v = (x = 0, y = 0, z = 0) => ({ x, y, z });
const add = (a, b) => v(a.x + b.x, a.y + b.y, a.z + b.z);
const sub = (a, b) => v(a.x - b.x, a.y - b.y, a.z - b.z);
const mul = (a, s) => v(a.x * s, a.y * s, a.z * s);
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a, b) => v(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
const len = (a) => Math.hypot(a.x, a.y, a.z);
const norm = (a) => { const l = len(a); return l > 1e-9 ? mul(a, 1 / l) : v(0, 1, 0); };
const lerp = (a, b, t) => add(a, mul(sub(b, a), t));
const mid = (a, b) => mul(add(a, b), 0.5);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
// MediaPipe axes <-> body axes (x = person's left, y = up, z = toward the camera / forward)
const toBody = (p) => v(p.x, -p.y, -p.z);
const toMP = (p) => v(p.x, -p.y, -p.z);

// Bones (parent joint -> child joint) used for lengths, occlusion holding and reconstruction.
const BONES = [
  [LM.lShoulder, LM.lElbow], [LM.lElbow, LM.lWrist], [LM.rShoulder, LM.rElbow], [LM.rElbow, LM.rWrist],
  [LM.lHip, LM.lKnee], [LM.lKnee, LM.lAnkle], [LM.rHip, LM.rKnee], [LM.rKnee, LM.rAnkle],
  [LM.lAnkle, 29], [29, 31], [LM.rAnkle, 30], [30, 32],
  [LM.lWrist, 17], [LM.lWrist, 19], [LM.lWrist, 21], [LM.rWrist, 18], [LM.rWrist, 20], [LM.rWrist, 22],
];
const SWAP = [[1, 4], [2, 5], [3, 6], [7, 8], [9, 10], [11, 12], [13, 14], [15, 16], [17, 18], [19, 20], [21, 22],
  [23, 24], [25, 26], [27, 28], [29, 30], [31, 32]];
const LIMB_CHECK = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
const MAX_SPEED = (i) => ([15, 16, 17, 18, 19, 20, 21, 22].includes(i) ? 15 : 9); // m/s (real punches reach ~10 m/s)

export const DEFAULTS = {
  minCutoff: 0.3, beta: 1.5, dCutoff: 4.8,  // One-Euro on positions (consensus grid 2026-12-01, research/tools/pareto.mjs)
  lead: 0,                                  // extra look-ahead (s): bench showed overshoot > gain
  vMin: 0.8, vFull: 2,                      // inter-frame extrapolation only for clearly fast motion (m/s)
  visOn: 0.55, visOff: 0.4,                 // joint confidence hysteresis
  holdDecay: 2.4,                           // s before a hidden limb starts relaxing to rest
  legOn: 0.3, legOff: 0.15,                 // knee confidence hysteresis for "leg seen" (teacher-tuned 2026-11-30)
  lockLengths: true,                        // measure bone lengths once (confident frames), then lock
  fixTorso: false,                          // fixed shoulder/hip widths, hidden shoulder inferred
  kneeHinge: true,                          // shin can't bend forward (mirror the depth when it does)
  legIK: true,                              // planted feet / IK when legs are hidden
  legByKnee: true,                          // leg counts as seen while its knee is (ankle may be off-frame)
  footLock: false,                          // pin a visible foot while still and low (anti-slide); off: the
                                            // teacher showed it pulls feet away from where they really are
  armIK: false,                             // arms: shoulder->wrist IK, elbow only chooses the swing
  poleTau: 0.04,                            // s: easing of the elbow swing direction
  reachTau: 0.15,                           // s: easing of small shoulder-wrist distance wobble
  hipInset: 0.5,                            // legs aimed from the hip joints, not the outer hip points the
                                            // models give (halfway to the pelvis centre = the teacher's
                                            // joint width). Leg error vs consensus 2026-12-01: MediaPipe
                                            // 16.5 -> 13.2° (s1), obt 8.3 -> 5.8°; knees no longer cave in
  thighMinSplay: 0,                         // °: a thigh can't swing inward past straight down (pelvis
                                            // frame): stops guessed/hidden legs crossing (null = off)
  outTau: 0.05,                             // s: rendered joints glide toward the solved pose with this
                                            // time constant: a new camera frame never makes a step
  interp: 0,                                // ms: render this far in the past, interpolating between
                                            // filtered camera frames (smooth motion instead of steps)
};

// Per body model (research/tools/pareto.mjs vs the consensus teacher, sessions s1/s2/s3, 2026-12-01):
// MediaPipe's raw body shakes ~2x more than open-body-tracker's, so it gets a slower glide.
// MediaPipe: outTau 0.05 -> 0.12 cut jitter 19 -> 11 °/s and pops 16 -> 5/min, limb 16.5 -> 16.3°;
// glides of 0.2 s+ start losing accuracy to lag. open-body-tracker keeps the defaults.
export const SOLVER_TUNING = { mediapipe: { beta: 0.7, outTau: 0.12 }, obt: { beta: 1.5, outTau: 0.05 } };

class Euro1 { // One-Euro on a vec3, exposing its velocity for prediction
  constructor() { this.x = null; this.dx = v(); }
  step(p, dt, P) {
    if (!this.x) { this.x = { ...p }; this.dx = v(); return this.x; }
    const a = (c) => 1 / (1 + 1 / (2 * Math.PI * c * dt));
    const d = mul(sub(p, this.x), 1 / dt);
    this.dx = lerp(this.dx, d, a(P.dCutoff));
    const cutoff = P.minCutoff + P.beta * len(this.dx);
    this.x = lerp(this.x, p, a(cutoff));
    return this.x;
  }
}

export class BodySolver {
  constructor(params = {}) {
    this.P = { ...DEFAULTS, ...params };
    this.reset();
  }

  reset() {
    this.f = Array.from({ length: 33 }, () => new Euro1());
    this.visible = new Array(33).fill(false);
    this.lastSeen = new Array(33).fill(-1e9);
    this.local = {};          // bone -> direction in the torso frame (for occlusion)
    this.lengths = {};        // bone -> calibrated length
    this.lenSamples = {};
    this.locked = {};         // bone -> true once measured (proportions don't change)
    this.vis = new Array(33).fill(0); // last raw confidence per joint
    this.armHold = [null, null]; // wrist relative to shoulder (torso frame) when last seen
    this.pole = [null, null];    // elbow swing direction (torso frame) when last trusted
    this.elbowConf = [0, 0];
    this.poleSm = [null, null];
    this.reachSm = [null, null];
    this.wSeen = []; this.wSwitchT = []; this.wLast = [null, null];
    this.shHold = null;          // shoulder line + centre in the pelvis frame when both were trusted
    this.t = null;            // time of last camera frame (ms)
    this.prevOut = null;
    this.outSm = null; this.lastSampleT = null;
    this.outlierRun = new Array(33).fill(0);
    this.legVisible = [true, true];
    this.legW = [1, 1];       // 1 = follow camera, 0 = IK
    this.feet = [null, null]; // planted feet (body space) when locked
    this.hipHeight = null;    // standing hip height above the ankles
    this.shoulderBase = null; // image baseline for crouch estimate when legs are hidden
    this.stats = { swaps: 0, outliers: 0, kneeFlips: 0, steps: 0, frames: 0 };
  }

  // Body proportions from the guided calibration (bone key 'a-b' -> metres): set and lock them.
  setProportions(lengths) {
    for (const [k, L] of Object.entries(lengths)) {
      if (!Number.isFinite(L) || L <= 0.02) continue;
      this.lengths[k] = L; this.locked[k] = true;
    }
  }

  setSmoothing(s) { // 0..1 -> filter strength (0 = light, 1 = heavy)
    this.P.minCutoff = 4 * (1 - s) ** 2 + 0.25;
  }

  // ---------- per camera frame ----------
  update(raw) {
    const P = this.P;
    const t = raw.t;
    const dt = this.t === null ? 1 / 30 : clamp((t - this.t) / 1000, 1 / 120, 0.2);
    this.t = t;
    this.stats.frames++;
    let w = raw.world.map((p) => ({ ...toBody(p), vis: p.visibility ?? 1 }));
    const img = raw.image;

    // 1. Left/right swap (common when turning away): keep the labelling that best continues the motion.
    if (this.prevOut) {
      const cost = (arr, swapped) => {
        let c = 0;
        for (const i of LIMB_CHECK) {
          const j = swapped ? (SWAP.find((s) => s[0] === i)?.[1] ?? SWAP.find((s) => s[1] === i)?.[0] ?? i) : i;
          if (!arr[j] || !this.prevOut[i]) continue; // joint not seen yet (e.g. legs at the start)
          c += len(sub(arr[j], this.prevOut[i]));
        }
        return c;
      };
      const c0 = cost(w, false), c1 = cost(w, true);
      if (c1 < c0 * 0.5 && c0 > 0.8) {
        const sw = w.slice();
        for (const [a, b] of SWAP) { sw[a] = w[b]; sw[b] = w[a]; }
        w = sw;
        this.stats.swaps++;
      }
    }

    // 2. Visibility (with hysteresis), outlier gate, filtering.
    for (let i = 0; i < 33; i++) {
      const p = w[i];
      this.vis[i] = p.vis;
      this.visible[i] = this.visible[i] ? p.vis > P.visOff : p.vis > P.visOn;
      if (!this.visible[i]) { this.f[i].dx = mul(this.f[i].dx, 0.5); continue; } // hidden: stop extrapolating
      const f = this.f[i];
      if (f.x) {
        const speed = len(sub(p, f.x)) / dt;
        if (speed > MAX_SPEED(i) && this.outlierRun[i] < 2) { this.outlierRun[i]++; this.stats.outliers++; continue; }
      }
      this.outlierRun[i] = 0;
      f.step(p, dt, P);
      this.lastSeen[i] = t;
    }

    // Snapshots of the filtered joints for render-time interpolation.
    (this.snaps ??= []).push({ t, x: this.f.map((f) => (f.x ? { ...f.x } : null)) });
    if (this.snaps.length > 8) this.snaps.shift();

    // 3. Body proportions are measured once, then locked: bones don't change length. Samples only
    //    come from confident frames (both joints clearly seen, shoulders square to the camera, so
    //    depth errors don't stretch them); median of 45 samples. Until then a provisional value.
    const shSpan = len(sub(w[LM.lShoulder], w[LM.rShoulder])) || 0.3;
    const facing = Math.abs(w[LM.lShoulder].z - w[LM.rShoulder].z) < 0.5 * shSpan;
    for (const [a, b] of [...BONES, [LM.lShoulder, LM.rShoulder], [LM.lHip, LM.rHip], [LM.lShoulder, LM.lHip], [LM.rShoulder, LM.rHip]]) {
      const key = a + '-' + b;
      if (this.locked[key] || !this.visible[a] || !this.visible[b]) continue;
      const L = len(sub(this.f[b].x, this.f[a].x));
      if (!P.lockLengths) { // old behaviour: median of the first 60 samples, then slow drift
        const sm = (this.lenSamples[key] ??= []);
        if (sm.length < 60) { sm.push(L); const so = [...sm].sort((x, y) => x - y); this.lengths[key] = so[so.length >> 1]; }
        else this.lengths[key] += (L - this.lengths[key]) * 0.002;
        continue;
      }
      if (!(w[a].vis > 0.8 && w[b].vis > 0.8 && facing)) { this.lengths[key] ??= L; continue; }
      const smp = (this.lenSamples[key] ??= []);
      smp.push(L);
      const sorted = [...smp].sort((x, y) => x - y);
      this.lengths[key] = sorted[sorted.length >> 1];
      if (smp.length >= 45) this.locked[key] = true;
    }

    // 4. Crouch reference from the image (used when the legs are hidden).
    const shY = (img[LM.lShoulder].y + img[LM.rShoulder].y) / 2, hpY = (img[LM.lHip].y + img[LM.rHip].y) / 2;
    const torsoImg = Math.max(hpY - shY, 0.05);
    this.imgShoulder = { y: shY, torso: torsoImg };
    if (!this.shoulderBase || (this.legVisible[0] && this.legVisible[1])) {
      this.shoulderBase = this.shoulderBase ? { y: this.shoulderBase.y + (shY - this.shoulderBase.y) * 0.05, torso: this.shoulderBase.torso + (torsoImg - this.shoulderBase.torso) * 0.05 } : { y: shY, torso: torsoImg };
    }
  }

  // ---------- per render frame ----------
  sample(now) {
    if (this.t === null || !this.f[LM.lHip].x) return null;
    const P = this.P;
    // No fresh camera frame for a while (tracking lost): stop extrapolating, just hold.
    const ahead = now - this.t > 250 ? 0 : clamp((now - this.t) / 1000 + P.lead, 0, 0.12);
    // Predicted joint positions. Only real motion is extrapolated: below vMin the velocity estimate
    // is mostly sensor noise, so prediction fades in between vMin and vFull (m/s).
    const gate = (sp) => clamp((sp - P.vMin) / (P.vFull - P.vMin), 0, 1);
    let p;
    if (P.interp > 0 && this.snaps?.length > 1 && now - this.t <= 250) {
      // Interpolate: show the pose from `interp` ms ago, blended between the two filtered camera
      // frames around that time. Costs that much latency, removes camera-rate stepping.
      const tt = now - P.interp, S = this.snaps;
      let k = S.length - 1;
      while (k > 1 && S[k - 1].t > tt) k--;
      const A = S[k - 1], B = S[k];
      const u = clamp((tt - A.t) / Math.max(B.t - A.t, 1), 0, 1);
      // Joints missing from an old snapshot (not seen yet back then) use the current filter state.
      p = this.f.map((f, i) => { const b = B.x[i] ?? f.x; return b ? (A.x[i] && B.x[i] ? lerp(A.x[i], b, u) : b) : null; });
    } else p = this.f.map((f) => (f.x ? add(f.x, mul(f.dx, ahead * gate(len(f.dx)))) : null));

    // Hips: fixed width around the measured centre.
    const hipW = this.lengths[`${LM.lHip}-${LM.rHip}`];
    if (P.fixTorso && P.fixHips && p[LM.lHip] && p[LM.rHip] && hipW) {
      // Only when the measured hips are reasonably apart: squeezed together (turning away), their
      // direction is noise, and stretching it to full width would swing the legs around.
      const c = mid(p[LM.lHip], p[LM.rHip]), m = len(sub(p[LM.lHip], p[LM.rHip])), d = norm(sub(p[LM.lHip], p[LM.rHip]));
      const wHip = lerp(v(m), v(hipW), clamp((m / hipW - 0.5) / 0.3, 0, 1)).x;
      p[LM.lHip] = add(c, mul(d, wHip / 2)); p[LM.rHip] = sub(c, mul(d, wHip / 2));
    }
    // Pelvis frame (legs + where the chest sits when shoulders are hidden).
    const pl = norm(sub(p[LM.lHip], p[LM.rHip]));
    const pf = norm(cross(pl, v(0, 1, 0)));
    const pu = norm(cross(pf, pl));
    const hipC0 = mid(p[LM.lHip], p[LM.rHip]);
    const toPelvis = (d) => v(dot(d, pl), dot(d, pu), dot(d, pf));
    const fromPelvis = (d) => add(add(mul(pl, d.x), mul(pu, d.y)), mul(pf, d.z));

    // Shoulders: fixed width. Trusted = clearly visible and the measured width roughly right.
    // A hidden shoulder (side view) is inferred from the visible one plus the chest's last known
    // orientation relative to the pelvis; both hidden: the last known chest pose on the pelvis.
    if (P.fixTorso) {
      const L_ = LM.lShoulder, R_ = LM.rShoulder;
      const shW = this.lengths[`${L_}-${R_}`] ?? (p[L_] && p[R_] ? len(sub(p[L_], p[R_])) : 0.34);
      let okL = this.visible[L_] && p[L_], okR = this.visible[R_] && p[R_];
      if (okL && okR) {
        const ratio = len(sub(p[L_], p[R_])) / shW;
        if (ratio < 0.65 || ratio > 1.45) { if (this.vis[L_] < this.vis[R_]) okL = false; else okR = false; }
      }
      const heldDir = this.shHold ? norm(fromPelvis(this.shHold.d)) : pl;
      let dir, c;
      if (okL && okR) {
        dir = norm(sub(p[L_], p[R_])); c = mid(p[L_], p[R_]);
        this.shHold = { d: toPelvis(dir), off: toPelvis(sub(c, hipC0)) };
      } else if (okL) { dir = heldDir; c = sub(p[L_], mul(dir, shW / 2)); }
      else if (okR) { dir = heldDir; c = add(p[R_], mul(dir, shW / 2)); }
      else if (this.shHold) { dir = heldDir; c = add(hipC0, fromPelvis(this.shHold.off)); }
      else {
        dir = p[L_] && p[R_] ? norm(sub(p[L_], p[R_])) : pl;
        c = p[L_] && p[R_] ? mid(p[L_], p[R_]) : add(hipC0, v(0, 0.5, 0));
      }
      // Switching between measured and inferred shoulders must not jump: blend over ~150 ms.
      const mode = okL && okR ? 'both' : okL ? 'L' : okR ? 'R' : 'none';
      if (this.shLast && mode !== this.shMode) this.shSwitchT = now;
      this.shMode = mode;
      if (this.shLast && now - (this.shSwitchT ?? -1e9) < 400) {
        const k = 1 - Math.exp(-clamp((now - (this.lastShT ?? now)) / 1000, 0, 0.1) / 0.06);
        dir = norm(lerp(this.shLast.dir, dir, k)); c = lerp(this.shLast.c, c, k);
      }
      this.shLast = { dir, c }; this.lastShT = now;
      p[L_] = add(c, mul(dir, shW / 2)); p[R_] = sub(c, mul(dir, shW / 2));
    }

    // Torso frame from hips + shoulders (always the most reliable joints).
    const hipC = p[LM.lHip] && p[LM.rHip] ? mid(p[LM.lHip], p[LM.rHip]) : v();
    const shC = p[LM.lShoulder] && p[LM.rShoulder] ? mid(p[LM.lShoulder], p[LM.rShoulder]) : add(hipC, v(0, 0.5, 0));
    const up = norm(sub(shC, hipC));
    const left = norm(sub(sub(p[LM.lShoulder] ?? v(0.2), p[LM.rShoulder] ?? v(-0.2)), mul(up, 0)));
    const fwd = norm(cross(left, up));
    const leftO = norm(cross(up, fwd));
    const toLocal = (d) => v(dot(d, leftO), dot(d, up), dot(d, fwd));
    const toWorld = (d) => add(add(mul(leftO, d.x), mul(up, d.y)), mul(fwd, d.z));

    const out = p.map((q) => (q ? { ...q } : null));

    // 5. Rebuild limbs from the root outwards with fixed lengths; hidden bones keep their
    //    torso-relative direction, then ease to a rest pose.
    const REST = {
      [`${LM.lShoulder}-${LM.lElbow}`]: v(0.15, -1, 0), [`${LM.lElbow}-${LM.lWrist}`]: v(0.05, -1, 0.15),
      [`${LM.rShoulder}-${LM.rElbow}`]: v(-0.15, -1, 0), [`${LM.rElbow}-${LM.rWrist}`]: v(-0.05, -1, 0.15),
    };
    // 5a. Arms: two-bone IK from the shoulder to the wrist with the locked bone lengths. The hand
    //     position is what matters (and is tracked best); the elbow can only swing around the
    //     shoulder-wrist line. The tracked elbow only chooses that swing, and only when it's
    //     trustworthy (clearly visible, consistent with the bone lengths, arm actually bent);
    //     otherwise the last trusted swing, easing to a natural pose (elbows out, down, back).
    const rdt = clamp((now - (this.lastNow ?? now)) / 1000, 0, 0.1); this.lastNow = now;
    if (P.armIK) for (const [s, e, wr, side, i] of [[LM.lShoulder, LM.lElbow, LM.lWrist, 1, 0], [LM.rShoulder, LM.rElbow, LM.rWrist, -1, 1]]) {
      const S = out[s];
      if (!S) continue;
      const U = this.lengths[`${s}-${e}`] ?? 0.28, F = this.lengths[`${e}-${wr}`] ?? 0.26;
      const rest = v(side * 0.1, -(U + F) * 0.95, 0.08);
      let T;
      if (this.visible[wr] && out[wr]) { T = out[wr]; this.armHold[i] = { d: toLocal(sub(T, S)), t: this.t }; }
      else {
        const h = this.armHold[i];
        let dl = h ? h.d : rest;
        if (h) { const age = (this.t - h.t) / 1000 - P.holdDecay; if (age > 0) dl = lerp(dl, rest, clamp(age / 2, 0, 1)); }
        T = add(S, toWorld(dl));
      }
      // Wrist going hidden <-> seen: blend the target over ~150 ms instead of jumping.
      const seenW = !!(this.visible[wr] && out[wr]);
      if (this.wSeen[i] !== undefined && this.wSeen[i] !== seenW) this.wSwitchT[i] = now;
      this.wSeen[i] = seenW;
      if (this.wLast[i] && now - (this.wSwitchT[i] ?? -1e9) < 400) {
        T = add(S, toWorld(lerp(this.wLast[i], toLocal(sub(T, S)), 1 - Math.exp(-rdt / 0.06))));
      }
      this.wLast[i] = toLocal(sub(T, S));
      let reach = clamp(len(sub(T, S)), Math.abs(U - F) + 0.02, U + F - 0.003);
      // Near full extension a few cm of wrist depth noise swings the elbow bend a lot: ease the
      // shoulder-wrist distance (strongly for small wobbles, barely for real moves).
      const rs = this.reachSm[i];
      if (rs !== null) {
        const tau = P.reachTau / (1 + Math.abs(reach - rs) / 0.04);
        reach = rs + (reach - rs) * (1 - Math.exp(-rdt / tau));
      }
      this.reachSm[i] = reach;
      const dn = norm(sub(T, S));
      T = add(S, mul(dn, reach));
      const perp = (x) => { const q = sub(x, mul(dn, dot(x, dn))); return len(q) > 1e-4 ? norm(q) : null; };
      // Elbow trust.
      let conf = 0, measured = null;
      const E = out[e];
      if (this.visible[e] && E) {
        const vis = clamp((this.vis[e] - 0.5) / 0.3, 0, 1);
        const W_ = this.visible[wr] && out[wr] ? out[wr] : T;
        const dev = Math.max(Math.abs(len(sub(E, S)) / U - 1), Math.abs(len(sub(W_, E)) / F - 1));
        const lenOk = clamp(1 - (dev - 0.25) / 0.25, 0, 1);
        const q = sub(sub(E, S), mul(dn, dot(sub(E, S), dn)));
        const bent = clamp(len(q) / (0.15 * U), 0, 1); // nearly straight arm: the swing is noise
        conf = vis * lenOk * bent;
        measured = perp(sub(E, S));
      }
      const def = perp(toWorld(v(side * 0.35, -0.4, -0.85))) ?? perp(toWorld(v(0, 0, -1))) ?? v(0, 0, -1);
      let pole = def;
      const ph = this.pole[i];
      if (ph) {
        const age = (this.t - ph.t) / 1000 - P.holdDecay;
        pole = perp(lerp(toWorld(ph.d), def, clamp(age / 2, 0, 1))) ?? def;
      }
      if (measured) pole = perp(lerp(pole, measured, conf)) ?? measured;
      if (conf > 0.5) this.pole[i] = { d: toLocal(pole), t: this.t };
      // Ease the swing (torso frame) so elbow noise doesn't shake the arm; time constant poleTau.
      const tgt = toLocal(pole), sm = this.poleSm[i];
      this.poleSm[i] = sm ? norm(lerp(sm, tgt, 1 - Math.exp(-rdt / P.poleTau))) : tgt;
      pole = perp(toWorld(this.poleSm[i])) ?? pole;
      const cosA = clamp((U * U + reach * reach - F * F) / (2 * U * reach), -1, 1);
      out[e] = add(S, add(mul(dn, U * cosA), mul(pole, U * Math.sqrt(1 - cosA * cosA))));
      out[wr] = T;
      this.elbowConf[i] = conf;
    }

    // 5a'. Hip joints, not hip surface: the models put their hip points on the outside of the hips
    // (MediaPipe ~22 cm apart; the real joints, as the SMPL-X teacher has them, ~12 cm). Thighs
    // aimed from the outer points slant inward: knock-kneed, crossed legs on the avatar. hipInset
    // moves each hip point this fraction of the way to the pelvis centre before the legs are built.
    if (P.hipInset > 0 && out[LM.lHip] && out[LM.rHip]) {
      const c = mid(out[LM.lHip], out[LM.rHip]);
      out[LM.lHip] = lerp(out[LM.lHip], c, P.hipInset); out[LM.rHip] = lerp(out[LM.rHip], c, P.hipInset);
    }
    // 5b. Everything else (legs, hand points, feet; arms too when armIK is off).
    const ARM_BONES = new Set([`${LM.lShoulder}-${LM.lElbow}`, `${LM.lElbow}-${LM.lWrist}`, `${LM.rShoulder}-${LM.rElbow}`, `${LM.rElbow}-${LM.rWrist}`]);
    for (const [a, b] of BONES) {
      if (!out[a]) continue;
      const key = a + '-' + b;
      if (P.armIK && ARM_BONES.has(key)) continue;
      const L = this.lengths[key] ?? (out[b] ? len(sub(out[b], out[a])) : 0.3);
      let dir;
      const seen = this.visible[a] && this.visible[b] && out[b];
      if (seen) {
        dir = norm(sub(out[b], out[a]));
        this.local[key] = { d: toLocal(dir), t: this.t };
      } else if (this.local[key]) {
        const held = this.local[key];
        let d = held.d;
        const age = (this.t - held.t) / 1000 - P.holdDecay;
        if (age > 0 && REST[key]) d = norm(lerp(d, norm(REST[key]), clamp(age / 2, 0, 1)));
        dir = norm(toWorld(d));
      } else if (out[b]) {
        dir = norm(sub(out[b], out[a]));
      } else {
        // Never seen yet (e.g. legs out of frame from the start): start from a rest pose.
        dir = norm(toWorld(REST[key] ?? ((b === 31 || b === 32) ? v(0, 0, 1) : v(0, -1, 0))));
      }
      out[b] = add(out[a], mul(dir, L));
    }

    // 5c. Knock-knee limit: a thigh may not swing inward (toward the other leg, in the pelvis frame)
    // past thighMinSplay degrees. Hidden or half-seen legs are where MediaPipe guesses, and its
    // guesses cave inward; standing people's thighs splay outward ~10° (teacher). The whole leg
    // (knee, ankle, foot) turns about the hip, around the pelvis forward axis.
    if (P.thighMinSplay != null) for (const [h, k, s, chain] of [[LM.lHip, LM.lKnee, 1, [LM.lKnee, LM.lAnkle, 29, 31]], [LM.rHip, LM.rKnee, -1, [LM.rKnee, LM.rAnkle, 30, 32]]]) {
      if (!out[h] || !out[k]) continue;
      const d = sub(out[k], out[h]);
      const side = s * dot(d, pl), down = -dot(d, pu);
      const ang = Math.atan2(side, Math.max(down, 1e-6)) * 180 / Math.PI;
      if (down <= 0 || ang >= P.thighMinSplay) continue; // leg raised sideways/forward: leave it
      const rot = (P.thighMinSplay - ang) * Math.PI / 180 * s; // about pf, + = toward this side
      const c = Math.cos(rot), sn = Math.sin(rot);
      for (const j of chain) {
        if (!out[j]) continue;
        const q = sub(out[j], out[h]), x = dot(q, pl), y = dot(q, pu), z = dot(q, pf);
        // rotate in the (pl, pu) plane: x' = x cos - (-y) sin ... with "down" = -pu
        const x2 = x * c - y * sn, y2 = x * sn + y * c;
        out[j] = add(out[h], add(add(mul(pl, x2), mul(pu, y2)), mul(pf, z)));
      }
    }

    // 6. Knee hinge: the shin can't bend forward relative to the thigh.
    if (P.kneeHinge) for (const [h, k, an] of [[LM.lHip, LM.lKnee, LM.lAnkle], [LM.rHip, LM.rKnee, LM.rAnkle]]) {
      const th = norm(sub(out[k], out[h])), sh = sub(out[an], out[k]);
      const f2 = norm(sub(pf, mul(th, dot(pf, th))));
      const fw = dot(sh, f2);
      if (fw > 0.04) {
        // Mirror the forward part beyond the 4 cm allowance (continuous: no jump at the threshold).
        const shift = mul(f2, -2 * (fw - 0.04));
        for (const j of an === LM.lAnkle ? [an, 29, 31] : [an, 30, 32]) if (out[j]) out[j] = add(out[j], shift);
        this.stats.kneeFlips++;
      }
    }

    // 7. Legs: visibility per leg, foot locking, IK for hidden legs.
    if (P.legIK) {
    const legs = [[LM.lHip, LM.lKnee, LM.lAnkle, 29, 31, 0], [LM.rHip, LM.rKnee, LM.rAnkle, 30, 32, 1]];
    for (const [h, k, an, he, to, i] of legs) {
      // Leg "seen" with its own hysteresis (legOn / legOff on the knee + ankle confidence): IK only
      // takes over when the camera really lost the leg.
      // Judged on the knee: webcams usually cut people off at the shins, and a visible knee is
      // better than any IK guess (teacher-scored: IK on ankle-hidden legs tripled the leg error).
      const lv = P.legByKnee ? this.vis[k] : Math.min(this.vis[k], this.vis[an]);
      this.legVisible[i] = this.legVisible[i] ? lv > P.legOff : lv > P.legOn;
      this.legW[i] += ((this.legVisible[i] ? 1 : 0) - this.legW[i]) * 0.15;
    }
    const thighL = this.lengths[`${LM.lHip}-${LM.lKnee}`] ?? 0.42, shinL = this.lengths[`${LM.lKnee}-${LM.lAnkle}`] ?? 0.42;
    // Standing hip height learnt while legs are visible.
    if (this.legVisible[0] && this.legVisible[1]) {
      const hh = hipC.y - Math.min(out[LM.lAnkle].y, out[LM.rAnkle].y);
      if (hh > 0.5) this.hipHeight = this.hipHeight ? this.hipHeight + (hh - this.hipHeight) * 0.02 : hh;
    }
    const standH = Math.max(this.hipHeight ?? (thighL + shinL) * 0.95, 0.5);
    // Crouch estimate from how far the shoulders dropped in the image (works without legs).
    let crouch = 0;
    if (this.shoulderBase && this.imgShoulder) {
      const drop = (this.imgShoulder.y - this.shoulderBase.y) / this.shoulderBase.torso; // torso lengths
      // Torso length: the locked shoulder-hip bones (the per-frame one jumps when shoulders are inferred).
      const tl = this.lengths[`${LM.lShoulder}-${LM.lHip}`] && this.lengths[`${LM.rShoulder}-${LM.rHip}`]
        ? (this.lengths[`${LM.lShoulder}-${LM.lHip}`] + this.lengths[`${LM.rShoulder}-${LM.rHip}`]) / 2 : len(sub(shC, hipC));
      crouch = clamp(drop * tl, 0, standH * 0.55);
    }
    const groundY = hipC.y - (standH - crouch);

    for (const [h, k, an, he, to, i] of legs) {
      const W = this.legW[i];
      const hip = out[h];
      // Foot target when hidden: planted foot, re-planted (a step) when the body moved too far from it.
      const side = i === 0 ? 1 : -1;
      const home = add(v(hip.x, groundY, hip.z), add(mul(pl, side * 0.04), mul(pf, 0.03)));
      let foot = this.feet[i];
      if (W > 0.5) {
        // Visible: lock the foot when it's still and low (no sliding), release when it moves.
        const a = out[an], vel = len(this.f[an].dx);
        const low = a.y - Math.min(out[LM.lAnkle].y, out[LM.rAnkle].y) < 0.05;
        if (foot && (vel > 0.5 || !low)) foot = null;
        else if (!foot && vel < 0.2 && low) foot = { pos: { ...a } };
        if (foot && P.footLock) out[an] = lerp(out[an], foot.pos, 0.7);
      } else {
        const far = !foot || len(sub(v(foot.pos.x, 0, foot.pos.z), v(home.x, 0, home.z))) > 0.25;
        if (far) {
          foot = { pos: home, from: foot?.pos ?? home, t0: this.t };
          this.stats.steps++;
        }
        foot.pos = v(foot.pos.x, groundY, foot.pos.z);
        // Step animation: 250 ms arc.
        let target = foot.pos;
        if (foot.from && this.t - foot.t0 < 250) {
          const u = (this.t - foot.t0) / 250;
          target = add(lerp(foot.from, foot.pos, u), v(0, Math.sin(u * Math.PI) * 0.08, 0));
          target.y = Math.max(target.y, groundY);
        }
        // Two-bone IK: hip -> knee -> ankle, knee pointing forward.
        const d = sub(target, hip), dist = clamp(len(d), Math.abs(thighL - shinL) + 0.01, thighL + shinL - 0.005);
        const dn = norm(d);
        const cosA = clamp((thighL * thighL + dist * dist - shinL * shinL) / (2 * thighL * dist), -1, 1);
        const pole = norm(sub(pf, mul(dn, dot(pf, dn))));
        const knee = add(hip, add(mul(dn, thighL * cosA), mul(pole, thighL * Math.sqrt(1 - cosA * cosA))));
        const ankle = add(hip, mul(dn, dist));
        out[k] = lerp(knee, out[k], W);
        out[an] = lerp(ankle, out[an], W);
        // Feet flat, pointing forward.
        out[he] = lerp(add(out[an], add(mul(pf, -0.05), v(0, -0.05, 0))), out[he], W);
        out[to] = lerp(add(out[an], add(mul(pf, 0.16), v(0, -0.06, 0))), out[to], W);
      }
      this.feet[i] = foot;
    }
    }

    this.prevOut = out;
    let shown = out;
    if (P.outTau > 0) {
      const dts = this.lastSampleT == null ? 0 : clamp((now - this.lastSampleT) / 1000, 0, 0.1);
      const k = dts > 0 ? 1 - Math.exp(-dts / P.outTau) : 1;
      this.outSm = out.map((q, i) => (q && this.outSm?.[i] ? lerp(this.outSm[i], q, k) : q));
      shown = this.outSm;
    }
    this.lastSampleT = now;
    return shown.map((q, i) => (q ? { ...toMP(q), visibility: 1 } : { x: 0, y: 0, z: 0, visibility: 0 }));
  }
}
