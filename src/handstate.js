// Hand state: everything between the raw hand detections and the avatar (gating, physics checks,
// smoothing, holding a lost hand). No MediaPipe import, so the replay viewer and node benches
// (research/tools/handgt.mjs) run exactly the live code.
import { LandmarkFilter } from './filters.js';
import { LM } from './landmarks.js';
import { HandPhysics } from './handphysics.js';
import { HandMotion, forearmRoll, rollImpossible, palmQuat, qangle } from './handmotion.js';

// Hands use MediaPipe's 21-point layout everywhere:
//   0 wrist · thumb 1-4 (CMC, MCP, IP, tip) · index 5-8 · middle 9-12 · ring 13-16 · pinky 17-20
// world: metres, hand-local origin, camera axes (x = image right, y = down, z = away from camera)
export const HAND_EDGES = [
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17],
];

const d3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

// ---------- Gesture classifier (works on any 21-point hand) ----------
export function classifyHand(w) {
  const palm = d3(w[0], w[9]) || 0.08;
  // A finger is extended when its tip is clearly further from the wrist than its middle joint.
  const ext = [5, 9, 13, 17].map((b) => d3(w[b + 3], w[0]) > d3(w[b + 1], w[0]) * 1.12);
  const thumb = d3(w[4], w[17]) > d3(w[2], w[17]) * 1.15 && d3(w[4], w[5]) > palm * 0.45;
  const pinch = d3(w[4], w[8]) < palm * 0.35;
  const n = ext.filter(Boolean).length;
  let name = 'other';
  // Pinch = "OK" sign: thumb and index tips touching, at least two other fingers out.
  // (Without that, every fist on its way to closing would read as a pinch.)
  if (pinch && ext.slice(1).filter(Boolean).length >= 2) name = 'pinch';
  else if (n === 4) name = 'open';
  else if (n === 0) name = thumb && w[4].y < w[0].y - palm * 0.5 ? 'thumbs_up' : 'fist';
  else if (ext[0] && n === 1) name = 'point';
  else if (ext[0] && ext[1] && n === 2) name = 'victory';
  return { name, ext: [thumb, ...ext], pinch };
}

// Debounce: a label must hold for a few frames before it's reported.
class Stable {
  constructor(frames = 4) { this.frames = frames; this.cur = 'none'; this.cand = 'none'; this.n = 0; }
  push(v) {
    if (v === this.cand) this.n++; else { this.cand = v; this.n = 1; }
    if (this.n >= this.frames) this.cur = v;
    return this.cur;
  }
}

// ---------- Shared post-processing for any hand source ----------
// Rotate points by the rotation that takes unit vector a onto unit vector b (Rodrigues).
export function rotateBetween(points, a, b) {
  const na = Math.hypot(a.x, a.y, a.z), nb = Math.hypot(b.x, b.y, b.z);
  if (!na || !nb) return points;
  const u = { x: a.x / na, y: a.y / na, z: a.z / na }, w = { x: b.x / nb, y: b.y / nb, z: b.z / nb };
  const k = { x: u.y * w.z - u.z * w.y, y: u.z * w.x - u.x * w.z, z: u.x * w.y - u.y * w.x };
  const s = Math.hypot(k.x, k.y, k.z), c = u.x * w.x + u.y * w.y + u.z * w.z;
  if (s < 1e-6) return points;
  const kx = k.x / s, ky = k.y / s, kz = k.z / s;
  return points.map((p) => {
    const d = kx * p.x + ky * p.y + kz * p.z;
    const cx = ky * p.z - kz * p.y, cy = kz * p.x - kx * p.z, cz = kx * p.y - ky * p.x;
    return { ...p, x: p.x * c + cx * s + kx * d * (1 - c), y: p.y * c + cy * s + ky * d * (1 - c), z: p.z * c + cz * s + kz * d * (1 - c) };
  });
}

export class HandState {
  constructor() {
    // Calmer at rest, still quick when fingers move (beta 2). research/tools/handgt.mjs vs ExMR hands, 2026-12-01:
    // palm jitter 63 -> 48 °/s (s2), finger curl error unchanged within 0.2°, vs the old (1.5, 1).
    this.filters = { left: new LandmarkFilter(21, 0.8, 2.0), right: new LandmarkFilter(21, 0.8, 2.0) };
    this.stable = { left: new Stable(), right: new Stable() };
    this.lastSeen = { left: 0, right: 0 };
    this.out = { left: null, right: null };
    this.held = { left: null, right: null };    // {world, forearm} captured when the hand was lost
    this.pending = { left: 0, right: 0 };       // consecutive good frames while re-acquiring
    this.pendingQ = { left: null, right: null }; // palm of the previous re-acquire frame
    this.reacquireFrames = 3;
    this.labels = { left: {}, right: {} }; // handedness label counts per side
    this.checkLabel = true;
    this.lastRaw = null;
    this.physics = new HandPhysics();
    this.enabled = true; // physics checks on/off (for comparison)
    // 'motion': HandMotion (rotation + shape easing, turn cap, relaxed fallback); 'filter': the older
    // per-point One-Euro + frozen hold. Compared in research/tools/handgt.mjs.
    this.mode = 'motion';
    this.motion = new HandMotion();
    this.vetoRoll = true; // drop palms the forearm can't roll to (see handmotion.forearmRoll)
    this.stats = { rejectFar: 0, reacquire: 0 };
  }

