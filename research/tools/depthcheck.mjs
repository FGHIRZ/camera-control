// Depth check: which one knows better whether a hand is in front of the chest, the depth map or
// MediaPipe's z? Reference ("truth"): how big the hand looks in the image relative to the shoulder
// width (a hand nearer the camera looks bigger; pinhole: size ∝ 1/distance). Independent of both.
//   node research/tools/depthcheck.mjs research/recordings/<file>.json
import fs from 'fs';
const j = JSON.parse(fs.readFileSync(process.argv[2]));
const F = j.frames;
const W = 16 / 9; // image aspect: normalised x is stretched
const dist = (a, b) => Math.hypot((a[0] - b[0]) * W, a[1] - b[1]);
let pose = null, hands = null;
const rows = [];
for (const f of F) {
  if (f.pose) pose = f.pose;
  if (f.hands) hands = f.hands;
  if (!f.depth || !pose || !hands) continue;
  const im = pose.image, wd = pose.world;
  const shW = dist(im[11], im[12]);
  const torsoZ = (wd[11][2] + wd[12][2] + wd[23][2] + wd[24][2]) / 4;
  for (const [side, jn] of [['left', 15], ['right', 16]]) {
    const h = hands[side];
    if (!h || f.depth.rel[jn] === undefined) continue;
    const hs = dist(h.image[0], h.image[9]) + dist(h.image[5], h.image[17]); // palm length + width
    rows.push({ phase: f.phase, side, truth: Math.log(hs / shW), depth: f.depth.rel[jn], mp: torsoZ - wd[jn][2] });
  }
}
// The truth is a log size ratio: centre it per side (hand vs shoulder size differs by person).
for (const side of ['left', 'right']) {
  const r = rows.filter((x) => x.side === side), m = r.map((x) => x.truth).sort((a, b) => a - b)[r.length >> 1];
  r.forEach((x) => { x.truth -= m; });
}
const corr = (r, k) => {
  const n = r.length; if (n < 8) return NaN;
  const mx = r.reduce((a, x) => a + x.truth, 0) / n, my = r.reduce((a, x) => a + x[k], 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (const x of r) { sxy += (x.truth - mx) * (x[k] - my); sxx += (x.truth - mx) ** 2; syy += (x[k] - my) ** 2; }
  return sxy / Math.sqrt(sxx * syy || 1);
};
// Sign agreement on frames where the truth is clear (hand > ~25% bigger or smaller than usual).
const agree = (r, k) => { const c = r.filter((x) => Math.abs(x.truth) > 0.22); return c.length ? [Math.round(100 * c.filter((x) => Math.sign(x[k]) === Math.sign(x.truth)).length / c.length), c.length] : [NaN, 0]; };
const show = (name, r) => {
  const [ad, n] = agree(r, 'depth'), [am] = agree(r, 'mp');
  console.log(name.padEnd(12), String(r.length).padStart(5), corr(r, 'depth').toFixed(2).padStart(9), corr(r, 'mp').toFixed(2).padStart(9),
    `${ad}%`.padStart(9), `${am}%`.padStart(9), String(n).padStart(6));
};
console.log('phase'.padEnd(12), 'n'.padStart(5), 'r depth'.padStart(9), 'r mp'.padStart(9), 'agr depth'.padStart(9), 'agr mp'.padStart(9), 'clear'.padStart(6));
for (const ph of [...new Set(rows.map((x) => x.phase))]) show(ph, rows.filter((x) => x.phase === ph));
show('ALL', rows);
