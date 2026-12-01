// Palm orientation per source during a phase: is the palm facing the camera, and are the fingers up?
//   node research/tools/palmcheck.mjs research/recordings/<session>.json [phase]
// Camera axes: x right(image), y down, z away. Palm normal = across x fingers (sign depends on side).
import fs from 'fs';
import { loadSession } from './gt.mjs';
const file = process.argv[2], phase = process.argv[3] ?? 'hands', stem = file.replace(/\.json$/, '');
const S = loadSession(file), J = JSON.parse(fs.readFileSync(file)), vt0 = J.vt0 ?? 0;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], norm = (v) => { const n = Math.hypot(...v) || 1; return v.map((x) => x / n); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const deg = (x) => (Math.asin(Math.max(-1, Math.min(1, x))) * 180 / Math.PI).toFixed(0).padStart(4);
// fingers: wrist -> middle MCP; up = -y. facing camera = palm normal . (-z).
function stats(h, side) {
  const P = h.map((p) => Array.isArray(p) ? p : [p.x, p.y, p.z]);
  const fing = norm(sub(P[9], P[0])), across = norm(sub(P[5], P[17]));
  let n = norm(cross(across, fing)); if (side === 'left') n = n.map((x) => -x);
  return `fingersUp${deg(-fing[1])}° fingersToCam${deg(-fing[2])}° palmToCam${deg(-n[2])}°`;
}
const T = {};
for (const k of ['gvhmr', 'exmr', 'consensus']) { const f = `${stem}.teacher-${k}.json`; if (fs.existsSync(f)) T[k] = JSON.parse(fs.readFileSync(f)); }
const fr = S.frames.filter((f) => f.phase === phase && f.vt != null);
const pick = (F, vt) => F.reduce((b, f) => Math.abs(f.vt - vt) < Math.abs(b.vt - vt) ? f : b);
const raw = J.frames.filter((f) => f.phase === phase);
for (let k = 0; k < fr.length; k += Math.floor(fr.length / 8)) {
  const vt = fr[k].vt - vt0; console.log(`--- vt ${vt.toFixed(1)}s`);
  const mp = raw.reduce((b, f) => Math.abs(f.t - fr[k].t) < Math.abs(b.t - fr[k].t) ? f : b).hands ?? {};
  for (const side of ['left', 'right']) {
    if (mp[side]?.world) console.log(`  mp   ${side.padEnd(5)} ${stats(mp[side].world, side)}`);
    for (const [n, t] of Object.entries(T)) { const h = pick(t.frames, vt).hands?.[side]; if (h) console.log(`  ${n.slice(0, 4)} ${side.padEnd(5)} ${stats(h, side)}`); }
  }
}