  static forearm(body, side) {
    const bw = body?.raw?.world ?? body?.world; // unfiltered: the filtered forearm lags fast moves
    if (!bw) return null;
    const [e, wr] = side === 'left' ? [LM.lElbow, LM.lWrist] : [LM.rElbow, LM.rWrist];
    if ((bw[e].visibility ?? 1) < 0.5 || (bw[wr].visibility ?? 1) < 0.5) return null;
    return { x: bw[wr].x - bw[e].x, y: bw[wr].y - bw[e].y, z: bw[wr].z - bw[e].z };
  }

  // raw: { left?: {world: 21×{x,y,z}, image: 21×{x,y}}, right?: ... } — only processed when it changes.
  // body (optional): current body pose: bounds the wrist angle, gates re-acquisition, carries held hands.
  // now: clock in ms (defaults to performance.now(); replays pass their own).
  update(raw, dt, body = null, now = performance.now()) {
    const renderDt = Math.min(dt, 0.1);
    const fresh = raw !== this.lastRaw;
    this.lastRaw = raw;
    // Filter step = time between camera results, not between render frames.
    if (fresh) { dt = this.lastFreshT ? Math.min((now - this.lastFreshT) / 1000, 0.1) : dt; this.lastFreshT = now; }
    for (const side of ['left', 'right']) {
      const forearm = HandState.forearm(body, side);
      let h = fresh ? raw?.[side] : null;
      if (h && body) {
        // Re-acquire gate: the hand must sit near the body's wrist in the image.
        // Compared with the unfiltered body wrist (the filtered one lags behind fast hands).
        const bim = body.raw?.image ?? body.image;
        const bw = bim[side === 'left' ? LM.lWrist : LM.rWrist];
        if (Math.hypot(h.image[0].x - bw.x, h.image[0].y - bw.y) > 0.15) { h = null; this.stats.rejectFar++; }
      }
      if (h && this.enabled) {
        const res = this.physics.check(side, h.world, forearm);
        h = res.world ? { ...h, world: res.world } : null; // impossible frame: dropped
      }
      if (h?.label && this.checkLabel) {
        // MediaPipe's handedness label for this side settles on one value (which one depends on its
        // mirroring convention, so it's learned). The odd label out = a mirrored fit: dropped.
        // Offline on the 2026-12-01 session: ~10% of detections, 40-60% of the >100° palm jumps.
        const c = this.labels[side]; c[h.label] = (c[h.label] ?? 0) + 1;
        const tot = Object.values(c).reduce((a, b) => a + b, 0), top = Object.entries(c).sort((a, b) => b[1] - a[1])[0];
        if (tot >= 15 && top[1] / tot > 0.7 && h.label !== top[0]) { h = null; this.stats.rejectLabel = (this.stats.rejectLabel ?? 0) + 1; }
      }
      if (h && this.vetoRoll && body) {
        // A palm only reachable by rolling the forearm past its stops = a back/palm swap: dropped.
        const bw = body.raw?.world ?? body.world;
        if (bw && rollImpossible(forearmRoll(bw, h.world, side))) { h = null; this.stats.rejectRoll = (this.stats.rejectRoll ?? 0) + 1; }
      }
      if (fresh && !h) this.pending[side] = 0;
      if (h && this.out[side]?.stale) {
        // Coming back after a loss: wait for 2 consistent frames (first frames are often wrong,
        // including back/palm swapped): consecutive frames must also agree on the palm (< 60°).
        const q = palmQuat(h.world, side), pq = this.pendingQ[side];
        if (pq && qangle(pq, q) > 60) this.pending[side] = 0;
        this.pendingQ[side] = q;
        if (++this.pending[side] < this.reacquireFrames) h = null; else { this.pending[side] = 0; this.stats.reacquire++; }
      }
      if (this.mode === 'motion') {
        if (h) { this.lastSeen[side] = now; this.held[side] = null; }
        const m = this.motion.step(side, h ? h.world : null, forearm, now, renderDt);
        if (m) {
          const prev = this.out[side];
          const g = h ? classifyHand(m.world) : null;
          this.out[side] = { world: m.world, image: h?.image ?? prev?.image, gesture: g ? this.stable[side].push(g.name) : prev?.gesture ?? 'none',
            ext: g ? g.ext : prev?.ext, stale: !m.live, relax: m.relax, forearm };
        }
        continue;
      }
      if (h) {
        // No filter reset on re-acquire: the hand glides from its held pose to the new one.
        this.lastSeen[side] = now;
        this.held[side] = null;
        const world = this.filters[side].apply(h.world, dt);
        const g = classifyHand(world);
        this.out[side] = { world, image: h.image, gesture: this.stable[side].push(g.name), ext: g.ext, stale: false, forearm };
      } else if (this.out[side] && now - this.lastSeen[side] > 250) {
        // Lost: keep the last pose and gesture, carried along by the forearm (not frozen in space).
        if (!this.held[side]) { this.held[side] = { world: this.out[side].world, forearm: this.out[side].forearm }; this.pending[side] = 0; }
        const hd = this.held[side];
        const world = hd.forearm && forearm ? rotateBetween(hd.world, hd.forearm, forearm) : hd.world;
        this.out[side] = { ...this.out[side], world, stale: true };
      }
    }
    return this.out;
  }
}

