// Hand motion model: turns gappy, noisy hand measurements into motion that looks like a real hand.
//
// A hand = palm rotation R (where it faces) + finger shape L (the 21 points in the palm's own frame).
// The two move differently, so they're smoothed separately:
//  - Rotation: eases toward the target with a time constant that shrinks as the error grows (small
//    wobble = noise, heavily smoothed; a real turn = followed quickly), plus a turn-speed cap so a
//    bad frame can never make the hand teleport.
//  - Shape: each point eases toward its target the same way (finger noise is millimetres, a fist
//    closing is centimetres).
// Between measurements the target is the last good one, carried along by the forearm. When the hand
// stays lost, the target drifts to a natural pose instead of freezing: the hand continues the
// forearm (palm keeps facing roughly the same way) with the fingers relaxed (the hand's own average
// shape). When it's found again, the same easing glides it back: nothing snaps.
//
// Axes: camera (x = image right, y = down, z = away), like MediaPipe hand world landmarks.

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const len = (a) => Math.hypot(a.x, a.y, a.z);
const norm = (a) => { const l = len(a) || 1; return { x: a.x / l, y: a.y / l, z: a.z / l }; };
const mul = (a, s) => ({ x: a.x * s, y: a.y * s, z: a.z * s });
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const DEG = 180 / Math.PI;

// ---------- quaternions [w, x, y, z] ----------
function quatFromBasis(X, Y, Z) { // columns of a rotation matrix
  const m00 = X.x, m01 = Y.x, m02 = Z.x, m10 = X.y, m11 = Y.y, m12 = Z.y, m20 = X.z, m21 = Y.z, m22 = Z.z;
  const tr = m00 + m11 + m22;
  let q;
  if (tr > 0) { const s = Math.sqrt(tr + 1) * 2; q = [0.25 * s, (m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s]; }
  else if (m00 > m11 && m00 > m22) { const s = Math.sqrt(1 + m00 - m11 - m22) * 2; q = [(m21 - m12) / s, 0.25 * s, (m01 + m10) / s, (m02 + m20) / s]; }
  else if (m11 > m22) { const s = Math.sqrt(1 + m11 - m00 - m22) * 2; q = [(m02 - m20) / s, (m01 + m10) / s, 0.25 * s, (m12 + m21) / s]; }
  else { const s = Math.sqrt(1 + m22 - m00 - m11) * 2; q = [(m10 - m01) / s, (m02 + m20) / s, (m12 + m21) / s, 0.25 * s]; }
  return qnorm(q);
}
const qnorm = (q) => { const l = Math.hypot(...q) || 1; return q.map((v) => v / l); };
const qmul = (a, b) => [
  a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
  a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
  a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
  a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0]];
function qrot(q, v) { // rotate vector
  const [w, x, y, z] = q;
  const tx = 2 * (y * v.z - z * v.y), ty = 2 * (z * v.x - x * v.z), tz = 2 * (x * v.y - y * v.x);
  return { x: v.x + w * tx + (y * tz - z * ty), y: v.y + w * ty + (z * tx - x * tz), z: v.z + w * tz + (x * ty - y * tx) };
}
const qinvrot = (q, v) => qrot([q[0], -q[1], -q[2], -q[3]], v);
export function qangle(a, b) { return 2 * Math.acos(clamp(Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]), 0, 1)) * DEG; }
function slerp(a, b, t) {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  if (d < 0) { b = b.map((v) => -v); d = -d; }
  if (d > 0.9995) return qnorm(a.map((v, i) => v + (b[i] - v) * t));
  const th = Math.acos(d), s = Math.sin(th);
  return a.map((v, i) => (v * Math.sin((1 - t) * th) + b[i] * Math.sin(t * th)) / s);
}
function qbetween(a, b) { // shortest rotation taking direction a onto b
  const u = norm(a), v = norm(b), c = dot(u, v);
  if (c < -0.9999) { const ax = norm(Math.abs(u.x) < 0.9 ? cross(u, { x: 1, y: 0, z: 0 }) : cross(u, { x: 0, y: 1, z: 0 })); return [0, ax.x, ax.y, ax.z]; }
  const k = cross(u, v);
  return qnorm([1 + c, k.x, k.y, k.z]);
}

