// Head tracking: MediaPipe Face Landmarker on a crop around the head (from the body pose), with
// the facial transformation matrix = head rotation in camera space.
// Like hands, a face 2-3 m from the webcam is too small for the full-frame face detector (it's
// built for selfie distance), so we crop a square around the head and upscale it.
//
// Axes: the matrix lives in MediaPipe's metric space (x = image right, y = up, z = toward the
// camera), which is exactly the avatar's root space in mirror mode (Character.mp), so its columns
// can be used directly: column 0 = the head's left (image right), column 1 = head up.
import { LM } from './landmarks.js';
import { MPWorker, cropBitmap } from './mpclient.js';

const MODEL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task';
const ROI = 256;

export class BrowserFace {
  constructor(video) {
    this.video = video; this.lastVideoTime = -1; this.ms = 0; this.busy = false;
    this.head = null;   // { left, up, fwd: {x,y,z} in avatar root space, t, crop }
    this.stats = { runs: 0, hits: 0 };
  }

  async init() {
    // Runs in a worker (src/mpworker.js) so it never blocks rendering.
    this.mp = new MPWorker();
    const r = await this.mp.init({ face: { kind: 'face', options: {
      baseOptions: { modelAssetPath: MODEL },
      runningMode: 'VIDEO', numFaces: 1,
      outputFacialTransformationMatrixes: true, outputFaceBlendshapes: false,
      minFaceDetectionConfidence: 0.4, minFacePresenceConfidence: 0.4, minTrackingConfidence: 0.4,
    } } });
    this.delegate = r.delegates.face;
  }

  // Square crop (video pixels) around the head, sized from the shoulder width.
  crop(im) {
    const W = this.video.videoWidth, H = this.video.videoHeight;
    const n = im[LM.nose], l = im[LM.lShoulder], r = im[LM.rShoulder];
    if ((n.visibility ?? 1) < 0.3) return null;
    const sw = Math.hypot((l.x - r.x) * W, (l.y - r.y) * H);
    const size = Math.min(Math.max(sw * 1.3, H * 0.12), H);
    return { x0: n.x * W - size / 2, y0: n.y * H - size * 0.55, size, W, H };
  }

  // body: current pose (for the crop). Returns the latest head orientation (or null); the model
  // runs in the background and the result lands a frame or two later.
  detect(body) {
    if (!this.mp || this.video.readyState < 2) return this.head;
    if (this.busy || this.video.currentTime === this.lastVideoTime) return this.head;
    this.lastVideoTime = this.video.currentTime;
    this.busy = true;
    const t0 = performance.now();
    const im = body?.raw?.image ?? body?.image;
    const c = im ? this.crop(im) : null;
    (async () => {
      const image = c ? await cropBitmap(this.video, c, ROI) : await createImageBitmap(this.video);
      const [res] = (await this.mp.run([{ task: 'face', video: true, t: t0, image }])).results;
      this.stats.runs++;
      const m = res.facialTransformationMatrixes?.[0]?.data;
      if (m) {
        this.stats.hits++;
        // Column-major 4x4: columns 0/1/2 = the face's x (image right = subject's left), y (up),
        // z (out of the face, toward the camera when facing it).
        const col = (i) => { const x = m[i * 4], y = m[i * 4 + 1], z = m[i * 4 + 2], L = Math.hypot(x, y, z) || 1; return { x: x / L, y: y / L, z: z / L }; };
        this.head = { left: col(0), up: col(1), fwd: col(2), t: t0, crop: c };
      }
      this.ms = this.ms * 0.9 + (performance.now() - t0) * 0.1;
    })().catch((e) => console.error('head', e)).finally(() => { this.busy = false; });
    return this.head;
  }
  dispose() { this.mp?.close(); }
}
