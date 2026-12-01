// Pose book: poses you define by doing them. "Capture pose" records you holding a pose for ~2 s and
// saves it to poses/<name>.json (+ a photo, poses/<name>.jpg) with a note of what it should do; the
// matcher then recognises it live. A captured pose only says WHEN; what it does is coded per pose
// (main.js `poseEffects`), and poses without code just flash a log line so you can see they work.
//
// Features are body-relative, so a pose matches wherever you stand and however tall you are:
//   body frame: L = your left, U = up along your spine, F = the way your chest faces.
//   upper arm, forearm, thigh, shin (each side) and head (neck -> nose) directions in that frame;
//   torso lean (spine direction in camera space: standing / bent over / leaning sideways);
//   palm facing direction (in the body frame) and which fingers are out, per hand.
// Each feature gets a tolerance from how steady you held it during capture (wider when you wobbled),
// and anything that wasn't seen during capture (legs out of frame, a hand hidden) doesn't count.
// Coordinates in: MediaPipe world (metres, x = the person's left, y = down, z = away from the camera).
import { LM } from './landmarks.js';

const sub = (a, b) => [a.x - b.x, a.y - b.y, a.z - b.z];
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2, visibility: Math.min(a.visibility ?? 1, b.visibility ?? 1) });
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(...a) || 1; return a.map((v) => v / l); };
const angle = (a, b) => Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) * 180 / Math.PI;
const vis = (p) => p?.visibility ?? 1;

export const POSE_TUNING = {
  holdStart: 0.3,   // s: pose held this long before it fires
  holdStop: 0.25,   // s: pose lost this long before it ends
  tolMin: 22,       // °: tightest tolerance for a body segment
  tolMax: 40,       // °: loosest (a squat captured mid-motion got 55° everywhere and matched standing)
  wobbleWarn: 18,   // °: capture spread above this -> "you moved, retake" warning
  tolSpread: 1.5,   // tolerance = tolMin + tolSpread × how much you wobbled during capture (90th pct)
  palmTolMin: 40,   // °: palm direction is noisier (it is also what tells flying-ironman, palms down,
                    //    from the-warudo, palms up: 45° let them overlap)
  handGrace: 0.5,   // s: a hand the tracker lost this recently keeps its last palm + fingers
  visMin: 0.6,      // landmark visibility for a segment to count
  seenShare: 0.7,   // share of capture frames a feature must be seen in to be part of the pose
  fingerAllow: 1,   // finger mismatches allowed per hand
};

// Segments: [name, from, to] in MediaPipe landmark indices ('neck' = shoulder midpoint).
const SEGMENTS = [
  ['L upper arm', LM.lShoulder, LM.lElbow], ['L forearm', LM.lElbow, LM.lWrist],
  ['R upper arm', LM.rShoulder, LM.rElbow], ['R forearm', LM.rElbow, LM.rWrist],
  ['L thigh', LM.lHip, LM.lKnee], ['L shin', LM.lKnee, LM.lAnkle],
  ['R thigh', LM.rHip, LM.rKnee], ['R shin', LM.rKnee, LM.rAnkle],
  ['head', 'neck', LM.nose],
];

