// Powers replay (src/powers.js): % of each phase with the laser on, plus how often each part of the
// pose held (both arms forward / both hands open). Runs the live hand pipeline (HandState).
//   node research/tools/powerbench.mjs research/recordings/<file>.json [...]   POWER='{"reachMin":0.18}'
import fs from 'fs';
import { HandState } from '../../src/handstate.js';
import { Powers } from '../../src/powers.js';
const P = (a) => a.map(([x, y, z, v]) => ({ x, y, z: z ?? 0, visibility: v ?? 1 }));
for (const file of process.argv.slice(2)) {
  const j = JSON.parse(fs.readFileSync(file));
  const hs = new HandState(), pw = new Powers(); Object.assign(pw.T, JSON.parse(process.env.POWER || '{}'));
  let body = null, raw = null, k = 0; const ev = j.frames, by = {};
  for (let t = ev[0].t; t <= ev.at(-1).t; t += 1000 / 60) {
    let phase = ev[Math.max(0, k - 1)].phase;
    while (k < ev.length && ev[k].t <= t) {
      const e = ev[k++]; phase = e.phase;
      if (e.pose) body = { world: P(e.pose.world), image: P(e.pose.image), raw: { world: P(e.pose.world), image: P(e.pose.image) } };
      if (e.hands) raw = Object.fromEntries(Object.entries(e.hands).map(([s, h]) => [s, h && { world: P(h.world), image: P(h.image), label: h.label }]));
    }
    const hands = hs.update(raw, 1 / 60, body, t);
    const r = pw.update(body, hands, 1 / 60);
    const d = by[phase] ??= { n: 0, laser: 0, arms: 0, open: 0 };
    d.n++; d.laser += r.laser;
    const w = body?.world;
    d.arms += !!w && pw.armForward(w, 'left') && pw.armForward(w, 'right');
    d.open += pw.handOpen(hands?.left) && pw.handOpen(hands?.right);
  }
  console.log(file.split(/[\/]/).pop());
  console.log('  phase         laser%  arms-fwd%  hands-open%');
  for (const [ph, d] of Object.entries(by)) console.log('  ' + ph.padEnd(13) + [d.laser, d.arms, d.open].map((x) => String(Math.round(100 * x / d.n)).padStart(9)).join(''));
}
