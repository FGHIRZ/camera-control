// Page side of src/mpworker.js: MediaPipe models run in background workers so they never block
// rendering. One worker per model: MediaPipe's module build can only create one model per worker
// ("ModuleFactory not set" on the second), and separate workers also run in parallel.
// Testing switch: ?mpdelegate=CPU runs the MediaPipe models on the CPU instead of WebGL.
export const MP_DELEGATE = new URLSearchParams(globalThis.location?.search ?? '').get('mpdelegate') ?? 'GPU';

class Channel {
  constructor() {
    this.w = new Worker(new URL('./mpworker.js', import.meta.url), { type: 'module' });
    this.n = 0; this.pending = new Map();
    this.w.onmessage = ({ data }) => {
      const p = this.pending.get(data.id); if (!p) return;
      this.pending.delete(data.id);
      if (data.type === 'error') p.reject(new Error(data.error)); else p.resolve(data);
    };
    this.w.onerror = (e) => {
      for (const p of this.pending.values()) p.reject(new Error(e.message || 'MediaPipe worker failed to start'));
      this.pending.clear();
    };
  }
  call(msg, transfer = []) {
    const id = ++this.n;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.w.postMessage({ ...msg, id }, transfer); });
  }
}

export class MPWorker {
  // tasks: { name: { kind: 'pose' | 'hand' | 'face', options } } -> { delegates: { name: 'GPU' | 'CPU' } }
  async init(tasks, delegate = MP_DELEGATE) {
    this.ch = {};
    const delegates = {};
    await Promise.all(Object.entries(tasks).map(async ([name, spec]) => {
      const ch = this.ch[name] = new Channel();
      const r = await ch.call({ type: 'init', tasks: { [name]: spec }, delegate });
      delegates[name] = r.delegates[name];
    }));
    return { delegates };
  }
  // jobs: [{ task, image: ImageBitmap, video: bool, t }] -> { results: [...] } in job order.
  // Jobs for different models run at the same time.
  async run(jobs) {
    const res = await Promise.all(jobs.map((j) => this.ch[j.task].call({ type: 'run', jobs: [j] }, [j.image])));
    return { results: res.map((r) => r.results[0]), ms: Math.max(...res.map((r) => r.ms)) };
  }
  close() { for (const ch of Object.values(this.ch ?? {})) ch.w.terminate(); }
}

// Square crop of the video (pixels; areas outside the frame come out black) resized to size×size,
// without reading pixels back on the page. Rounds the crop in place so the caller maps points back
// with exactly the rectangle that was cut.
export function cropBitmap(video, c, size) {
  c.x0 = Math.round(c.x0); c.y0 = Math.round(c.y0); c.size = Math.max(1, Math.round(c.size));
  return createImageBitmap(video, c.x0, c.y0, c.size, c.size, { resizeWidth: size, resizeHeight: size, resizeQuality: 'medium' });
}
