// One-Euro filter: low jitter when still, low lag when moving fast.
// https://gery.casiez.net/1euro/
class LowPass {
  constructor() { this.y = null; }
  filter(x, a) {
    this.y = this.y === null ? x : a * x + (1 - a) * this.y;
    return this.y;
  }
}

const alpha = (cutoff, dt) => {
  const tau = 1 / (2 * Math.PI * cutoff);
  return 1 / (1 + tau / dt);
};

export class OneEuro {
  constructor(minCutoff = 1.2, beta = 0.02, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.x = new LowPass();
    this.dx = new LowPass();
    this.prev = null;
  }
  filter(value, dt) {
    if (dt <= 0) dt = 1 / 60;
    const d = this.prev === null ? 0 : (value - this.prev) / dt;
    const ed = this.dx.filter(d, alpha(this.dCutoff, dt));
    const cutoff = this.minCutoff + this.beta * Math.abs(ed);
    this.prev = this.x.filter(value, alpha(cutoff, dt));
    return this.prev;
  }
}

// Filters an array of {x,y,z,visibility} landmarks, one filter triple per joint.
export class LandmarkFilter {
  constructor(count, minCutoff, beta) {
    this.f = Array.from({ length: count }, () => [
      new OneEuro(minCutoff, beta),
      new OneEuro(minCutoff, beta),
      new OneEuro(minCutoff, beta),
    ]);
  }
  setParams(minCutoff, beta) {
    for (const j of this.f) for (const f of j) { f.minCutoff = minCutoff; f.beta = beta; }
  }
  apply(landmarks, dt) {
    return landmarks.map((p, i) => ({
      x: this.f[i][0].filter(p.x, dt),
      y: this.f[i][1].filter(p.y, dt),
      z: this.f[i][2].filter(p.z, dt),
      visibility: p.visibility ?? 1,
    }));
  }
}
