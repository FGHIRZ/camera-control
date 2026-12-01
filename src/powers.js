// Fun commands ("powers") recognised from the whole body + hands.
//   laser: both arms straight out in front of you, wrists about shoulder height, both hands fully
//          open -> a beam from each palm while you hold it.
// Hold-to-start / release-to-stop with short timers, so a reach that passes through the pose
// doesn't flash a beam, and one bad frame doesn't cut it.
//
// Coordinates: MediaPipe world (metres, hip-centred, x = person's left, y = down, z = away from
// the camera). "In front of you" = toward the camera (z smaller).
import { LM } from './landmarks.js';

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const len = (a) => Math.hypot(a.x, a.y, a.z);
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const DEG = 180 / Math.PI;

export const POWER_TUNING = {
  // No elbow-bend check: MediaPipe squashes an arm pointing at the camera (depth is compressed), so
  // fully extended arms read ~80° bent and relaxed ones 30-35° (recordings 2026-11-30). The wrist's
  // distance in front of the shoulder is clear: ~0.05 m relaxed, 0.3-0.5 m reaching forward.
  bendMax: 180,     // °: (kept as an option)
  reachMin: 0.26,   // m: wrist at least this far in front of its shoulder
  heightMax: 0.3,   // m: wrist at most this far below shoulder height
  aboveMax: 0.15,   // m: ... and at most this far above (hands raised overhead / tai chi: no laser)
  forwardMin: 0.7,  // arm direction's forward share (cos of the angle to straight ahead)
  startHold: 0.35,  // s: pose held this long before the beam starts
  stopHold: 0.3,    // s: pose lost this long before it stops
  openFingers: 4,   // fingers out (of 5) for an "open" hand
};

export class Powers {
  constructor() {
    this.T = { ...POWER_TUNING };
    this.laser = false; this.since = 0; this.lost = 0;
    this.meters = {};
  }

  // One arm: straight, pointing forward, wrist about shoulder height?
  armForward(w, side) {
    const [s, e, wr] = side === 'left' ? [LM.lShoulder, LM.lElbow, LM.lWrist] : [LM.rShoulder, LM.rElbow, LM.rWrist];
    if ([s, e, wr].some((i) => (w[i].visibility ?? 1) < 0.5)) return false;
    const up = sub(w[e], w[s]), fo = sub(w[wr], w[e]), arm = sub(w[wr], w[s]);
    const bend = Math.acos(Math.max(-1, Math.min(1, dot(up, fo) / (len(up) * len(fo) || 1)))) * DEG;
    const reach = w[s].z - w[wr].z;                // + = wrist in front of the shoulder
    const height = w[wr].y - w[s].y;               // + = wrist below the shoulder (y down)
    const fwd = -arm.z / (len(arm) || 1);           // 1 = straight at the camera
    this.meters[side] = { bend, reach, height, fwd };
    const T = this.T;
    return bend < T.bendMax && reach > T.reachMin && height < T.heightMax && height > -T.aboveMax && fwd > T.forwardMin;
  }

  // Fully open hand: the HandState gesture, or enough extended fingers; fresh (not a held guess).
  handOpen(h) {
    if (!h || h.stale) return false;
    if (h.gesture === 'open') return true;
    return (h.ext?.filter(Boolean).length ?? 0) >= this.T.openFingers;
  }

  // pose: body pose (world landmarks); hands: HandState output. Returns { laser }.
  update(pose, hands, dt) {
    const w = pose?.raw?.world ?? pose?.world;
    const ok = !!w && this.armForward(w, 'left') && this.armForward(w, 'right') &&
      this.handOpen(hands?.left) && this.handOpen(hands?.right);
    this.meters.pose = ok;
    if (ok) { this.since += dt; this.lost = 0; } else { this.lost += dt; this.since = 0; }
    if (!this.laser && this.since >= this.T.startHold) this.laser = true;
    if (this.laser && this.lost >= this.T.stopHold) this.laser = false;
    return { laser: this.laser };
  }
}
