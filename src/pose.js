import { MPWorker } from './mpclient.js';
import { LandmarkFilter, OneEuro } from './filters.js';
import { solveRoot } from './rootsolve.js';

export { LM, BONES } from './landmarks.js';

// Every source returns the same pose shape, so gestures / avatar / overlay never care which AI ran:
//   { image: 33×{x,y,z,visibility} (normalised), world: 33×{x,y,z} (metres, hip-centred,
//     x = person's left, y = down, z = away from camera), root: {x,y,z} | null (camera space), dt }
// The same object is returned until a new camera frame has been processed.

export const SOURCES = {
  'mp-lite':  { label: 'MediaPipe Lite · browser', kind: 'browser', model: 'lite' },
  'mp-full':  { label: 'MediaPipe Full · browser', kind: 'browser', model: 'full' },
  'mp-heavy': { label: 'MediaPipe Heavy · browser', kind: 'browser', model: 'heavy' },
  'srv-mp':   { label: 'MediaPipe · local server', kind: 'server', cfg: { backend: 'mediapipe', complexity: 1 } },
  'ihmr-small-1':  { label: 'InstantHMR Small fit1 · server', kind: 'server', cfg: { backend: 'instanthmr', model: 'small', fit: 1, detector: 'nano', detector_stride: 2 } },
  'ihmr-small-2':  { label: 'InstantHMR Small fit2 · server', kind: 'server', cfg: { backend: 'instanthmr', model: 'small', fit: 2, detector: 'nano', detector_stride: 2 } },
  'ihmr-medium-2': { label: 'InstantHMR Medium fit2 · server', kind: 'server', cfg: { backend: 'instanthmr', model: 'medium', fit: 2, detector: 'nano', detector_stride: 2 } },
  'obt-b-small': { label: 'open-body-tracker v0.5 small · browser', kind: 'obt', model: 'v0.5.0-small' },
  'obt-b-base':  { label: 'open-body-tracker v0.4 base · browser', kind: 'obt', model: 'v0.4.0' },
  'obt-small': { label: 'open-body-tracker v0.5 small · server', kind: 'server', cfg: { backend: 'obt', model: 'v0.5.0-small' } },
  'obt-base':  { label: 'open-body-tracker v0.4 base · server', kind: 'server', cfg: { backend: 'obt', model: 'v0.4.0' } },
};

export async function startCamera(video) {
  // ?video=research/recordings/<session>.webm plays a recorded webcam video instead (looped): repeatable
  // profiling and testing without standing in front of the camera.
  const file = new URLSearchParams(location.search).get('video');
  if (file) { video.srcObject = null; video.src = file; video.loop = true; video.muted = true; await video.play(); return; }
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
    audio: false,
  });
  video.srcObject = stream;
  await video.play();
}

export function createSource(id, video) {
  const s = SOURCES[id];
  if (s.kind === 'obt') return new BrowserObt(video, s.model);
  return s.kind === 'browser' ? new BrowserMediaPipe(video, s.model) : new ServerSource(video, s.cfg);
}

class SourceBase {
  constructor(video) {
    this.video = video;
    this.imgFilter = new LandmarkFilter(33, 1.5, 0.05);
    this.worldFilter = new LandmarkFilter(33, 1.5, 0.05);
    this.rootFilter = [new OneEuro(1, 0.05), new OneEuro(1, 0.05), new OneEuro(1, 0.05)];
    this.lastT = performance.now();
    this.last = null;
    this.stats = { fps: 0, ms: 0, latency: 0 };
    this._n = 0; this._t = performance.now();
  }
  publish(image, world, root, extra, hands = null) {
    const now = performance.now();
    // Models without a camera-space position (MediaPipe, open-body-tracker): solve it from the 2D
    // points + 3D skeleton (src/rootsolve.js), so walking around the room moves the avatar.
    if (!root && this.video?.videoWidth) root = solveRoot(world, image, this.video.videoWidth, this.video.videoHeight);
    const dt = Math.min((now - this.lastT) / 1000, 0.1);
    this.lastT = now;
    this.last = {
      image: this.imgFilter.apply(image, dt),
      world: this.worldFilter.apply(world, dt),
      root: root ? { x: this.rootFilter[0].filter(root[0], dt), y: this.rootFilter[1].filter(root[1], dt), z: this.rootFilter[2].filter(root[2], dt) } : null,
      extra, hands, dt,
      // Unfiltered copy for the avatar solver (it does its own filtering) and for recordings.
      raw: { image, world, root, t: now, vt: this.frameVT ?? this.video?.currentTime },
    };
    this._n++;
    if (now - this._t > 1000) { this.stats.fps = (this._n * 1000) / (now - this._t); this._n = 0; this._t = now; }
  }
  dispose() {}
}

