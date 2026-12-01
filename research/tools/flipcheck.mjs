// Palm flips in the raw MediaPipe hands: how often consecutive measurements jump by a large angle,
// how long the flipped state lasts, and around which palm axis the jump happens.
//   node research/tools/flipcheck.mjs research/recordings/<session>.json
import fs from 'fs';
import { palmQuat, qangle } from '../../src/handmotion.js';
const file = process.argv[2];
const j = JSON.parse(fs.readFileSync(file));
const P = (a) => a.map(([x, y, z]) => ({ x, y, z: z ?? 0 }));
const qconj = (q) => [q[0], -q[1], -q[2], -q[3]];
const qmul = (a, b) => [a[0]*b[0]-a[1]*b[1]-a[2]*b[2]-a[3]*b[3], a[0]*b[1]+a[1]*b[0]+a[2]*b[3]-a[3]*b[2], a[0]*b[2]-a[1]*b[3]+a[2]*b[0]+a[3]*b[1], a[0]*b[3]+a[1]*b[2]-a[2]*b[1]+a[3]*b[0]];
for (const side of ['left', 'right']) {
  const ms = j.frames.filter((f) => f.hands?.[side]).map((f) => ({ t: f.t, phase: f.phase, q: palmQuat(P(f.hands[side].world), side), img: f.hands[side].image }));
  const hist = [0, 0, 0, 0, 0, 0]; const big = [];
  for (let i = 1; i < ms.length; i++) {
    if (ms[i].t - ms[i - 1].t > 120) continue;
    const a = qangle(ms[i - 1].q, ms[i].q); hist[Math.min(5, Math.floor(a / 30))]++;
    if (a > 90) {
      // axis of the jump in the previous palm frame (x = fwd, y = across, z = normal)
      let d = qmul(qconj(ms[i - 1].q), ms[i].q); if (d[0] < 0) d = d.map((v) => -v);
      const s = Math.hypot(d[1], d[2], d[3]) || 1;
      // how many frames until it comes back within 45° of the pre-jump pose
      let back = -1; for (let k = i + 1; k < Math.min(ms.length, i + 30); k++) if (qangle(ms[i - 1].q, ms[k].q) < 45) { back = k - i; break; }
      big.push({ t: ((ms[i].t - j.frames[0].t) / 1000).toFixed(1), ph: ms[i].phase, ang: a.toFixed(0), axis: [d[1] / s, d[2] / s, d[3] / s].map((v) => v.toFixed(2)).join(','), back });
    }
  }
  console.log(`${side}: ${ms.length} measurements; jump hist 0-30/30-60/60-90/90-120/120-150/150+:`, hist.join(' / '));
  const byAx = { fwd: 0, across: 0, normal: 0 };
  for (const b of big) { const a = b.axis.split(',').map(Math.abs); byAx[['fwd', 'across', 'normal'][a.indexOf(Math.max(...a))]]++; }
  console.log('  >90° jumps by main axis:', byAx, ' back-within-45° after N frames:', big.map((b) => b.back).join(' '));
  for (const b of big.slice(0, 25)) console.log('  ', b);
}