// Palm frame as a rotation: X = fwd (wrist -> middle knuckle), Y = across, Z = palm normal.
// (Same normal convention as handphysics.palmFrame: out of the palm for both hands.)
export function palmQuat(w, side) {
  const a = sub(w[5], w[0]), b = sub(w[17], w[0]);
  const n = norm(side === 'right' ? cross(a, b) : cross(b, a));
  const f0 = sub(w[9], w[0]);
  const f = norm(sub(f0, mul(n, dot(f0, n))));
  return quatFromBasis(f, cross(n, f), n);
}

// Forearm roll of a palm, relative to the arm's own plane (shoulder-elbow-wrist), signed so both
// sides read the same: ~0..180° are poses a forearm can reach, about -150..-60° are not (it would
// take a roll past the pronation/supination stops). Measured on 6 sessions with the elbow bent
// > 35° (research/tools/rollcheck.mjs): 0-2% of raw palms land there, nearly all back/palm swaps.
// bw: body world landmarks (33, MediaPipe layout). Returns null when the arm can't tell.
export function forearmRoll(bw, hand, side) {
  const [S, E, W] = side === 'left' ? [11, 13, 15] : [12, 14, 16];
  if ([S, E, W].some((i) => (bw[i].visibility ?? 1) < 0.5)) return null;
  const f = norm(sub(bw[W], bw[E])), u = sub(bw[E], bw[S]);
  const bend = Math.acos(clamp(dot(norm(u), f), -1, 1)) * DEG;
  if (bend < 35) return null; // straight arm: the shoulder can add any roll
  const r = sub(u, mul(f, dot(u, f)));
  if (len(r) < 1e-3) return null;
  const ref = norm(r), ref2 = cross(f, ref);
  const n = qrot(palmQuat(hand, side), { x: 0, y: 0, z: 1 });
  const phi = Math.atan2(dot(n, ref2), dot(n, ref)) * DEG;
  return side === 'left' ? -phi : phi;
}
export const rollImpossible = (roll) => roll != null && roll > -150 && roll < -60;

export const MOTION_DEFAULTS = {
  rotSlow: 0.12,  // s: rotation time constant for small errors (noise)
  rotFast: 0.035, // s: ... for large errors (real turns, re-acquire)
  rotErr: 25,     // °: error scale between the two
  maxTurn: 480,   // °/s: turn-speed cap: no palm pops (research/tools/handgt.mjs), a flip can't teleport
  // Fingers: MediaPipe's finger noise is bigger than it looks (a few mm per frame, more in blur), so
  // small changes are smoothed hard; a real fist/open (5+ cm) still runs at the fast time constant.
  // research/tools/handgt.mjs 2026-12-01: fingertip jitter 1.8 -> 0.6 mm/tick (s1), 2.3 -> 0.9 (s4), and
  // finger bend vs ExMR slightly better (18.3 -> 17.9°, s3 17.2 -> 16.9°): the noise was the error.
  shapeSlow: 0.25, shapeFast: 0.025, shapeErr: 0.04, // s, s, m
  maxTip: 0.6,    // m/s: fingertip speed cap within the palm (a fist still closes in ~0.2 s)
  holdFor: 0.25,  // s after the last measurement: target = last pose carried by the forearm
  relaxIn: 1.0,   // s over which a lost hand drifts to the natural pose
  templateTau: 4, // s: the relaxed shape = slow average of the hand's measured shapes
  // Back/palm swaps: MediaPipe often mistakes the back of the hand for the palm (a ~180° roll about
  // the forearm, usually gone 1-5 frames later). A wrist can't roll that far in one frame, so a jump
  // bigger than flipDeg is ignored until the new orientation has held steady for flipConfirm.
  flipDeg: 100,   // °: jump vs the current target that counts as a suspected swap
  flipConfirm: 0.4, // s: how long the new orientation must persist to be believed
};

export class HandMotion {
  constructor(params = {}) {
    this.P = { ...MOTION_DEFAULTS, ...params };
    this.s = { left: null, right: null };
  }

