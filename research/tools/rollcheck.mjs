// Forearm roll of the raw MediaPipe palms, relative to the arm's own plane (shoulder-elbow-wrist).
// If back/palm swaps land outside the range a real forearm can roll to, the body can veto them.
//   node research/tools/rollcheck.mjs research/recordings/<session>.json ...
import fs from 'fs';
import { palmQuat } from '../../src/handmotion.js';
const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const norm = (a) => { const l = Math.hypot(a.x, a.y, a.z) || 1; return { x: a.x / l, y: a.y / l, z: a.z / l }; };
const rej = (a, f) => sub(a, { x: f.x * dot(a, f), y: f.y * dot(a, f), z: f.z * dot(a, f) });
const qrot = (q, v) => { const [w, x, y, z] = q; const tx = 2 * (y * v.z - z * v.y), ty = 2 * (z * v.x - x * v.z), tz = 2 * (x * v.y - y * v.x); return { x: v.x + w * tx + (y * tz - z * ty), y: v.y + w * ty + (z * tx - x * tz), z: v.z + w * tz + (x * ty - y * tx) }; };
const P = (a) => a.map(([x, y, z, v]) => ({ x, y, z: z ?? 0, visibility: v ?? 1 }));
export function roll(bw, hw, side) {
  const [S, E, W] = side === 'left' ? [11, 13, 15] : [12, 14, 16];
  if ([S, E, W].some((i) => (bw[i].visibility ?? 1) < 0.5)) return null;
  const f = norm(sub(bw[W], bw[E])), u = sub(bw[E], bw[S]);
  const bend = Math.acos(Math.max(-1, Math.min(1, dot(norm(u), f)))) * 180 / Math.PI;
  const r = rej(u, f); if (Math.hypot(r.x, r.y, r.z) < 1e-3) return null;
  const ref = norm(r), ref2 = cross(f, ref);
  const n = qrot(palmQuat(hw, side), { x: 0, y: 0, z: 1 });
  return { bend, phi: Math.atan2(dot(n, ref2), dot(n, ref)) * 180 / Math.PI };
}
if (process.argv[1].endsWith('rollcheck.mjs')) for (const file of process.argv.slice(2)) {
  const j = JSON.parse(fs.readFileSync(file));
  const bodyFile = ['.obt-v0.4.0.json'].map((x) => file.replace(/\.json$/, x)).find(fs.existsSync);
  const B = bodyFile ? JSON.parse(fs.readFileSync(bodyFile)) : null; // body world from obt when re-run offline
  console.log(file.split(/[\/]/).pop());
  let body = null;
  for (const side of ['left', 'right']) {
    const hist = new Array(12).fill(0);
    for (const [i, f] of j.frames.entries()) {
      if (f.pose?.world) body = P(f.pose.world);
      if (!body || !f.hands?.[side]) continue;
      const r = roll(body, P(f.hands[side].world), side);
      if (!r || r.bend < 35) continue;
      hist[Math.floor(((r.phi + 180) % 360) / 30)]++;
    }
    const tot = hist.reduce((a, b) => a + b, 0) || 1;
    console.log(`  ${side.padEnd(5)} roll -180..180 by 30°: ` + hist.map((h) => String(Math.round(100 * h / tot)).padStart(3)).join(' ') + `  (n=${tot}, elbow bent > 35°)`);
  }
}
