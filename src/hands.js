import { LM } from './landmarks.js';
import { MPWorker, cropBitmap } from './mpclient.js';
import { HAND_EDGES, classifyHand, HandState } from './handstate.js';

export { HAND_EDGES, classifyHand, HandState };

const MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task';

// Hands from the body model (InstantHMR sends 21 joints per hand).
export function handsFromBody(pose) {
  if (!pose?.hands) return null;
  const conv = (h) => h && {
    world: h.world.map(([x, y, z]) => ({ x, y, z, visibility: 1 })),
    image: h.image.map(([x, y]) => ({ x, y })),
  };
  return { left: conv(pose.hands.left), right: conv(pose.hands.right) };
}

// ---------- Dedicated browser hand tracker (MediaPipe Hands) ----------
// MediaPipe Hands first finds palms in a 192 px copy of the whole frame; at 2-3 m from the webcam a
// hand is only a few pixels there, so it's often missed. When the body pose is known we instead crop
// a square around each body wrist (extended along the forearm), upscale it to 256 px and run one
// single-hand tracker per side on that crop. The full frame is only used for hands without a crop.
// The models run in a worker (src/mpworker.js): detect() starts a frame when the worker is idle and
// returns the latest finished result, like the body sources do.
const ROI = 256;
const handOpts = (numHands) => ({
  baseOptions: { modelAssetPath: MODEL },
  runningMode: 'VIDEO', numHands,
  // Lower than default: closed fists are low-confidence for the palm detector.
  minHandDetectionConfidence: 0.35, minHandPresenceConfidence: 0.3, minTrackingConfidence: 0.3,
});
export class BrowserHands {
  constructor(video) {
    this.video = video; this.lastVideoTime = -1; this.raw = null; this.ms = 0; this.busy = false;
    this.useROI = true;
    this.stats = { roi: 0, roiHit: 0, full: 0 };
  }

  async init() {
    this.mp = new MPWorker();
    const r = await this.mp.init({ full: { kind: 'hand', options: handOpts(2) }, left: { kind: 'hand', options: handOpts(1) }, right: { kind: 'hand', options: handOpts(1) } });
    this.delegate = r.delegates.left;
  }

  // Crop square (video pixels) around a body wrist, or null when the wrist isn't usable.
  crop(im, side) {
    const W = this.video.videoWidth, H = this.video.videoHeight;
    const [e, w] = side === 'left' ? [LM.lElbow, LM.lWrist] : [LM.rElbow, LM.rWrist];
    const wr = im[w], el = im[e];
    if ((wr.visibility ?? 1) < 0.3 || wr.x < -0.05 || wr.x > 1.05 || wr.y < -0.05 || wr.y > 1.05) return null;
    const fx = (wr.x - el.x) * W, fy = (wr.y - el.y) * H, L = Math.hypot(fx, fy);
    const size = Math.min(Math.max(L * 2.4, H * 0.16), H);
    const cx = wr.x * W + fx * 0.45, cy = wr.y * H + fy * 0.45; // hand centre sits past the wrist
    return { x0: cx - size / 2, y0: cy - size / 2, size, W, H };
  }

  // body: current body pose (optional): gives the crops and tells left from right reliably.
  detect(body) {
    if (!this.mp || this.video.readyState < 2) return this.raw;
    if (this.busy || this.video.currentTime === this.lastVideoTime) return this.raw;
    this.lastVideoTime = this.video.currentTime;
    this.busy = true;
    const t0 = performance.now();
    const im = body?.raw?.image ?? body?.image; // unfiltered = where the wrist is now
    const crops = {};
    for (const side of ['left', 'right']) crops[side] = this.useROI && im ? this.crop(im, side) : null;
    // Full-frame pass only for hands that have no crop (no body, or wrist out of view).
    const full = !(crops.left && crops.right);
    (async () => {
      const jobs = [], sides = [];
      for (const side of ['left', 'right']) if (crops[side]) { jobs.push({ task: side, video: true, t: t0, image: await cropBitmap(this.video, crops[side], ROI) }); sides.push(side); }
      if (full) jobs.push({ task: 'full', video: true, t: t0, image: await createImageBitmap(this.video) });
      const { results } = await this.mp.run(jobs);
      const raw = {}, need = ['left', 'right'].filter((s) => !crops[s]);
      sides.forEach((side, i) => {
        const res = results[i], c = crops[side];
        this.stats.roi++;
        if (!res.landmarks.length) return;
        this.stats.roiHit++;
        const img = res.landmarks[0].map((p) => ({ x: (c.x0 + p.x * c.size) / c.W, y: (c.y0 + p.y * c.size) / c.H, z: p.z }));
        // Handedness label: MediaPipe's own left/right guess. When it disagrees with the side it's
        // used for, it has usually fitted a mirrored hand (back/palm swapped). HandState checks it.
        const hd = (res.handedness ?? res.handednesses)?.[0]?.[0];
        raw[side] = { world: res.worldLandmarks[0], image: img, roi: c, label: hd?.categoryName?.toLowerCase(), score: hd?.score };
      });
      if (full) {
        this.stats.full++;
        const res = results.at(-1);
        res.landmarks.forEach((img, i) => {
          let side = (res.handedness ?? res.handednesses)?.[i]?.[0]?.categoryName?.toLowerCase();
          if (im) {
            const dl = Math.hypot(img[0].x - im[LM.lWrist].x, img[0].y - im[LM.lWrist].y);
            const dr = Math.hypot(img[0].x - im[LM.rWrist].x, img[0].y - im[LM.rWrist].y);
            side = dl < dr ? 'left' : 'right';
          }
          if (!need.includes(side) || raw[side]) return;
          raw[side] = { world: res.worldLandmarks[i], image: img };
        });
      }
      this.raw = raw;
      this.ms = this.ms * 0.9 + (performance.now() - t0) * 0.1;
    })().catch((e) => console.error('hands', e)).finally(() => { this.busy = false; });
    return this.raw;
  }
  dispose() { this.mp?.close(); }
}
