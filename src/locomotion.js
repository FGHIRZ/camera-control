// Body locomotion for Play mode: move through a big world from a small room, while the avatar
// copies your body. Nothing here may fire while you just stand and use your arms.
//   your spot in the room is a joystick:
//     step forward (toward the camera) -> walk forward, further -> run; step back -> walk back;
//     step to a side -> turn that way (further = faster); back on your spot -> stop
//   turn your hips while moving -> steer as well
//   jog in place with clear knee lifts -> walk / run forward
//   hop -> jump
//
// Why (movement test 2026-12-01, research/tools/locobench.mjs + kneephase / swaysig / stepsig): MediaPipe
// can't see a gentle walk in place at 2 m with the feet out of frame (knee lifts ~0.04 torso lengths,
// the same as arm-movement jitter; the knees even move *together* relative to the hips). The room
// position (rootsolve) is steady while standing: sideways ±1-2 cm, distance ±4-7 cm (arms included),
// so a 30-40 cm step is unmistakable. Hip yaw: ±5° at rest, arms reach 23°, but looking around
// turned the hips up to 39° -> hips only steer while moving. Lean-to-walk (old gesture layer) read
// "walking back" 91-92% of the time while standing still.
//
// Coordinates: MediaPipe world (x = person's left, y = down, z = away), image (x right, y down),
// root = hip centre in camera space (x = image right = your left, y down, z = away), metres.
import { LM } from './landmarks.js';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const DEG = 180 / Math.PI;
const ramp = (v, dead, full) => (Math.abs(v) < dead ? 0 : Math.sign(v) * clamp((Math.abs(v) - dead) / (full - dead), 0, 1));

const T_LOST = 2000; // ms out of frame before the spot is re-learnt
export const LOCO_TUNING = {
  // Room joystick (metres from your spot, learnt when tracking starts / on recalibration).
  padDeadZ: 0.22, padFullZ: 0.55,          // forward (toward the camera): dead zone, full speed
  padDeadBack: 0.32, padFullBack: 0.65,    // back: wider (walking in place drifts the estimate back ~0.17 m)
  homeStill: 1.0, stillSdX: 0.02, stillSdZ: 0.05, // your spot = where you first stand still for 1 s (position sd, m)
  padDeadX: 0.18, padFullX: 0.45,          // sideways: dead zone, full turn rate
  padTurn: 0.8,                            // turn rate at full sideways step (1 = keyboard Q/E)
  padRun: 0.9,                             // forward stick beyond this = run
  homeTau: 30,                             // s: your spot follows slow drift while you stand on it
  // Hips steer while moving.
  yawDead: 10, yawFull: 30, yawAway: 110,  // °: dead zone / full turn / beyond = facing away (ignored)
  yawTau: 10,                              // s: resting hip angle follows you slowly (only near rest)
  // Jogging in place (needs clear knee lifts; gentle steps are invisible to MediaPipe at 2 m).
  kneeLift: 0.06,                          // torso lengths: knee height difference (vs its ~1 s average) for a step
  kneeTau: 0.8,
  minGap: 0.15,                            // s: two steps closer than this are one
  window: 1.2, minSteps: 3,                // steps within the window to start
  antiWin: 1.0, antiOn: 0.035, antiOff: 0.025, antiRatio: 0.45, // knees moving apart vs together
  runCadence: 2.5,                         // steps/s for running
  hold: 0.4,                               // s: keep going this long after the last step
  hopHip: 1.5, hopShoulder: 1.4,           // torso lengths/s upward: hop
};

export class Locomotion {
  constructor() {
    this.T = { ...LOCO_TUNING };
    this.reset();
  }
  reset() {
    this.yawBase = null; this.yawN = 0; this.home = null; this.homeAcc = [];
    this.kneeState = 0; this.kdAvg = null; this.kb = []; this.alt = false; this.walkUntil = 0; this.steps = []; this.hip = []; this.prev = null; this.lastPose = null;
    this.hopCool = 0; this.out = { moveY: 0, turn: 0, sprint: false, jump: false };
    this.meters = {};
  }

  // Forget your spot: the next time you stand still for a second, that's the new one. Called after
  // calibration (you're in your playing position) and automatically after you leave the frame.
  recenter() { this.home = null; this.homeAcc = []; }

