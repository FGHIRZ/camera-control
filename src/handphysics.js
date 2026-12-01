// Anatomical plausibility for tracked hands (MediaPipe 21-point layout, camera axes:
// x = image right, y = down, z = away from camera).
//
// A single camera can't tell a hand tilted toward it from the same hand tilted away (depth mirror),
// so hand models sometimes return mirrored or flipped hands. Real hands obey rules we can check:
//  1. Chirality: fingers only curl toward the palm. Curled fingers bending out of the back of the
//     hand = depth is mirrored -> flip z.
//  2. Wrist range: the hand can't point more than ~100° away from the forearm -> reject the frame.
//  3. Angular speed: a hand doesn't spin 90° between two frames -> ignore until it persists.
//  4. Joint limits: PIP/DIP are hinges bending toward the palm; MCP has limited flexion and spread.

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const add = (a, b) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const mul = (a, s) => ({ x: a.x * s, y: a.y * s, z: a.z * s });
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const len = (a) => Math.hypot(a.x, a.y, a.z);
const norm = (a) => { const l = len(a) || 1; return { x: a.x / l, y: a.y / l, z: a.z / l }; };
const DEG = Math.PI / 180;

// Optional sink for measured joint angles (tuning): set to an array to record [finger, joint, flex°, spread°].
export let angleLog = null;
export const setAngleLog = (a) => { angleLog = a; };

export const FINGERS = [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [17, 18, 19, 20]];

// Palm frame. For both hands: `fwd` = wrist -> middle knuckle, `normal` = out of the palm.
export function palmFrame(w, side) {
  const a = sub(w[5], w[0]), b = sub(w[17], w[0]);
  const normal = norm(side === 'right' ? cross(a, b) : cross(b, a));
  const fwd = norm(sub(w[9], w[0]));
  const across = norm(cross(normal, fwd)); // completes a right-handed frame
  return { normal, fwd, across, size: len(sub(w[9], w[0])) || 0.08 };
}

// 1. How strongly curled fingers bend toward the back of the hand (> 0 means impossible).
export function backBend(w, side) {
  const { normal, size } = palmFrame(w, side);
  let back = 0;
  for (const [, mcp, , tip] of FINGERS.slice(1)) {
    const d = dot(sub(w[tip], w[mcp]), normal) / size; // + toward palm side
    back += Math.max(0, -d);
  }
  return back;
}

export const mirrorDepth = (w) => w.map((p) => ({ ...p, z: -p.z }));

// 4. Clamp every finger to its joint limits; returns [corrected points, number of joints clamped].
// Each finger bends around the palm's lateral axis (its hinge): flex = rotation around the hinge
// (+ = toward the palm), spread = sideways tilt out of the bending plane. Stable at any curl.
// The thumb moves on a saddle joint that doesn't fit a hinge, so it isn't clamped.
export const LIMITS = { // degrees: [flexMin, flexMax, spreadMax] for MCP, PIP, DIP
  MCP: [-35, 100, 35], PIP: [-10, 120, 20], DIP: [-25, 100, 20],
};
export function clampJoints(w, side) {
  const out = w.map((p) => ({ ...p }));
  const { normal, fwd } = palmFrame(w, side);
  const hinge = norm(cross(fwd, normal)); // rotating fwd +90° around it gives the palm normal
  const lims = [LIMITS.MCP, LIMITS.PIP, LIMITS.DIP];
  let clamped = 0;
  FINGERS.forEach((chain, f) => {
    if (f === 0) return; // thumb
    let prevDir = fwd;
    for (let k = 0; k < 3; k++) {
      const a = chain[k], b = chain[k + 1];
      const bone = sub(w[b], w[a]);
      const L = len(bone) || 1e-6;
      const u = norm(sub(prevDir, mul(hinge, dot(prevDir, hinge)))); // previous bone, in the bend plane
      const n = cross(hinge, u);                                       // + flex direction
      let flex = Math.atan2(dot(bone, n), dot(bone, u));
      let spread = Math.asin(Math.max(-1, Math.min(1, dot(bone, hinge) / L)));
      if (angleLog) angleLog.push([f, k, flex / DEG, spread / DEG]);
      const lim = lims[k];
      const f0 = flex, s0 = spread;
      // Bent backwards past the limit: the webcam saw this finger's depth mirrored (palm-facing
      // fingers bend almost purely in depth). Mirror the bend to the palm side, then clamp.
      if (flex < lim[0] * DEG) flex = -flex;
      flex = Math.max(lim[0] * DEG, Math.min(lim[1] * DEG, flex));
      spread = Math.max(-lim[2] * DEG, Math.min(lim[2] * DEG, spread));
      if (Math.abs(f0 - flex) > 1e-3 || Math.abs(s0 - spread) > 1e-3) clamped++;
      const cs = Math.cos(spread);
      const dir = norm(add(add(mul(u, Math.cos(flex) * cs), mul(n, Math.sin(flex) * cs)), mul(hinge, Math.sin(spread))));
      out[b] = add(out[a], mul(dir, L));
      prevDir = dir;
    }
  });
  return [out, clamped];
}