// One frame -> { dirs: {feature: unit vector | null}, fingers: {left|right: [5 bools] | null} }
export function poseFeatures(w, hands) {
  if (!w) return null;
  const lSh = w[LM.lShoulder], rSh = w[LM.rShoulder], lHip = w[LM.lHip], rHip = w[LM.rHip];
  if ([lSh, rSh, lHip, rHip].some((p) => vis(p) < 0.5)) return null;
  const neck = mid(lSh, rSh), pelvis = mid(lHip, rHip);
  const L0 = norm(sub(mid(lSh, lHip), mid(rSh, rHip)));
  const Uraw = norm(sub(neck, pelvis));                       // physical up along the spine
  const U = norm(Uraw.map((v, i) => v - dot(Uraw, L0) * L0[i]));
  const L = norm(cross(U, cross(L0, U)));
  const F = cross(L, U);                                      // chest forward (toward the camera when facing it)
  const toBody = (v) => [dot(v, L), dot(v, U), dot(v, F)];
  const P = (i) => (i === 'neck' ? neck : w[i]);
  const dirs = {};
  for (const [name, a, b] of SEGMENTS) {
    const pa = P(a), pb = P(b);
    dirs[name] = vis(pa) >= POSE_TUNING.visMin && vis(pb) >= POSE_TUNING.visMin ? norm(toBody(sub(pb, pa))) : null;
  }
  // Spine in camera space with y flipped to up: [0,1,0] standing straight; bowing tips it toward z.
  dirs['torso lean'] = [Uraw[0], -Uraw[1], Uraw[2]];
  const fingers = {};
  for (const side of ['left', 'right']) {
    const h = hands?.[side];
    const fresh = h && !h.stale && h.world?.length >= 21;
    fingers[side] = fresh && h.ext ? h.ext.map(Boolean) : null;
    // Palm normal (wrist, index base, pinky base); same sign convention per side, capture and live.
    dirs[side === 'left' ? 'L palm' : 'R palm'] = fresh
      ? norm(toBody(cross(sub(h.world[5], h.world[0]), sub(h.world[17], h.world[0])))) : null;
  }
  return { dirs, fingers };
}

// Capture frames -> template { features: {name: {dir, tol}}, fingers: {side: [true|false|null ×5]} }
export function buildTemplate(samples, T = POSE_TUNING) {
  const features = {}, fingers = {};
  const names = Object.keys(samples[0]?.dirs ?? {});
  for (const name of names) {
    const seen = samples.map((s) => s.dirs[name]).filter(Boolean);
    if (seen.length < samples.length * T.seenShare) continue;
    const dir = norm(seen.reduce((a, d) => a.map((v, i) => v + d[i]), [0, 0, 0]));
    const dev = seen.map((d) => angle(d, dir)).sort((a, b) => a - b);
    const spread = dev[Math.floor(dev.length * 0.9)] ?? 0;
    const lo = name.endsWith('palm') ? T.palmTolMin : T.tolMin;
    features[name] = { dir: dir.map((v) => +v.toFixed(4)), spread: Math.round(spread), tol: Math.round(Math.min(Math.max(T.tolMax, lo), lo + T.tolSpread * spread)) };
  }
  for (const side of ['left', 'right']) {
    const seen = samples.map((s) => s.fingers[side]).filter(Boolean);
    if (seen.length < samples.length * T.seenShare) { fingers[side] = null; continue; }
    // Out in >75% of frames = must be out; <25% = must be curled; in between = either.
    fingers[side] = [0, 1, 2, 3, 4].map((f) => {
      const share = seen.filter((e) => e[f]).length / seen.length;
      return share > 0.75 ? true : share < 0.25 ? false : null;
    });
  }
  return { features, fingers };
}

// How far a frame is from a template: { ok, ratio (worst angle / its tolerance), worst, fingersOff }
export function matchTemplate(tpl, f, T = POSE_TUNING) {
  if (!f) return { ok: false, ratio: Infinity, worst: 'body not seen', fingersOff: 0 };
  let ratio = 0, worst = '';
  for (const [name, { dir, tol, ignore }] of Object.entries(tpl.features)) {
    if (ignore) continue;
    const d = f.dirs[name];
    // Not seen now: legs/hands that were seen during capture must be seen now too (missing = no match).
    const r = d ? angle(d, dir) / tol : Infinity;
    if (r > ratio) { ratio = r; worst = d ? `${name} ${Math.round(angle(d, dir))}°/${tol}°` : `${name} not seen`; }
  }
  let fingersOff = 0, fingerNote = '';
  for (const side of ['left', 'right']) {
    const want = tpl.fingers?.[side];
    if (!want) continue;
    const have = f.fingers[side];
    const off = have ? want.filter((w, i) => w !== null && w !== have[i]).length : 5;
    if (off > T.fingerAllow && off > fingersOff) { fingersOff = off; fingerNote = have ? `${side} fingers (${off} off)` : `${side} hand not seen`; }
  }
  if (fingersOff && ratio <= 1) worst = fingerNote;
  return { ok: ratio <= 1 && !fingersOff, ratio, worst, fingersOff };
}

