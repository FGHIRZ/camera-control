// Experimental monocular depth (Depth Anything V2 Small, in-browser via transformers.js + WebGPU).
// Purpose: check whether a depth map settles what MediaPipe's z guesses badly, mainly
// "is this hand/elbow in front of or behind my chest?".
//
// The model outputs relative inverse depth (disparity: bigger = nearer), with unknown scale and
// shift. So per frame we only compare joints against the torso:
//   rel_j = (disp_j - disp_torso) / disp_torso   ≈ how much nearer than the chest (+ = nearer)
// and compare its sign / correlation with MediaPipe's world z (z grows away from the camera).
const LIB = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
const MODEL = 'onnx-community/depth-anything-v2-small';
const W = 252, H = 182; // multiples of 14 (ViT patch), ~16:9 like the webcam
const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];
export const DEPTH_JOINTS = [11, 12, 13, 14, 15, 16, 23, 24]; // shoulders, elbows, wrists, hips
const ARM = [13, 14, 15, 16];

export class DepthProbe {
  constructor(video) {
    this.video = video;
    this.canvas = new OffscreenCanvas(W, H);
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.state = 'off'; this.error = '';
    this.maxHz = 10;
    this.ms = 0; this.hz = 0; this.map = null; this.last = null;
    this.busy = false; this.lastRun = 0; this.runs = [];
    this.agree = { n: 0, ok: 0, xs: [], ys: [] };
    this.thumb = null; // ImageData for the overlay
  }

  async init() {
    this.state = 'loading';
    try {
      const { AutoModel, env } = await import(LIB);
      env.allowLocalModels = false;
      const device = navigator.gpu ? 'webgpu' : 'wasm';
      this.device = device;
      this.model = await AutoModel.from_pretrained(MODEL, { device, dtype: device === 'webgpu' ? 'fp16' : 'q8' });
      this.Tensor = (await import(LIB)).Tensor;
      this.state = 'on';
    } catch (e) {
      console.error(e); this.error = String(e.message || e); this.state = 'error';
    }
  }

  // Call every render frame with the latest raw pose ({image, world, t}); runs the model at <= maxHz.
  tick(rawPose) {
    if (this.state !== 'on' || this.busy || !this.video.videoWidth) return;
    const now = performance.now();
    if (now - this.lastRun < 1000 / this.maxHz) return;
    this.lastRun = now;
    this.busy = true;
    this.run(rawPose).catch((e) => { console.error(e); this.error = String(e.message || e); }).finally(() => { this.busy = false; });
  }

  async run(rawPose) {
    const t0 = performance.now();
    this.ctx.drawImage(this.video, 0, 0, W, H);
    const px = this.ctx.getImageData(0, 0, W, H).data;
    const n = W * H, data = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) data[c * n + i] = (px[i * 4 + c] / 255 - MEAN[c]) / STD[c];
    const out = await this.model({ pixel_values: new this.Tensor('float32', data, [1, 3, H, W]) });
    const pd = out.predicted_depth;
    const [oh, ow] = pd.dims.slice(-2);
    const map = pd.data instanceof Float32Array ? pd.data : Float32Array.from(pd.data);
    this.map = { data: map, w: ow, h: oh };
    const ms = performance.now() - t0;
    this.nRuns = (this.nRuns || 0) + 1;
    if (this.nRuns > 2) this.ms = this.ms ? this.ms * 0.8 + ms * 0.2 : ms; // skip WebGPU warm-up runs
    this.runs.push(performance.now()); while (this.runs.length && this.runs[0] < performance.now() - 2000) this.runs.shift();
    this.hz = this.runs.length / 2;
    if (rawPose) this.sample(rawPose);
    this.makeThumb();
  }

  // Disparity near an image point: 80th percentile of a small patch, so a thin arm wins over the
  // background behind it (the background is far = small disparity).
  at(x, y, r = 3) {
    const { data, w, h } = this.map;
    const cx = Math.round(x * (w - 1)), cy = Math.round(y * (h - 1));
    const v = [];
    for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) {
      const u = cx + i, q = cy + j;
      if (u >= 0 && q >= 0 && u < w && q < h) v.push(data[q * w + u]);
    }
    if (!v.length) return NaN;
    v.sort((a, b) => a - b);
    return v[Math.floor(v.length * 0.8)];
  }

  sample(raw) {
    const im = raw.image, wd = raw.world;
    // Torso reference: points a bit inside the shoulders/hips (pure body, not the edge).
    const lerp = (a, b, k) => ({ x: im[a].x + (im[b].x - im[a].x) * k, y: im[a].y + (im[b].y - im[a].y) * k });
    const chestPts = [lerp(11, 24, 0.3), lerp(12, 23, 0.3), lerp(11, 24, 0.5), lerp(12, 23, 0.5)];
    const torso = chestPts.map((p) => this.at(p.x, p.y, 2)).sort((a, b) => a - b)[1];
    const mpTorsoZ = (wd[11].z + wd[12].z + wd[23].z + wd[24].z) / 4;
    const rel = {}, mpDz = {};
    for (const j of DEPTH_JOINTS) {
      const p = im[j];
      if ((p.visibility ?? 1) < 0.5 || p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) continue;
      rel[j] = (this.at(p.x, p.y) - torso) / Math.abs(torso || 1);
      mpDz[j] = mpTorsoZ - wd[j].z; // + = nearer than the chest, in metres
    }
    this.last = { t: raw.t, torso, rel, mpDz };
    // Agreement on arm joints that MediaPipe clearly puts in front of / behind the chest.
    for (const j of ARM) {
      if (rel[j] === undefined) continue;
      const a = this.agree;
      a.xs.push(mpDz[j]); a.ys.push(rel[j]);
      if (a.xs.length > 600) { a.xs.shift(); a.ys.shift(); }
      if (Math.abs(mpDz[j]) > 0.12) { a.n++; if (Math.sign(mpDz[j]) === Math.sign(rel[j])) a.ok++; }
    }
  }

  // Pearson correlation between MediaPipe's depth offset and the depth map's, over the last ~60 s.
  get corr() {
    const { xs, ys } = this.agree, n = xs.length;
    if (n < 20) return NaN;
    const mx = xs.reduce((a, b) => a + b) / n, my = ys.reduce((a, b) => a + b) / n;
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
    return sxy / Math.sqrt(sxx * syy || 1);
  }

  get statsText() {
    if (this.state === 'loading') return 'depth: loading model…';
    if (this.state === 'error') return `depth: error ${this.error.slice(0, 60)}`;
    if (this.state !== 'on') return '';
    const a = this.agree, c = this.corr;
    return `depth ${this.ms.toFixed(0)} ms · ${this.hz.toFixed(1)} Hz (${this.device})` +
      (a.n ? ` · arms agree ${Math.round(100 * a.ok / a.n)}% (${a.n})` : '') + (Number.isFinite(c) ? ` · r ${c.toFixed(2)}` : '');
  }

  makeThumb() {
    const { data, w, h } = this.map;
    let lo = Infinity, hi = -Infinity;
    for (const v of data) { if (v < lo) lo = v; if (v > hi) hi = v; }
    const img = new ImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      const k = (data[i] - lo) / (hi - lo || 1); // 1 = near
      img.data[i * 4] = 255 * Math.min(1, k * 1.6);
      img.data[i * 4 + 1] = 255 * k * k;
      img.data[i * 4 + 2] = 255 * (1 - k) * 0.6;
      img.data[i * 4 + 3] = 255;
    }
    this.thumb = img;
  }
}