  // pose: { image, world } (MediaPipe-33). Returns { moveY 0..1, turn -1..1 (+ = right), sprint, jump }.
  update(pose, dt, now = performance.now()) {
    if (!pose) {
      // Out of frame for a while (walked to the computer?): learn the spot again on return.
      this.lostSince ??= now;
      if (now - this.lostSince > T_LOST) this.recenter();
      this.prev = null; this.lastPose = null; this.steps = []; this.hip = []; this.kb = []; return (this.out = { moveY: 0, turn: 0, sprint: false, jump: false }); }
    this.lostSince = null;
    if (pose === this.lastPose) return { ...this.out, jump: false }; // same camera frame
    this.lastPose = pose;
    dt = Math.max(dt, 1e-3);
    const T = this.T, w = pose.world, im = pose.raw?.image ?? pose.image;
    const hipsSeen = Math.min(im[LM.lHip].visibility ?? 1, im[LM.rHip].visibility ?? 1) > 0.5;

    // --- Hip yaw (0 = hips square to the camera, + = turned to your left) ---
    let hipTurn = 0;
    const yaw = Math.atan2(w[LM.lHip].z - w[LM.rHip].z, w[LM.lHip].x - w[LM.rHip].x) * DEG;
    if (hipsSeen) {
      if (this.yawBase == null || this.yawN < 30) { this.yawBase = this.yawBase == null ? yaw : this.yawBase + (yaw - this.yawBase) * 0.1; this.yawN++; }
      const d = yaw - this.yawBase;
      if (Math.abs(d) < T.yawDead * 0.6) this.yawBase += d * (1 - Math.exp(-dt / T.yawTau));
      if (Math.abs(d) < T.yawAway) hipTurn = -ramp(d, T.yawDead, T.yawFull); // turned left -> turn left (-)
      this.meters.yaw = d;
    }

    // --- Walking in place ---
    // Raw landmarks (pose.raw): the source's smoothing filter (1.5 Hz) flattens 1.5-3 steps/s.
    const shI = { y: (im[LM.lShoulder].y + im[LM.rShoulder].y) / 2 }, hpI = { y: (im[LM.lHip].y + im[LM.rHip].y) / 2 };
    const tl = Math.max(Math.hypot((im[LM.lShoulder].x + im[LM.rShoulder].x) / 2 - (im[LM.lHip].x + im[LM.rHip].x) / 2, shI.y - hpI.y), 0.05);
    // 1. Knees alternate: knee height difference against its own ~1 s average (a turned stance keeps
    // one knee higher), with hysteresis; webcams often cut at the shins, so no ankles.
    const kvis = Math.min(im[LM.lKnee].visibility ?? 1, im[LM.rKnee].visibility ?? 1);
    if (kvis > 0.5) {
      const kd = (im[LM.lKnee].y - im[LM.rKnee].y) / tl; // + = right knee higher
      this.kdAvg = this.kdAvg == null ? kd : this.kdAvg + (kd - this.kdAvg) * (1 - Math.exp(-dt / T.kneeTau));
      const d = kd - this.kdAvg;
      const st = d > T.kneeLift ? 1 : d < -T.kneeLift ? -1 : 0;
      if (st !== 0 && st !== this.kneeState) {
        if (this.kneeState !== 0 && now - (this.steps.at(-1) ?? -1e9) > T.minGap * 1000) this.steps.push(now);
        this.kneeState = st;
      }
      this.meters.kd = d;
    }
    // 2. Hips bob (legs out of frame): each reversal of a real up/down swing is a step.
    if (hipsSeen && (T.bounceAmp ?? 0) > 0) {
      this.hip.push({ t: now, y: hpI.y / tl });
      while (this.hip.length && now - this.hip[0].t > T.window * 1000) this.hip.shift();
    }
    let rev = 0, dir = 0, ext = 0, lo = Infinity, hi = -Infinity;
    for (const { y } of this.hip) {
      if (dir === 0) { lo = Math.min(lo, y); hi = Math.max(hi, y); if (hi - y > T.bounceAmp) { dir = -1; ext = y; } else if (y - lo > T.bounceAmp) { dir = 1; ext = y; } }
      else if (dir === 1) { if (y > ext) ext = y; else if (ext - y > T.bounceAmp) { rev++; dir = -1; ext = y; } }
      else { if (y < ext) ext = y; else if (y - ext > T.bounceAmp) { rev++; dir = 1; ext = y; } }
    }
    this.steps = this.steps.filter((t) => now - t < T.window * 1000);
    // Opposite vs together knee motion over the last antiWin seconds.
    let anti = 0, sync = 0;
    if (kvis > 0.5) {
      this.kb.push({ t: now, d: (im[LM.lKnee].y - im[LM.rKnee].y) / tl, s: (im[LM.lKnee].y + im[LM.rKnee].y) / 2 / tl });
    }
    while (this.kb.length && this.kb[0].t < now - T.antiWin * 1000) this.kb.shift();
    if (this.kb.length >= 8) {
      const sd = (k) => { const m = this.kb.reduce((a, x) => a + x[k], 0) / this.kb.length; return Math.sqrt(this.kb.reduce((a, x) => a + (x[k] - m) ** 2, 0) / this.kb.length); };
      anti = sd('d'); sync = sd('s');
    }
    const legsAlternate = anti > (this.alt ? T.antiOff : T.antiOn) && anti > T.antiRatio * sync;
    this.alt = legsAlternate;

    // --- Hop: hips and shoulders both shoot up ---
    let jump = false, vHip = 0;
    if (this.prev) {
      vHip = -(hpI.y - this.prev.hy) / dt / this.prev.tl;
      const vSh = -(shI.y - this.prev.shy) / dt / this.prev.tl;
      if (vHip > T.hopHip && vSh > T.hopShoulder && now > this.hopCool) { jump = true; this.hopCool = now + 800; this.hip = []; }
    }
    this.prev = { hy: hpI.y, shy: shI.y, tl };

    const kneeSteps = this.steps.length, bounceSteps = now < this.hopCool ? 0 : rev;
    const steps = Math.max(kneeSteps, bounceSteps);
    const cadence = steps / T.window;
    if (legsAlternate && steps >= T.minSteps) this.walkUntil = now + T.hold * 1000;
    const jogging = now < (this.walkUntil ?? 0);
    const jogRun = jogging && cadence >= T.runCadence;

    // --- Room joystick ---
    let padY = 0, padX = 0;
    const root = pose.root;
    if (root) {
      // Your spot: where you first stand still for homeStill seconds (not while walking into place).
      // (Judged over the whole window: frame-to-frame jitter of the distance estimate is 5-10 mm.)
      if (!this.home) {
        this.homeAcc.push({ t: now, x: root.x, z: root.z });
        while (this.homeAcc.length && this.homeAcc[0].t < now - T.homeStill * 1000) this.homeAcc.shift();
        const A = this.homeAcc, n = A.length;
        if (n >= 15 && A.at(-1).t - A[0].t > T.homeStill * 900) {
          const mx = A.reduce((a, p) => a + p.x, 0) / n, mz = A.reduce((a, p) => a + p.z, 0) / n;
          const sx = Math.sqrt(A.reduce((a, p) => a + (p.x - mx) ** 2, 0) / n), sz = Math.sqrt(A.reduce((a, p) => a + (p.z - mz) ** 2, 0) / n);
          if (sx < T.stillSdX && sz < T.stillSdZ) this.home = { x: mx, z: mz };
        }
      }
    }
    if (root && this.home) {
      const dx = root.x - this.home.x, dz = root.z - this.home.z;
      padY = dz < 0 ? -ramp(dz, T.padDeadZ, T.padFullZ) : -ramp(dz, T.padDeadBack, T.padFullBack); // toward the camera = forward
      padX = ramp(dx, T.padDeadX, T.padFullX);                  // + = stepped to your left
      // Standing on the spot: let it follow slow drift of the position estimate.
      if (!padY && !padX) { const k = 1 - Math.exp(-dt / T.homeTau); this.home.x += dx * k; this.home.z += dz * k; }
      this.meters.pad = { dx, dz };
    }

    // --- Combine ---
    let moveY = padY;
    if (jogging) moveY = Math.max(moveY, jogRun ? 1 : 0.6);
    const run = jogRun || padY > T.padRun;
    const moving = moveY !== 0;
    let turn = -padX * T.padTurn;                                // stepped left -> turn left (-)
    if (moving) turn = clamp(turn + hipTurn, -1, 1);
    this.meters = { ...this.meters, cadence, kneeSteps, bounceSteps, anti, sync, hipTurn, jogging };
    this.out = { moveY: moveY > 0 ? Math.max(moveY, 0.35) : moveY < 0 ? Math.min(moveY, -0.35) : 0, turn, sprint: run, jump };
    return this.out;
  }
}