// Angle between two palm frames (degrees), using the in-palm direction and the palm normal.
export function frameAngle(f1, f2) {
  const c1 = Math.acos(Math.max(-1, Math.min(1, dot(f1.fwd, f2.fwd))));
  const c2 = Math.acos(Math.max(-1, Math.min(1, dot(f1.normal, f2.normal))));
  return Math.max(c1, c2) / DEG;
}

// Full check for one hand. `forearm`: unit vector elbow -> wrist in the same axes (or null).
// `prev`: last accepted frame for this hand. Returns { world, verdict } where verdict is one of
// 'ok' | 'flipped' (mirror fixed) | 'reject-wrist' | 'reject-spin' (caller keeps the previous hand).
export class HandPhysics {
  constructor() { this.prev = {}; this.spinCount = {}; this.stats = { ok: 0, flipped: 0, rejectWrist: 0, rejectSpin: 0, clamped: 0 }; }

  check(side, w, forearm) {
    // 1+2. Mirror check: compare both depth hypotheses on both rules (fingers bend toward the palm,
    // hand within ~100° of the forearm) and keep the more plausible one. Judging the fingers alone
    // used to flip hands that point at the camera, which then failed the wrist check.
    let verdict = 'ok';
    const fa = forearm && norm(forearm);
    const wristAng = (W) => (fa ? Math.acos(Math.max(-1, Math.min(1, dot(palmFrame(W, side).fwd, fa)))) / DEG : 0);
    const cost = (W) => backBend(W, side) + Math.max(0, wristAng(W) - 80) / 40;
    const flippedW = mirrorDepth(w);
    const c0 = cost(w), c1 = cost(flippedW);
    if (c0 > 0.25 && c1 < c0 * 0.5) { w = flippedW; verdict = 'flipped'; }
    const frame = palmFrame(w, side);

    // 2. Wrist range vs the forearm.
    if (fa) {
      const ang = wristAng(w);
      if (ang > 100) { this.stats.rejectWrist++; return { world: null, verdict: 'reject-wrist', angle: ang }; }
    }

    // 3. Angular speed: a >90° jump must persist 3 frames before we believe it.
    const p = this.prev[side];
    if (p && frameAngle(p, frame) > 90) {
      this.spinCount[side] = (this.spinCount[side] || 0) + 1;
      if (this.spinCount[side] < 3) { this.stats.rejectSpin++; return { world: null, verdict: 'reject-spin' }; }
    }
    this.spinCount[side] = 0;
    this.prev[side] = frame;

    // 4. Joint limits.
    const [clampedW, n] = clampJoints(w, side);
    this.stats.clamped += n;
    this.stats[verdict === 'flipped' ? 'flipped' : 'ok']++;
    return { world: clampedW, verdict };
  }
}
