// Guided calibration: tells you what pose to take (big text on the game view, readable from 2-3 m)
// and only calibrates once you're actually in that pose and holding it, so you can start the camera
// at the PC, walk back, and it waits for you.
//
//   1. frame   - step back until head to hips are in view (legs are optional)
//   2. neutral - stand straight, arms relaxed, facing the camera, still -> gesture baseline
//                (lean / turn / step references) + torso and leg proportions
//   3. tpose   - arms straight out to the sides -> arm lengths (arms straight and fully visible
//                is the best moment to measure them) + shoulder width
//   4. done
// Moving out of the pose restarts that step's hold timer (shown as a progress bar).
import { LM } from './landmarks.js';

const HOLD = { frame: 600, neutral: 1500, tpose: 1500 };
const GRACE = 400; // ms out of the pose before a hold restarts
const TEXT = {
  frame: ['STEP BACK', 'until your head, shoulders and hips are in the camera'],
  neutral: ['STAND STRAIGHT', 'face the camera, arms relaxed, stay still'],
  tpose: ['T-POSE', 'arms straight out to the sides, hold it'],
  done: ['CALIBRATED ✓', 'have fun'],
};
// Little stick figures for the two poses (inline SVG, white on the dark game view).
const FIG = {
  neutral: '<svg viewBox="0 0 60 90" width="70" height="105"><g stroke="#fff" stroke-width="4" stroke-linecap="round" fill="none"><circle cx="30" cy="12" r="8"/><path d="M30 20v32M30 52l-9 32M30 52l9 32M30 26l-12 24M30 26l12 24"/></g></svg>',
  tpose: '<svg viewBox="0 0 90 90" width="105" height="105"><g stroke="#ff8a3d" stroke-width="4" stroke-linecap="round" fill="none"><circle cx="45" cy="12" r="8"/><path d="M45 20v32M45 52l-9 32M45 52l9 32M45 27H8M45 27h37"/></g></svg>',
};

const vis = (p, t = 0.6) => (p.visibility ?? 1) > t && p.x > 0.01 && p.x < 0.99 && p.y > 0.01 && p.y < 0.99;
const d3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

export class Calibrator {
  constructor({ guide, gestures, solver, onDone, onStep }) {
    Object.assign(this, { guide, gestures, solver, onDone, onStep });
    this.step = null; this.history = [];
  }

  get active() { return this.step !== null && this.step !== 'done'; }

  start() {
    this.solver.reset();
    this.gestures.base = null;
    this.gestures.autoCalibrated = true; // we decide when to calibrate, not the gesture engine
    this.gestures.calib = { samples: [], until: 0 };
    this.samples = { neutral: [], tpose: [] };
    this.go('frame');
  }

  cancel() { this.step = null; this.guide.innerHTML = ''; }

  go(step) {
    this.step = step; this.holdStart = null; this.samples[step] = [];
    if (step === 'done') this.doneAt = performance.now();
    this.onStep?.(step);
  }

  // Raw pose (unfiltered, from the source) each frame.
  update(raw, now = performance.now()) {
    if (this.step === null) return;
    if (this.step === 'done') {
      this.render(1);
      if (now - this.doneAt > 1800) { this.step = null; this.guide.innerHTML = ''; }
      return;
    }
    let ok = false;
    if (raw) {
      if (raw !== this.lastRaw) this.history.push({ t: now, im: raw.image, w: raw.world });
      this.lastRaw = raw;
      while (this.history.length && this.history[0].t < now - 800) this.history.shift();
      ok = this.check(this.step, raw, now);
    }
    if (!ok) {
      // Grace: a few bad frames (tracker jitter, a joint flickering) pause the hold; only being out
      // of the pose for GRACE ms restarts it.
      this.badSince ??= now;
      if (this.holdStart !== null && raw && now - this.badSince < GRACE) {
        this.render(Math.min((now - this.holdStart) / HOLD[this.step], 1));
        return;
      }
      if (this.holdStart !== null && this.step === 'neutral') this.gestures.calib = { samples: [], until: 0 };
      this.holdStart = null; this.samples[this.step] = [];
      this.render(0, raw ? null : 'no body detected');
      return;
    }
    this.badSince = null;
    if (this.holdStart === null) {
      this.holdStart = now;
      if (this.step === 'neutral') this.gestures.startCalibration(HOLD.neutral / 1000, now);
    }
    if (this.step !== 'frame') this.samples[this.step].push(raw.world);
    const u = (now - this.holdStart) / HOLD[this.step];
    this.render(Math.min(u, 1));
    if (u >= 1) this.finish(this.step);
  }

  // Mean of a joint over the history frames in [now - from, now - to] (image or world points).
  mean(key, i, now, from, to) {
    let x = 0, y = 0, z = 0, n = 0;
    for (const h of this.history) if (h.t >= now - from && h.t <= now - to) { const p = h[key][i]; x += p.x; y += p.y; z += p.z ?? 0; n++; }
    return n ? { x: x / n, y: y / n, z: z / n } : null;
  }

