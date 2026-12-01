// Gesture layer: turns filtered pose landmarks into a game-agnostic "action bus".
//
// Coordinates:
//  - image landmarks: x,y in [0,1] (y down), raw (unmirrored) camera frame
//  - world landmarks: metres, origin between the hips, x = person's LEFT, y = DOWN, z = AWAY from camera
//
// Tuned on a real recording (see APPROACH.md, "Tuning notes"). Key lessons:
//  - MediaPipe depth (z) drifts as you move around the room -> every "neutral" value is an
//    adaptive baseline that follows you slowly, and quickly while you're inside the dead zone.
//  - Distances in the image change with your distance to the camera -> everything is normalised
//    by torso length (shoulders-to-hips, in the image).
//  - Hop and attack are detected from velocities, not positions, so they need no baseline.

import { LM } from './landmarks.js';

const clamp = (v, a = -1, b = 1) => Math.max(a, Math.min(b, v));
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const DEG = 180 / Math.PI;
// Analog axis with dead zone: 0 inside `dead`, ramps to ±1 at `full`.
const axis = (v, dead, full) => {
  const s = Math.sign(v), m = Math.abs(v);
  return m < dead ? 0 : s * clamp((m - dead) / (full - dead), 0, 1);
};
const angle = (a, b, c) => {
  const ab = { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
  const cb = { x: c.x - b.x, y: c.y - b.y, z: c.z - b.z };
  const d = (ab.x * cb.x + ab.y * cb.y + ab.z * cb.z) / (Math.hypot(ab.x, ab.y, ab.z) * Math.hypot(cb.x, cb.y, cb.z) + 1e-6);
  return Math.acos(clamp(d)) * DEG;
};

export function emptyActions() {
  return {
    moveX: 0, moveY: 0, turn: 0, sprint: false,
    jump: false, crouch: false, attack: false, block: false,
    cast: false, castRelease: false, shout: false,
  };
}

// Thresholds. Units: degrees for pitch/tilt, shoulder-depth ratio for twist,
// torso-lengths (/s) for everything measured in the image.
export const TUNING = {
  pitchDead: 6, pitchFull: 15,      // lean forward/back
  tiltDead: 3.5, tiltFull: 9,       // lean sideways
  twistDead: 0.25, twistFull: 0.6,  // shoulder twist
  kneeLift: 0.12,                   // knee height difference for a march step
  hopHip: 1.5, hopShoulder: 1.4,    // upward speed of hips and shoulders
  crouchOn: 0.35, crouchOff: 0.25,  // shoulder drop
  swing: 3.0,                       // right wrist speed
  reachOn: 0.28, reachOff: 0.18,    // left wrist ahead of shoulder (metres)
  backDead: 0.08, backFull: 0.18,   // upper body shrink in the image (lean / step back)
  backTau: 6,
  armActive: 0.5,                   // arm speed (torso-lengths/s) above which lean-walking is ignored
  bounceAmp: 0.035, bounceRev: 3,   // hip bounce: min swing between peaks (torso lengths), reversals per 1.5 s
  fastTau: 2.5, slowTau: 25,        // baseline adaptation (seconds)
};

export class GestureEngine {
  constructor() {
    this.settings = {
      lean: true, march: true, twist: true, sensitivity: 1,
      invertStrafe: false, invertTurn: false, invertLean: false,
    };
    this.T = { ...TUNING };
    this.base = null;
    this.calib = { samples: [], until: 0 };
    this.prev = null;
    this.kneeState = 0;
    this.hipHist = [];
    this.steps = [];
    this.cool = { jump: 0, attack: 0, shout: 0 };
    this.lastCrouch = -1e9;
    this.crouching = false;
    this.casting = false;
    this.meters = {};
    this.autoCalibrated = false;
    this.stableSince = 0;
  }

  startCalibration(seconds = 2, now = performance.now()) {
    this.calib = { samples: [], until: now + seconds * 1000, len: seconds * 1000 };
  }
  isCalibrating(now = performance.now()) { return now < this.calib.until; }
  get calibrating() { return this.isCalibrating(); }
  get calibProgress() {
    const left = this.calib.until - performance.now();
    return left > 0 ? 1 - left / (this.calib.len || 2000) : 1;
  }

  measure(pose) {
    const w = pose.world, im = pose.image;
    const shW = mid(w[LM.lShoulder], w[LM.rShoulder]);
    const hpW = mid(w[LM.lHip], w[LM.rHip]);
    const shI = mid(im[LM.lShoulder], im[LM.rShoulder]);
    const hpI = mid(im[LM.lHip], im[LM.rHip]);
    const tl = Math.max(Math.hypot(shI.x - hpI.x, shI.y - hpI.y), 0.05);
    const sw = dist(w[LM.lShoulder], w[LM.rShoulder]) || 0.35;
    return {
      // + = upper body tilted toward the camera
      // (measured against the spine's length in the frontal plane, so sideways lean doesn't leak in)
      pitch: Math.atan2(-(shW.z - hpW.z), Math.hypot(shW.y - hpW.y, shW.x - hpW.x)) * DEG,
      // + = leaning to the person's left
      tilt: Math.atan2(shI.x - hpI.x, hpI.y - shI.y) * DEG,
      // + = twisted to the person's left (right shoulder comes forward)
      twist: (w[LM.lShoulder].z - w[LM.rShoulder].z) / sw,
      shy: shI.y, hy: hpI.y, tl,
      // shoulder width in the image (kept for reference; raised arms pull the shoulders in)
      sw: Math.hypot(im[LM.lShoulder].x - im[LM.rShoulder].x, im[LM.lShoulder].y - im[LM.rShoulder].y),
      // hip width in the image: shrinks when you step back, unaffected by the arms
      hw: Math.hypot(im[LM.lHip].x - im[LM.rHip].x, im[LM.lHip].y - im[LM.rHip].y),
      // face visible? (MediaPipe's nose/eyes confidence collapses when you face away)
      face: Math.max(im[LM.nose].visibility ?? 1, im[2].visibility ?? 1, im[5].visibility ?? 1),
      // + = right knee higher than left
      kd: (im[LM.lKnee].y - im[LM.rKnee].y) / tl,
      kvis: Math.min(im[LM.lKnee].visibility, im[LM.rKnee].visibility),
      lw: { x: im[LM.lWrist].x, y: im[LM.lWrist].y },
      rw: { x: im[LM.rWrist].x, y: im[LM.rWrist].y },
      rs: { x: im[LM.rShoulder].x, y: im[LM.rShoulder].y },
      ls: { x: im[LM.lShoulder].x, y: im[LM.lShoulder].y },
    };
  }

  // Move each baseline toward the current value: fast inside the dead zone, slow outside.
  adapt(key, cur, dead, dt) {
    const d = cur - this.base[key];
    const tau = Math.abs(d) < dead ? this.T.fastTau : this.T.slowTau;
    this.base[key] += d * (1 - Math.exp(-dt / tau));
  }

  update(pose, dt, now = performance.now()) {
    const a = emptyActions();
    if (!pose) { this.stableSince = 0; this.meters = {}; this.prev = null; this.lastPose = null; return a; }
    // The render loop runs faster than the camera: on a repeated frame, hold the previous
    // state (minus one-shot events) instead of measuring zero velocity.
    if (pose === this.lastPose && this.lastActions) {
      return { ...this.lastActions, attack: false, jump: false, shout: false };
    }
    this.lastPose = pose;
    dt = Math.max(dt, 1e-3);

    const m = this.measure(pose);
    const prev = this.prev;
    this.prev = m;

    // Calibration: average measurements while the user stands still.
    if (this.isCalibrating(now)) { this.calib.samples.push(m); return a; }
    if (this.calib.samples.length) {
      const s = this.calib.samples, n = s.length;
      const avg = (k) => s.reduce((acc, v) => acc + v[k], 0) / n;
      this.base = { pitch: avg('pitch'), tilt: avg('tilt'), twist: avg('twist'), shy: avg('shy'), tl: avg('tl'), sw: avg('sw'), hw: avg('hw') };
      this.calib.samples = [];
      this.onCalibrated?.();
    }
    if (!this.base) {
      // Auto-calibrate once the user has been visible for 1.5 s.
      if (!this.stableSince) this.stableSince = now;
      if (!this.autoCalibrated && now - this.stableSince > 1500) {
        this.autoCalibrated = true;
        this.startCalibration(2, now);
        this.onAutoCalibrate?.();
      }
      return a;
    }

    const S = this.settings, T = this.T, b = this.base, k = 1 / S.sensitivity;
    const w = pose.world;

    // --- Arms first (they gate other detectors) ----------------------------
    const nose = w[LM.nose];
    const lw = w[LM.lWrist], rw = w[LM.rWrist];
    const ls = w[LM.lShoulder], rs = w[LM.rShoulder];
    const shY = (ls.y + rs.y) / 2, shZ = (ls.z + rs.z) / 2;

    const handsUp = lw.y < nose.y - 0.1 && rw.y < nose.y - 0.1;
    if (handsUp && now > this.cool.shout) { a.shout = true; this.cool.shout = now + 2000; }

    a.block = !handsUp && lw.y < shY + 0.05 && rw.y < shY + 0.05 &&
      lw.z < shZ - 0.1 && rw.z < shZ - 0.1 && dist(lw, rw) < 0.4;

    // Cast: left arm straight, raised, pointing at the camera (with hysteresis).
    const reach = ls.z - lw.z;
    const straight = angle(ls, w[LM.lElbow], lw) > 140;
    const raised = lw.y - nose.y < 0.2;
    if (!this.casting) this.casting = reach > T.reachOn * k && straight && raised && !a.block && !handsUp;
    else this.casting = reach > T.reachOff * k && !a.block && !handsUp;
    a.cast = this.casting;

    // Wrist speeds in torso-lengths/s (image), scale-free.
    let vR = 0, vL = 0, vHip = 0, vSh = 0;
    if (prev) {
      // Wrist speed relative to its shoulder, so twisting / swaying the torso doesn't count.
      const rel = (wNow, wPrev, sNow, sPrev) =>
        Math.hypot((wNow.x - sNow.x) - (wPrev.x - sPrev.x), (wNow.y - sNow.y) - (wPrev.y - sPrev.y)) / dt / prev.tl;
      vR = rel(m.rw, prev.rw, m.rs, prev.rs);
      vL = rel(m.lw, prev.lw, m.ls, prev.ls);
      vHip = -(m.hy - prev.hy) / dt / prev.tl; // + = moving up
      vSh = -(m.shy - prev.shy) / dt / prev.tl;
    }
    if (!handsUp && !a.block && vR > T.swing * k && vL < vR * 0.6 && now > this.cool.attack) {
      a.attack = true; this.cool.attack = now + 650; // one slash = wind-up + strike
    }

    const armBusy = handsUp || a.block || a.cast;
    // Arm activity (torso-lengths/s, smoothed ~0.4 s) and raised arms: both distort the torso
    // measurements locomotion relies on (recorded: arm movement read as walking 96-99% of the time).
    this.armAct = (this.armAct ?? 0) + (Math.max(vR, vL) - (this.armAct ?? 0)) * (1 - Math.exp(-dt / 0.4));
    const armsUp = lw.y < shY || rw.y < shY;
    const armsBusyLoco = armBusy || armsUp || this.armAct > T.armActive;
    // Facing away: torso depth / twist readings are unreliable, don't drive locomotion from them.
    const facingAway = m.face < 0.5;

    // --- Vertical: crouch / jump --------------------------------------------
    const drop = (m.shy - b.shy) / b.tl; // + = shoulders lower than neutral
    this.crouching = this.crouching ? drop > T.crouchOff * k : drop > T.crouchOn * k;
    a.crouch = this.crouching;
    if (a.crouch) this.lastCrouch = now;

    if (!handsUp && !a.crouch && now - this.lastCrouch > 500 &&
        vHip > T.hopHip * k && vSh > T.hopShoulder * k && now > this.cool.jump) {
      a.jump = true; this.cool.jump = now + 800;
    }

    // --- Locomotion -----------------------------------------------------------
    const dPitch = (m.pitch - b.pitch) * (S.invertLean ? -1 : 1);
    const dTilt = (m.tilt - b.tilt) * (S.invertStrafe ? -1 : 1);
    const dTwist = (m.twist - b.twist) * (S.invertTurn ? -1 : 1);

    if (S.twist && !handsUp && !facingAway) a.turn = -axis(dTwist, T.twistDead * k, T.twistFull * k); // twist left = turn left
    const hopping = Math.abs(vHip) > 1;
    if (S.lean && !a.crouch && !handsUp && !hopping && !facingAway) {
      // Pointing / raising / moving arms shifts the measured spine angle: widen the dead zone then.
      // Sideways lean also corrupts the depth-based pitch (seen in recordings): widen with |tilt|.
      // Moving / raising arms fakes -17..-20° of lean (recorded), so lean-walking pauses then.
      // Same when the hips are turned toward a profile: depth-based pitch is meaningless sideways.
      const hipTurn = Math.abs(w[LM.lHip].z - w[LM.rHip].z) / (dist(w[LM.lHip], w[LM.rHip]) || 0.2);
      const tiltLeak = 1.6 * Math.max(0, Math.abs(dTilt) - 1);
      a.moveY = armsBusyLoco || hipTurn > 0.35 ? 0 : axis(dPitch, T.pitchDead * k + tiltLeak, T.pitchFull * k + tiltLeak);
      a.moveX = -axis(dTilt, T.tiltDead * k, T.tiltFull * k); // lean to your right = strafe right
      a.moveX *= 1 - Math.abs(a.turn); // twisting also shifts the shoulders sideways
      // Backward: the camera can't see a backward lean in depth, but the body shrinks in the image
      // when you step back. Hip width (arms can't change it). Not while twisting or moving arms.
      // Hips turned toward a profile also shrink the hip width: skip then.
      if (a.moveY <= 0 && a.turn === 0 && !armsBusyLoco && !this.bouncing && hipTurn < 0.35) {
        const shrink = 1 - m.hw / b.hw;
        a.moveY = Math.min(a.moveY, -axis(Math.max(shrink, 0), T.backDead * k, T.backFull * k));
      }
    }

    // March in place, two detectors:
    //  1. knees alternate (needs knees clearly in frame): a step = knee difference crossing the threshold
    //  2. hips bounce up and down (works when only the upper body is visible): count reversals
    if (S.march && m.kvis > 0.5) {
      const st = m.kd > T.kneeLift * k ? 1 : m.kd < -T.kneeLift * k ? -1 : 0;
      if (st !== 0 && st !== this.kneeState) { this.steps.push(now); this.kneeState = st; }
    }
    this.steps = this.steps.filter((t) => now - t < 1500);
    this.hipHist.push({ t: now, y: m.hy / m.tl });
    while (this.hipHist.length && now - this.hipHist[0].t > 1500) this.hipHist.shift();
    // Peak detection with hysteresis: a reversal needs a real swing, not frame jitter.
    let rev = 0, dir = 0, ext = 0, lo = Infinity, hi = -Infinity;
    for (const { y } of this.hipHist) {
      if (dir === 0) {
        lo = Math.min(lo, y); hi = Math.max(hi, y);
        if (hi - y > T.bounceAmp) { dir = -1; ext = y; } else if (y - lo > T.bounceAmp) { dir = 1; ext = y; }
      } else if (dir === 1) {
        if (y > ext) ext = y; else if (ext - y > T.bounceAmp) { rev++; dir = -1; ext = y; }
      } else {
        if (y < ext) ext = y; else if (y - ext > T.bounceAmp) { rev++; dir = 1; ext = y; }
      }
    }
    const swingingArm = now - this.cool.attack < 400; // cool.attack = slash time + 650 ms, so ~1 s after a slash
    this.bouncing = rev >= 2; // marching bobs the shoulders: used next frame to block 'walk back'
    const bounceCadence = rev >= T.bounceRev && !a.crouch && !armsBusyLoco && !swingingArm && !facingAway ? Math.max(rev / 3, 1.3) : 0;
    const cadence = Math.max(this.steps.length / 1.5, S.march ? bounceCadence : 0);
    if (cadence >= 1.3) {
      a.moveY = Math.max(a.moveY, clamp(cadence / 2.5, 0.5, 1));
      a.sprint = cadence > 3;
    }

    // --- Baselines follow slow drift (not while an action holds the pose) ----
    if (!armBusy && !a.crouch) {
      this.adapt('pitch', m.pitch, T.pitchDead, dt);
      this.adapt('tilt', m.tilt, T.tiltDead, dt);
      this.adapt('twist', m.twist, T.twistDead, dt);
      this.adapt('shy', m.shy, T.crouchOff * b.tl, dt);
      b.tl += (m.tl - b.tl) * (1 - Math.exp(-dt / T.slowTau));
      // Faster than the others: standing further away must not mean "walk back" for long.
      const d = m.hw - b.hw, tau = Math.abs(d) < T.backDead * b.hw ? T.fastTau : T.backTau;
      b.hw += d * (1 - Math.exp(-dt / tau));
    }

    this.meters = {
      lean: dPitch, side: dTilt, twist: dTwist, cadence,
      hip: Math.min(vHip, vSh), swing: vR, reach, drop, back: 1 - m.hw / b.hw, bounce: rev,
      armAct: this.armAct, facingAway,
    };
    this.lastActions = a;
    return a;
  }
}

// Keyboard fallback so the sandbox works without a camera.
export class KeyboardInput {
  constructor() {
    this.keys = new Set();
    this.edges = new Set();
    addEventListener('keydown', (e) => {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
      if (!this.keys.has(e.code)) this.edges.add(e.code);
      this.keys.add(e.code);
      if (e.code === 'Space' || e.code.startsWith('Arrow')) e.preventDefault();
    });
    addEventListener('keyup', (e) => this.keys.delete(e.code));
    addEventListener('blur', () => this.keys.clear());
    this.wasCasting = false;
    this.gestureCasting = false;
  }
  merge(a) {
    const k = this.keys, e = this.edges;
    const ax = (neg, pos) => (k.has(pos) ? 1 : 0) - (k.has(neg) ? 1 : 0);
    const mx = ax('KeyA', 'KeyD'), my = ax('KeyS', 'KeyW') || ax('ArrowDown', 'ArrowUp'), t = ax('KeyQ', 'KeyE') || ax('ArrowLeft', 'ArrowRight');
    if (mx) a.moveX = mx;
    if (my) a.moveY = my;
    if (t) a.turn = t;
    if (k.has('ShiftLeft') || k.has('ShiftRight')) a.sprint = true;
    if (e.has('Space')) a.jump = true;
    // Gamepad (standard mapping): left stick moves, right stick turns, A jumps, RT / left-stick click sprints.
    const gp = [...(navigator.getGamepads?.() ?? [])].find((g) => g?.connected);
    if (gp) {
      const dz = (x) => (Math.abs(x) < 0.15 ? 0 : (x - Math.sign(x) * 0.15) / 0.85);
      const lx = dz(gp.axes[0] ?? 0), ly = dz(gp.axes[1] ?? 0), rx = dz(gp.axes[2] ?? 0);
      if (lx) a.moveX = lx;
      if (ly) a.moveY = -ly;
      if (rx) a.turn = rx;
      if ((gp.buttons[7]?.value ?? 0) > 0.3 || gp.buttons[10]?.pressed) a.sprint = true;
      const jumpBtn = !!gp.buttons[0]?.pressed;
      if (jumpBtn && !this.padJump) a.jump = true;
      this.padJump = jumpBtn;
    }
    if (k.has('KeyC')) a.crouch = true;
    if (e.has('KeyJ')) a.attack = true;
    if (k.has('KeyK')) a.block = true;
    if (e.has('KeyF')) a.shout = true;
    // Spell: one release event when the combined (gesture or key) cast ends.
    const castKey = k.has('KeyL');
    const casting = a.cast || castKey;
    a.cast = casting;
    a.castRelease = this.wasCasting && !casting;
    this.wasCasting = casting;
    this.edges.clear();
    return a;
  }
}
