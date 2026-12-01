// Walking in place = knees moving in opposite directions; squats / hops = together; standing = neither.
// Over a sliding window: anti = std of the knee height difference, sync = std of the knees' mean
// height (both in torso lengths, raw landmarks). Per phase p50 / p90.
//   node research/tools/kneephase.mjs research/recordings/<movement test>.json   WIN=1.0
import fs from 'fs';
const P = (a) => a.map(([x, y, z, v]) => ({ x, y, z: z ?? 0, visibility: v ?? 1 }));
const WIN = parseFloat(process.env.WIN || '1') * 1000;
for (const file of process.argv.slice(2)) {
  const j = JSON.parse(fs.readFileSync(file)); const buf = [], by = {};
  for (const f of j.frames) {
    if (!f.pose) continue; const t = f.pose.t ?? f.t, im = P(f.pose.image);
    const tl = Math.hypot((im[11].x + im[12].x) / 2 - (im[23].x + im[24].x) / 2, (im[11].y + im[12].y) / 2 - (im[23].y + im[24].y) / 2) || 0.1;
    // Knees relative to their own hip (whole-body jitter cancels); thigh length normalises.
    const l = (im[25].y - im[23].y) / tl, r = (im[26].y - im[24].y) / tl;
    buf.push({ t, d: (im[25].y - im[26].y) / tl, s: (im[25].y + im[26].y) / 2 / tl, l, r });
    while (buf[0].t < t - WIN) buf.shift();
    if (buf.length < 8) continue;
    const sd = (k) => { const m = buf.reduce((a, x) => a + x[k], 0) / buf.length; return Math.sqrt(buf.reduce((a, x) => a + (x[k] - m) ** 2, 0) / buf.length); };
    const ml = buf.reduce((a, x) => a + x.l, 0) / buf.length, mr = buf.reduce((a, x) => a + x.r, 0) / buf.length;
    let cov = 0, vl = 0, vr = 0; for (const x of buf) { cov += (x.l - ml) * (x.r - mr); vl += (x.l - ml) ** 2; vr += (x.r - mr) ** 2; }
    const corr = cov / Math.sqrt(vl * vr + 1e-12), amp = Math.sqrt((vl + vr) / 2 / buf.length);
    (by[f.phase] ??= []).push([sd('d'), sd('s'), corr, amp]);
  }
  console.log(file.split(/[\/]/).pop(), `window ${WIN} ms`);
  console.log('phase          anti p50  p90   sync p50  p90   anti/sync p50   corr(knee-hip L,R) p10 p50   rel amp p50 p90   %(corr<-0.3 & amp>A)');
  for (const [ph, a] of Object.entries(by)) {
    const q = (i, p) => { const s = a.map((x) => x[i]).sort((x, y) => x - y); return s[Math.floor(p * (s.length - 1))]; };
    const r = a.map((x) => x[0] / (x[1] + 1e-3)).sort((x, y) => x - y);
    const A = parseFloat(process.env.AMP || '0.012');
    const hit = a.filter((x) => x[2] < -0.3 && x[3] > A).length / a.length;
    console.log(ph.padEnd(14), q(0, .5).toFixed(3).padStart(8), q(0, .9).toFixed(3).padStart(6), q(1, .5).toFixed(3).padStart(8), q(1, .9).toFixed(3).padStart(6), r[Math.floor(r.length / 2)].toFixed(2).padStart(10), q(2, .1).toFixed(2).padStart(14), q(2, .5).toFixed(2).padStart(6), q(3, .5).toFixed(3).padStart(14), q(3, .9).toFixed(3).padStart(6), (100 * hit).toFixed(0).padStart(10));
  }
}