  // meas: accepted measurement (21 points) or null; forearm: elbow->wrist (camera axes) or null.
  // Returns { world, live, relax } or null before the first measurement.
  step(side, meas, forearm, now, dt) {
    const P = this.P;
    let s = this.s[side];
    if (meas && s && P.flipDeg < 180 && (now - s.mT) / 1000 <= P.holdFor) {
      const q = palmQuat(meas, side);
      const ref = forearm && s.mFore ? qmul(qbetween(s.mFore, forearm), s.mq) : s.mq;
      if (qangle(ref, q) > P.flipDeg) {
        // Suspected swap: believe it only once it has stayed consistent for flipConfirm.
        if (!s.alt || qangle(s.alt.q, q) > 45) s.alt = { q, t0: now }; else s.alt.q = q;
        if ((now - s.alt.t0) / 1000 < P.flipConfirm) {
          // The hand is still there, only its orientation is doubtful: keep it live, carried by the
          // forearm, instead of letting it age into "lost" (which would switch this gate off).
          meas = null; this.rejected = (this.rejected ?? 0) + 1;
          s.mq = ref; s.mFore = forearm ?? s.mFore; s.mT = now;
        } else s.alt = null;
      } else s.alt = null;
    }
    if (meas) {
      const q = palmQuat(meas, side), w0 = meas[0];
      const L = meas.map((p) => qinvrot(q, sub(p, w0)));
      if (!s) s = this.s[side] = { q, L, tmpl: L.map((p) => ({ ...p })) };
      s.mq = q; s.mL = L; s.mFore = forearm; s.mT = now;
      const k = 1 - Math.exp(-dt / P.templateTau);
      s.tmpl = s.tmpl.map((p, i) => ({ x: p.x + (L[i].x - p.x) * k, y: p.y + (L[i].y - p.y) * k, z: p.z + (L[i].z - p.z) * k }));
    }
    if (!s) return null;

    // Target: the last measurement, carried by the forearm while lost, then easing to natural.
    const age = (now - s.mT) / 1000;
    let tq = s.mq, tL = s.mL, relax = 0;
    if (age > 0 && forearm && s.mFore) tq = qmul(qbetween(s.mFore, forearm), s.mq);
    if (age > P.holdFor) {
      relax = clamp((age - P.holdFor) / P.relaxIn, 0, 1);
      relax = relax * relax * (3 - 2 * relax); // smoothstep
      if (forearm) {
        // Natural: fingers continue the forearm, palm normal as close as possible to where it was.
        const f = norm(forearm), n0 = qrot(tq, { x: 0, y: 0, z: 1 });
        let n = sub(n0, mul(f, dot(n0, f)));
        n = len(n) > 1e-3 ? norm(n) : qrot(tq, { x: 0, y: 1, z: 0 });
        tq = slerp(tq, quatFromBasis(f, cross(n, f), n), relax);
      }
      tL = tL.map((p, i) => ({ x: p.x + (s.tmpl[i].x - p.x) * relax, y: p.y + (s.tmpl[i].y - p.y) * relax, z: p.z + (s.tmpl[i].z - p.z) * relax }));
    }

    // Rotation: error-adaptive easing + turn-speed cap.
    const err = qangle(s.q, tq);
    if (err > 1e-3) {
      const tau = P.rotFast + (P.rotSlow - P.rotFast) * Math.exp(-err / P.rotErr);
      let stepDeg = err * (1 - Math.exp(-dt / tau));
      stepDeg = Math.min(stepDeg, P.maxTurn * dt);
      s.q = qnorm(slerp(s.q, tq, stepDeg / err));
    }
    // Shape: per point, same idea.
    s.L = s.L.map((p, i) => {
      const t = tL[i], e = Math.hypot(t.x - p.x, t.y - p.y, t.z - p.z);
      const tau = P.shapeFast + (P.shapeSlow - P.shapeFast) * Math.exp(-e / P.shapeErr);
      const k = Math.min(1 - Math.exp(-dt / tau), e > 1e-9 ? (P.maxTip * dt) / e : 1);
      return { x: p.x + (t.x - p.x) * k, y: p.y + (t.y - p.y) * k, z: p.z + (t.z - p.z) * k };
    });
    return { world: s.L.map((p) => qrot(s.q, p)), live: age <= P.holdFor, relax, q: s.q };
  }
}
