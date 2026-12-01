// "ZA WARUDO" time stop (pose book: the-warudo). A full-screen pass after bloom:
//   1. a colour-inverting sphere bursts out of the player (bright rim) and fills the screen,
//   2. it collapses back into the player, leaving the world grey with a cold violet tint,
//   3. while time is stopped: grey + vignette + a slow "tick" pulse; effects and the world freeze,
//   4. resume: colour floods back out from the player.
// begin() starts it, release() asks to resume (honoured once minStop has passed), update(dt) runs it.
// `frozen` is true while time should be stopped (main.js freezes effects and world animation).
// owner: 'me', or the multiplayer peer id of whoever stopped time (then only they can move).
import * as THREE from 'three';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';

const Shader = {
  uniforms: {
    tDiffuse: { value: null },
    uCenter: { value: new THREE.Vector2(0.5, 0.5) },
    uAspect: { value: 1 },
    uRadius: { value: 0 },   // inverting sphere radius (screen heights)
    uGrey: { value: 0 },     // 0 colour .. 1 time-stopped grey
    uColorBack: { value: 0 },// resume wave radius (colour inside, grey outside)
    uTick: { value: 0 },
  },
  vertexShader: /* glsl */`varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */`
    uniform sampler2D tDiffuse; uniform vec2 uCenter; uniform float uAspect, uRadius, uGrey, uColorBack, uTick;
    varying vec2 vUv;
    void main() {
      vec3 c = texture2D(tDiffuse, vUv).rgb;
      vec2 d = vUv - uCenter; d.x *= uAspect;
      float r = length(d);
      // time-stopped look: luminance with a cold violet tint, darker edges
      float l = dot(min(c, vec3(1.5)), vec3(0.299, 0.587, 0.114));
      vec3 stopped = l * vec3(0.78, 0.74, 1.0) * (1.0 - 0.45 * smoothstep(0.35, 1.1, length(vUv - 0.5) * 1.6));
      stopped *= 1.0 + 0.05 * uTick;
      float grey = uGrey;
      if (uColorBack > 0.0) grey *= smoothstep(uColorBack - 0.08, uColorBack, r); // colour returns from the centre
      vec3 o = mix(c, stopped, grey);
      // the sphere: inverted colours inside, bright rim at its edge
      if (uRadius > 0.0) {
        float inside = 1.0 - smoothstep(uRadius - 0.01, uRadius + 0.01, r);
        o = mix(o, vec3(1.0) - clamp(o, 0.0, 1.0), inside);
        o += vec3(1.0, 0.9, 0.6) * exp(-pow((r - uRadius) * 40.0, 2.0)) * 1.2;
      }
      if (uColorBack > 0.0) o += vec3(0.9, 0.95, 1.0) * exp(-pow((r - uColorBack) * 30.0, 2.0)) * 0.8;
      gl_FragColor = vec4(o, 1.0);
    }`,
};

export class TimeStop {
  constructor() {
    this.pass = new ShaderPass(Shader);
    this.pass.enabled = false;
    this.phase = 'off'; this.t = 0; this.minStop = 3; this.wantResume = false; this.owner = null; this.stopFor = 3;
  }
  get frozen() { return this.phase === 'stopped' || (this.phase === 'burst' && this.t > 0.9); }
  get active() { return this.phase !== 'off'; }
  begin(owner = 'me') {
    if (this.phase === 'off' || this.phase === 'resume') { this.phase = 'burst'; this.t = 0; this.wantResume = false; this.pass.enabled = true; this.owner = owner; }
  }
  // now: resume without waiting for minStop (the remote owner already waited, or left the room)
  release(now = false) { this.wantResume = true; this.stopFor = now ? 0 : this.minStop; }

  // center: player position on screen (uv 0..1); aspect: width / height
  update(dt, center, aspect) {
    const u = this.pass.uniforms;
    if (this.phase === 'off') { this.pass.enabled = false; return; }
    this.t += dt;
    u.uCenter.value.copy(center); u.uAspect.value = aspect;
    const ease = (x) => 1 - Math.pow(1 - Math.min(Math.max(x, 0), 1), 3);
    const maxR = 0.5 * Math.hypot(aspect, 1) + 0.6; // reaches every corner from anywhere
    if (this.phase === 'burst') {
      // 0.25 s wind-up (text appears), 0.55 s expand, 0.35 s collapse while the world turns grey
      const t = this.t - 0.25;
      u.uColorBack.value = 0;
      if (t < 0) u.uRadius.value = 0;
      else if (t < 0.55) u.uRadius.value = ease(t / 0.55) * maxR;
      else { const k = (t - 0.55) / 0.35; u.uRadius.value = (1 - ease(k)) * maxR; u.uGrey.value = Math.min(k, 1); }
      if (t >= 0.9) { this.phase = 'stopped'; this.t = 0; u.uRadius.value = 0; u.uGrey.value = 1; }
    } else if (this.phase === 'stopped') {
      u.uTick.value = Math.exp(-((this.t % 1) * 8)); // a pulse every second: the stopped clock ticking
      if (this.wantResume && this.t >= this.stopFor) { this.phase = 'resume'; this.t = 0; }
    } else if (this.phase === 'resume') {
      u.uTick.value = 0;
      u.uColorBack.value = ease(this.t / 0.7) * maxR;
      if (this.t >= 0.7) { this.phase = 'off'; this.owner = null; u.uGrey.value = 0; u.uColorBack.value = 0; this.pass.enabled = false; }
    }
  }
}