// ---------- open-body-tracker in the browser (onnxruntime-web, WebGPU) ----------
// Port of the project's own pipeline (server/vendor/open-body-tracker/web/app.js + src/*.py):
// YOLOX-nano finds the person (every second, or when tracking is lost); otherwise the box comes from
// the previous pose. 192x256 crop (aspect kept, 25% margin) -> 23 points in 2D + metric 3D in the
// crop's ray frame, turned into camera axes (65° horizontal field of view assumed).
// Scored against the teacher on recorded sessions: about half MediaPipe's limb angle error.
const ORT_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs';
const OBT_DIR = 'research/models/obt/'; // relative: also works under a GitHub Pages project path
// obt 23 (COCO-17 + feet) -> MediaPipe 33 (missing points reuse the nearest one).
const OBT_FOR_MP = [0, 1, 1, 1, 2, 2, 2, 3, 4, 0, 0, 5, 6, 7, 8, 9, 10, 9, 10, 9, 10, 9, 10, 11, 12, 13, 14, 15, 16, 19, 22, 17, 20];
class BrowserObt extends SourceBase {
  static CW = 192; static CH = 256; static DET = 416;
  constructor(video, model) { super(video); this.model = model; this.lastVideoTime = -1; this.busy = false; this.box = null; this.detAt = -1e9; }