export class PoseBook {
  constructor() {
    this.T = { ...POSE_TUNING };
    this.poses = [];        // { id, name, description, template, ... } as saved
    this.state = {};        // id -> { active, since, lost, ratio, worst }
    this.capture = null;    // { samples, frames } while recording
    this.lastHand = {};     // side -> { palm, fingers, t } of the last fresh hand (handGrace)
  }

  // Hand tracking drops a hand for a few frames now and then (the-warudo: left hand seen 72% of the
  // capture): reuse its last palm + fingers for handGrace seconds instead of failing the pose.
  graceHands(f, now) {
    for (const [side, key] of [['left', 'L palm'], ['right', 'R palm']]) {
      const h = this.lastHand[side];
      if (f.dirs[key] && f.fingers[side]) this.lastHand[side] = { palm: f.dirs[key], fingers: f.fingers[side], t: now };
      else if (h && now - h.t < this.T.handGrace) { f.dirs[key] ??= h.palm; f.fingers[side] ??= h.fingers; }
    }
  }

  async load() {
    try {
      const names = await (await fetch('poses/index.json')).json();
      const loaded = await Promise.all(names.map(async (n) => { try { return await (await fetch('poses/' + n)).json(); } catch { return null; } }));
      this.poses = loaded.filter((p) => p?.template);
    } catch { this.poses = []; }
    return this.poses;
  }

  startCapture() { this.capture = { samples: [], frames: [] }; }

  // Called every frame. While capturing, collects samples; otherwise matches every pose.
  // Returns [{ id, name, active, started, ended, ratio, worst }].
  update(pose, hands, dt) {
    const w = pose?.raw?.world ?? pose?.world;
    const f = poseFeatures(w, hands);
    if (this.capture) {
      if (f) {
        this.capture.samples.push(f);
        this.capture.frames.push({
          world: w.map((p) => [+p.x.toFixed(4), +p.y.toFixed(4), +p.z.toFixed(4), +(p.visibility ?? 1).toFixed(2)]),
          hands: Object.fromEntries(['left', 'right'].map((s) => [s, hands?.[s] && !hands[s].stale
            ? { gesture: hands[s].gesture, ext: hands[s].ext, world: hands[s].world?.map((p) => [+p.x.toFixed(4), +p.y.toFixed(4), +p.z.toFixed(4)]) } : null])),
        });
      }
      return [];
    }
    if (f) this.graceHands(f, performance.now() / 1000);
    const out = [];
    for (const p of this.poses) {
      const s = this.state[p.id] ??= { active: false, since: 0, lost: 0 };
      const m = matchTemplate(p.template, f, this.T);
      if (m.ok) { s.since += dt; s.lost = 0; } else { s.lost += dt; s.since = 0; }
      const was = s.active;
      if (!s.active && s.since >= this.T.holdStart) s.active = true;
      if (s.active && s.lost >= this.T.holdStop) s.active = false;
      s.ratio = m.ratio; s.worst = m.worst;
      out.push({ id: p.id, name: p.name, active: s.active, started: s.active && !was, ended: was && !s.active, ratio: m.ratio, worst: m.worst });
    }
    return out;
  }

  // Ends a capture: builds the template and saves pose + photo to poses/. Returns the pose or an error.
  async finishCapture({ name, description, source, photo }) {
    const cap = this.capture; this.capture = null;
    if (!cap || cap.samples.length < 10) return { error: 'Body not seen during the capture — step back so the camera sees you' };
    const id = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'pose';
    const template = buildTemplate(cap.samples, this.T);
    const pose = { id, name: name.trim() || id, description: description.trim(), created: new Date().toISOString(), source,
      photo: photo ? `${id}.jpg` : null, template, frames: cap.frames };
    let saved = false;
    try {
      if (photo) await fetch(`poses/${id}.jpg`, { method: 'POST', body: photo });
      saved = (await fetch(`poses/${id}.json`, { method: 'POST', body: JSON.stringify(pose) })).ok;
    } catch { saved = false; }
    this.poses = this.poses.filter((p) => p.id !== id).concat(pose);
    delete this.state[id];
    const wobbly = Object.entries(template.features).filter(([, f]) => f.spread > this.T.wobbleWarn).map(([n]) => n);
    return { pose, saved, wobbly };
  }
}
