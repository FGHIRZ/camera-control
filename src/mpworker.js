// MediaPipe models in a Web Worker: body, hands and head tracking used to run on the page's main
// thread, where each call blocked rendering for 15-50 ms (the GPU is shared with the pose server and
// the 3D view). Here they run in the background; the page sends cropped frames (ImageBitmaps) and
// gets landmarks back a few ms later. Uses MediaPipe's ES-module WASM build (FilesetResolver's
// second argument), the only one that loads in a module worker. One model per worker: that build
// can't create a second one (src/mpclient.js starts a worker per model).
import { FilesetResolver, HandLandmarker, FaceLandmarker, PoseLandmarker } from 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/vision_bundle.mjs';

const WASM = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/wasm';
const KINDS = { hand: HandLandmarker, face: FaceLandmarker, pose: PoseLandmarker };
let fileset = null;
const tasks = {};

async function create(spec, delegate) {
  const Kind = KINDS[spec.kind];
  const opts = { ...spec.options, baseOptions: { ...spec.options.baseOptions, delegate } };
  // GPU in a worker needs its own canvas (there's no document to make one from).
  if (delegate === 'GPU') opts.canvas = new OffscreenCanvas(1, 1);
  return Kind.createFromOptions(fileset, opts);
}

// Results are plain data, but cloned through JSON to drop anything a postMessage can't carry.
const plain = (r) => JSON.parse(JSON.stringify(r));

onmessage = async ({ data: m }) => {
  try {
    if (m.type === 'init') {
      fileset ??= await FilesetResolver.forVisionTasks(WASM, true);
      const used = {};
      for (const [name, spec] of Object.entries(m.tasks)) {
        try { tasks[name] = await create(spec, m.delegate ?? 'GPU'); used[name] = m.delegate ?? 'GPU'; }
        catch (e) { tasks[name] = await create(spec, 'CPU'); used[name] = 'CPU'; }
      }
      postMessage({ type: 'ready', id: m.id, delegates: used });
    } else if (m.type === 'run') {
      const t0 = performance.now();
      const results = m.jobs.map((j) => {
        const task = tasks[j.task];
        const r = j.video ? task.detectForVideo(j.image, j.t) : task.detect(j.image);
        j.image.close();
        return plain(r);
      });
      postMessage({ type: 'result', id: m.id, results, ms: performance.now() - t0 });
    }
  } catch (e) {
    for (const j of m.jobs ?? []) j.image?.close?.();
    postMessage({ type: 'error', id: m.id, error: String(e?.message ?? e) });
  }
};