  async init(onStatus = () => {}) {
    onStatus('Loading onnxruntime-web…');
    this.ort = await import(ORT_URL);
    const provider = navigator.gpu ? 'webgpu' : 'wasm';
    this.provider = provider;
    const load = async (name) => {
      onStatus(`Loading ${name}…`);
      const r = await fetch(OBT_DIR + name);
      if (!r.ok) throw new Error(`${name} not found in models/obt (download it first)`);
      return this.ort.InferenceSession.create(new Uint8Array(await r.arrayBuffer()), { executionProviders: [provider], graphOptimizationLevel: 'all' });
    };
    this.det = await load('yolox_nano.onnx');
    this.pose = await load(`obt-body-${this.model}-fp16.onnx`);
    this.cropC = new OffscreenCanvas(BrowserObt.CW, BrowserObt.CH); this.cropX = this.cropC.getContext('2d', { willReadFrequently: true });
    this.detC = new OffscreenCanvas(BrowserObt.DET, BrowserObt.DET); this.detX = this.detC.getContext('2d', { willReadFrequently: true });
    this.grid = [];
    for (const stride of [8, 16, 32]) { const n = BrowserObt.DET / stride; for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) this.grid.push([x, y, stride]); }
  }

  async findPerson(W, H) {
    const D = BrowserObt.DET, ratio = Math.min(D / W, D / H), x = this.detX;
    x.fillStyle = 'rgb(114,114,114)'; x.fillRect(0, 0, D, D);
    x.drawImage(this.video, 0, 0, W * ratio, H * ratio);
    const px = x.getImageData(0, 0, D, D).data, n = D * D, inp = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) { inp[i] = px[i * 4 + 2]; inp[n + i] = px[i * 4 + 1]; inp[2 * n + i] = px[i * 4]; } // BGR 0-255
    const out = (await this.det.run({ [this.det.inputNames[0]]: new this.ort.Tensor('float32', inp, [1, 3, D, D]) }))[this.det.outputNames[0]].data;
    let best = -1, bs = 0.3;
    for (let i = 0; i < this.grid.length; i++) { const sc = out[i * 85 + 4] * out[i * 85 + 5]; if (sc > bs) { bs = sc; best = i; } }
    if (best < 0) return null;
    const [gx, gy, st] = this.grid[best], o = best * 85;
    const cx = (out[o] + gx) * st / ratio, cy = (out[o + 1] + gy) * st / ratio, w = Math.exp(out[o + 2]) * st / ratio, h = Math.exp(out[o + 3]) * st / ratio;
    const l = Math.max(0, cx - w / 2), t = Math.max(0, cy - h / 2), r = Math.min(W, cx + w / 2), b = Math.min(H, cy + h / 2);
    return r > l && b > t ? [l, t, r - l, b - t] : null;
  }

  rayToCamera(u, v, W, H) {
    const f = W / 2 / Math.tan(65 * Math.PI / 360);
    let r = [(u - W / 2) / f, (v - H / 2) / f, 1]; const n = Math.hypot(...r); r = r.map((c) => c / n);
    const a = [r[1], -r[0], 0], sin = Math.hypot(a[0], a[1]), cos = r[2];
    if (sin < 1e-12) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const K = [[0, -a[2], a[1]], [a[2], 0, -a[0]], [-a[1], a[0], 0]], k = (1 - cos) / (sin * sin);
    return [0, 1, 2].map((i) => [0, 1, 2].map((j) => (i === j ? 1 : 0) + K[i][j] + k * [0, 1, 2].reduce((t, m) => t + K[i][m] * K[m][j], 0)));
  }

  async estimate(box, W, H) {
    const { CW, CH } = BrowserObt, [x, y, w0, h0] = box;
    const w = Math.max(w0, h0 * CW / CH) * 1.25, h = w * CH / CW, sx = x + w0 / 2 - w / 2, sy = y + h0 / 2 - h / 2;
    const c = this.cropX;
    c.setTransform(1, 0, 0, 1, 0, 0); c.fillStyle = '#000'; c.fillRect(0, 0, CW, CH);
    c.setTransform(CW / w, 0, 0, CH / h, -sx * CW / w, -sy * CH / h); c.drawImage(this.video, 0, 0); c.setTransform(1, 0, 0, 1, 0, 0);
    const px = c.getImageData(0, 0, CW, CH).data, n = CW * CH, inp = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) { inp[i] = px[i * 4]; inp[n + i] = px[i * 4 + 1]; inp[2 * n + i] = px[i * 4 + 2]; } // RGB 0-255
    const out = await this.pose.run({ crop: new this.ort.Tensor('float32', inp, [1, 3, CH, CW]) });
    const s = w / CW, R = this.rayToCamera(sx + 96 * s, sy + 128 * s, W, H), XY = out.xy.data, XYZ = out.xyz.data, SC = out.score.data;
    const xy = [], xyz = [], score = Array.from(SC);
    for (let k = 0; k < 23; k++) {
      xy.push([sx + XY[k * 2] * s, sy + XY[k * 2 + 1] * s]);
      const p = [XYZ[k * 3], XYZ[k * 3 + 1], XYZ[k * 3 + 2]];
      xyz.push([0, 1, 2].map((j) => p[0] * R[0][j] + p[1] * R[1][j] + p[2] * R[2][j]));
    }
    const hip = [0, 1, 2].map((i) => (xyz[11][i] + xyz[12][i]) / 2);
    return { xy, score, xyz: xyz.map((p) => p.map((v, i) => v - hip[i])) };
  }

  boxFromPose(r, W, H) {
    const good = r.xy.filter((_, k) => r.score[k] >= 0.3);
    if (good.length < 8) return null;
    let l = Infinity, t = Infinity, rr = -Infinity, b = -Infinity;
    for (const [x, y] of good) { l = Math.min(l, x); t = Math.min(t, y); rr = Math.max(rr, x); b = Math.max(b, y); }
    const mx = (rr - l) * 0.15, my = (b - t) * 0.15;
    l = Math.max(0, l - mx); t = Math.max(0, t - my); rr = Math.min(W, rr + mx); b = Math.min(H, b + my);
    return Math.min(rr - l, b - t) >= 8 ? [l, t, rr - l, b - t] : null;
  }

  // Async model, sync render loop: start a frame when idle, publish when it's done.
  detect() {
    if (!this.pose || this.video.readyState < 2) return this.last;
    if (this.busy || this.video.currentTime === this.lastVideoTime) return this.last;
    this.lastVideoTime = this.video.currentTime;
    const vt = this.video.currentTime, W = this.video.videoWidth, H = this.video.videoHeight, t0 = performance.now();
    this.busy = true;
    (async () => {
      if (!this.box || t0 - this.detAt > 1000) { this.box = await this.findPerson(W, H); this.detAt = t0; }
      if (!this.box) { this.last = null; return; }
      const r = await this.estimate(this.box, W, H);
      this.box = this.boxFromPose(r, W, H);
      const vis = r.score.map((sc) => Math.max(0, Math.min(1, (sc - 3) / 5))); // max logits ~7-12 when clearly seen
      const image = OBT_FOR_MP.map((j) => ({ x: r.xy[j][0] / W, y: r.xy[j][1] / H, z: 0, visibility: vis[j] }));
      const world = OBT_FOR_MP.map((j) => ({ x: r.xyz[j][0], y: r.xyz[j][1], z: r.xyz[j][2], visibility: vis[j] }));
      this.frameVT = vt;
      this.publish(image, world, null, null);
      this.stats.ms = this.stats.ms * 0.9 + (performance.now() - t0) * 0.1;
    })().catch((e) => console.error('obt', e)).finally(() => { this.busy = false; });
    return this.last;
  }

  get statsText() { return `${this.stats.ms.toFixed(1)} ms · ${this.provider} · ${this.stats.fps.toFixed(0)} fps`; }
  dispose() { this.det?.release?.(); this.pose?.release?.(); }
}