  check(step, raw, now = performance.now()) {
    const im = raw.image;
    // Head to hips only: legs don't have to be visible.
    const body = [LM.nose, LM.lShoulder, LM.rShoulder, LM.lHip, LM.rHip];
    if (!body.every((i) => vis(im[i]))) return false;
    if (step === 'frame') return true;
    // Everything below uses averages over a few frames: single MediaPipe frames jitter a lot
    // (wrists, and depth most of all), and a still person must not fail the checks.
    const A = (i) => this.mean('w', i, now, 300, 0) ?? raw.world[i];
    const shY = (im[LM.lShoulder].y + im[LM.rShoulder].y) / 2, hpY = (im[LM.lHip].y + im[LM.rHip].y) / 2, torso = Math.max(hpY - shY, 0.05);
    // Facing the camera: shoulders at about the same depth.
    const sL = A(LM.lShoulder), sR = A(LM.rShoulder);
    if (Math.abs(sL.z - sR.z) > 0.5 * d3(sL, sR)) return false;
    // Still: in the image, average each joint over 150 ms bins across the last 0.75 s; the spread
    // of those averages (in torso lengths, x scaled for a 16:9 frame) must stay small. Averaging
    // removes tracker jitter; any real movement during the window still shows up.
    if (this.history.length && this.history[0].t < now - 600) {
      for (const i of [11, 12, 13, 14, 15, 16, 23, 24]) {
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (let k = 0; k < 5; k++) {
          const m = this.mean('im', i, now, 750 - k * 150, 600 - k * 150);
          if (!m) continue;
          x0 = Math.min(x0, m.x); x1 = Math.max(x1, m.x); y0 = Math.min(y0, m.y); y1 = Math.max(y1, m.y);
        }
        if (x1 >= x0 && Math.hypot((x1 - x0) * 1.78, y1 - y0) / torso > (i >= 13 && i <= 16 ? 0.25 : 0.15)) return false;
      }
    }
    const w = Object.fromEntries([11, 12, 13, 14, 15, 16].map((i) => [i, A(i)]));
    if (step === 'neutral') {
      // Arms down: wrists below the middle of the torso.
      return im[LM.lWrist].y > shY + torso * 0.5 && im[LM.rWrist].y > shY + torso * 0.5;
    }
    if (step === 'tpose') {
      if (![LM.lElbow, LM.rElbow, LM.lWrist, LM.rWrist].every((i) => vis(im[i], 0.7))) return false;
      for (const [s, e, wr] of [[11, 13, 15], [12, 14, 16]]) {
        // Wrist near shoulder height, arm straight (shoulder-wrist ≈ upper + forearm).
        if (Math.abs(im[wr].y - im[s].y) > torso * 0.35) return false;
        if (d3(w[s], w[wr]) < 0.85 * (d3(w[s], w[e]) + d3(w[e], w[wr]))) return false;
      }
      return true;
    }
    return false;
  }

  finish(step) {
    if (step === 'frame') return this.go('neutral');
    if (step === 'neutral') { this.neutral = this.samples.neutral; return this.go('tpose'); }
    if (step === 'tpose') {
      // Proportions: torso/legs from the neutral stance, arms + shoulders from the T-pose.
      // Only joints the camera clearly saw count (legs may be out of frame: those stay automatic).
      const L = (frames, a, b) => {
        const ok = frames.filter((w) => (w[a].visibility ?? 1) > 0.7 && (w[b].visibility ?? 1) > 0.7);
        return ok.length >= frames.length * 0.6 ? median(ok.map((w) => d3(w[a], w[b]))) : NaN;
      };
      const N = this.neutral, T = this.samples.tpose;
      this.solver.setProportions({
        '11-12': L(T, 11, 12), '23-24': L(N, 23, 24), '11-23': L(N, 11, 23), '12-24': L(N, 12, 24),
        '23-25': L(N, 23, 25), '25-27': L(N, 25, 27), '24-26': L(N, 24, 26), '26-28': L(N, 26, 28),
        '11-13': L(T, 11, 13), '13-15': L(T, 13, 15), '12-14': L(T, 12, 14), '14-16': L(T, 14, 16),
      });
      this.go('done');
      this.onDone?.();
    }
  }

  render(progress, note) {
    const [title, sub] = TEXT[this.step];
    const fig = FIG[this.step] ?? '';
    this.guide.innerHTML = `<div class="calib">${fig}<div class="calib-t">${title}</div><div class="calib-s">${note ?? sub}</div>` +
      (this.step !== 'done' ? `<div class="calib-bar"><i style="width:${Math.round(progress * 100)}%"></i></div>` : '') + '</div>';
  }
}
