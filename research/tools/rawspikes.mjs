// Raw tracker spikes: how often MediaPipe's wrist/elbow jumps > 8 cm for one frame and comes back.
//   node research/tools/rawspikes.mjs research/recordings/<file>.json
import fs from 'fs';
const j = JSON.parse(fs.readFileSync(process.argv[2]));
const fr = j.frames.filter((f) => f.pose).map((f) => ({ ph: f.phase, w: f.pose.world, im: f.pose.image }));
const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const d2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
for (const jn of [13, 14, 15, 16]) {
  let big = 0, spike = 0, spikeZ = 0, spikeImg = 0;
  for (let i = 1; i < fr.length - 1; i++) {
    const a = fr[i - 1].w[jn], b = fr[i].w[jn], c = fr[i + 1].w[jn];
    if (d(a, b) <= 0.08) continue;
    big++;
    if (d(a, c) < 0.4 * d(a, b)) {
      spike++;
      if (Math.abs(b[2] - a[2]) > Math.hypot(b[0] - a[0], b[1] - a[1])) spikeZ++;
      if (d2(fr[i - 1].im[jn], fr[i].im[jn]) < 0.02) spikeImg++;
    }
  }
  console.log(`joint ${jn}: jumps>8cm ${big}, one-frame spikes ${spike} (mostly depth ${spikeZ}, image barely moved ${spikeImg})`);
}