// MediaPipe Pose in a background worker (src/mpworker.js): on the page's main thread it blocked
// rendering for every camera frame. detect() starts a frame when the worker is idle and returns the
// latest finished pose, like the other async sources.
class BrowserMediaPipe extends SourceBase {
  static MODELS = {
    lite: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task',
    full: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/latest/pose_landmarker_full.task',
    heavy: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_heavy/float16/latest/pose_landmarker_heavy.task',
  };
  constructor(video, model) { super(video); this.model = model; this.lastVideoTime = -1; this.busy = false; }

  async init(onStatus = () => {}) {
    onStatus('Loading MediaPipe ' + this.model + '…');
    this.mp = new MPWorker();
    const r = await this.mp.init({ pose: { kind: 'pose', options: {
      baseOptions: { modelAssetPath: BrowserMediaPipe.MODELS[this.model] },
      runningMode: 'VIDEO', numPoses: 1,
      minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
    } } });
    this.delegate = r.delegates.pose;
  }

  detect() {
    if (!this.mp || this.video.readyState < 2) return this.last;
    if (this.busy || this.video.currentTime === this.lastVideoTime) return this.last;
    this.lastVideoTime = this.video.currentTime;
    const vt = this.video.currentTime, t0 = performance.now();
    this.busy = true;
    (async () => {
      const image = await createImageBitmap(this.video);
      const [res] = (await this.mp.run([{ task: 'pose', video: true, t: t0, image }])).results;
      this.stats.ms = this.stats.ms * 0.9 + (performance.now() - t0) * 0.1;
      this.stats.latency = this.stats.ms;
      if (!res.landmarks?.length) { this.last = null; return; }
      this.frameVT = vt;
      this.publish(res.landmarks[0], res.worldLandmarks[0], null, null);
    })().catch((e) => console.error('pose', e)).finally(() => { this.busy = false; });
    return this.last;
  }

  get statsText() { return `${this.stats.ms.toFixed(1)} ms · ${this.delegate} · ${this.stats.fps.toFixed(0)} fps`; }
  dispose() { this.mp?.close(); }
}

class ServerSource extends SourceBase {
  constructor(video, cfg, url = 'ws://127.0.0.1:8765') {
    super(video);
    this.cfg = cfg; this.url = url;
    this.canvas = document.createElement('canvas');
    this.inFlight = false;
    this.server = {};
    this.persons = 0;
  }

  init(onStatus = () => {}) {
    return new Promise((resolve, reject) => {
      onStatus('Connecting to pose server…');
      const ws = new WebSocket(this.url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      let settled = false;
      ws.onopen = () => {
        onStatus(`Loading ${this.cfg.backend} on server (first time can take minutes)…`);
        ws.send(JSON.stringify({ type: 'config', ...this.cfg }));
      };
      ws.onerror = () => { if (!settled) { settled = true; reject(new Error('pose server not running on ' + this.url)); } };
      ws.onclose = () => { this.closed = true; if (!settled) { settled = true; reject(new Error('pose server closed the connection')); } };
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'status') {
          if (msg.state === 'ready') { this.info = msg.info; if (!settled) { settled = true; resolve(); } }
          if (msg.state === 'error' && !settled) { settled = true; reject(new Error(msg.error)); }
          return;
        }
        if (msg.type !== 'pose') return;
        this.inFlight = false;
        this.stats.latency = this.stats.latency * 0.85 + (performance.now() - this.sentAt) * 0.15;
        this.server = msg.ms;
        this.persons = msg.persons.length;
        const p = msg.persons[0];
        if (!p) { this.last = null; this.detect(); return; }
        this.publish(
          p.image.map(([x, y, v]) => ({ x, y, z: 0, visibility: v })),
          // Per-joint confidence comes with the image points (InstantHMR sends 1).
          p.world.map(([x, y, z], i) => ({ x, y, z, visibility: p.image[i]?.[2] ?? 1 })),
          p.root, p.extra, p.hands,
        );
        this.detect(); // pipeline: ship the next frame right away instead of waiting for the next render
      };
    });
  }

  // Keep exactly one frame in flight: lowest latency, the server never queues stale frames.
  // Frames go as raw RGB (header: uint16 width, uint16 height). The browser's JPEG encoder
  // stalls ~1 s while MediaPipe uses the GPU; raw pixels cost ~5 ms and localhost has bandwidth.
  detect() {
    // Only new camera frames: re-sending the same one costs a pixel read-back on the main thread
    // and makes the server redo work for nothing.
    if (this.ws?.readyState === 1 && !this.inFlight && this.video.readyState >= 2 && this.video.currentTime !== this.frameVT) {
      const vw = this.video.videoWidth, vh = this.video.videoHeight;
      const w = Math.min(640, vw), h = Math.round((vh * w) / vw);
      if (this.canvas.width !== w) {
        this.canvas.width = w; this.canvas.height = h;
        this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
        this.buf = new Uint8Array(4 + w * h * 3);
        new DataView(this.buf.buffer).setUint16(0, w, true);
        new DataView(this.buf.buffer).setUint16(2, h, true);
      }
      this.ctx.drawImage(this.video, 0, 0, w, h);
      const src = this.ctx.getImageData(0, 0, w, h).data, dst = this.buf;
      for (let p = 0, q = 4; p < src.length; p += 4, q += 3) { dst[q] = src[p]; dst[q + 1] = src[p + 1]; dst[q + 2] = src[p + 2]; }
      this.inFlight = true;
      this.frameVT = this.video.currentTime;
      this.sentAt = performance.now();
      this.ws.send(this.buf);
    }
    return this.last;
  }

  get statsText() {
    const s = this.server;
    const model = s.det !== undefined ? `det ${s.det?.toFixed(0)} + hmr ${s.hmr?.toFixed(1)}` : `model ${s.model?.toFixed(1) ?? '—'}`;
    return `${model} ms · rt ${this.stats.latency.toFixed(0)} ms · ${this.stats.fps.toFixed(0)} fps`;
  }
  dispose() { this.ws?.close(); }
}
