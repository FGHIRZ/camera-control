import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// Night forest: dark blue starry sky, near-black conifers with a cold blue hue, and a campfire in a
// clearing at the world origin (warm flickering light, flames, embers, smoke) with logs to sit on and
// a few adventurers' backpacks. Everything is procedural (no textures to download).
// API used by main.js: collide(pos, r), clipCamera(target, cam), update(t, playerPos), fire (position).

const FOG = new THREE.Color(0x0a1228);
const CLEARING = 9;   // m: radius around the fire with no trees
const FOREST_R = 420; // m: trees out to here

// ---------- sky: gradient, twinkling stars, faint milky way ----------
const skyVert = /* glsl */`
  varying vec3 vDir;
  void main() { vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const skyFrag = /* glsl */`
  varying vec3 vDir;
  uniform vec3 uTop, uHorizon; uniform float uTime;
  float h13(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
  vec3 h33(vec3 p) { p = fract(p * vec3(0.1031, 0.1030, 0.0973)); p += dot(p, p.yxz + 33.33); return fract((p.xxy + p.yxx) * p.zyx); }
  float vnoise(vec3 p) {
    vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(h13(i), h13(i + vec3(1,0,0)), f.x), mix(h13(i + vec3(0,1,0)), h13(i + vec3(1,1,0)), f.x), f.y),
               mix(mix(h13(i + vec3(0,0,1)), h13(i + vec3(1,0,1)), f.x), mix(h13(i + vec3(0,1,1)), h13(i + vec3(1,1,1)), f.x), f.y), f.z);
  }
  float stars(vec3 d, float scale, float density, float boost) {
    vec3 p = d * scale, id = floor(p);
    float r = h13(id);
    if (r < 1.0 - density) return 0.0;
    vec3 c = h33(id);
    float dist = length(fract(p) - 0.5 - (c - 0.5) * 0.5);
    float fw = length(fwidth(p));
    float size = 0.12 + 0.18 * c.z;
    float s = smoothstep(size + fw, size - fw * 0.5, dist);
    float tw = 0.65 + 0.35 * sin(uTime * (1.5 + 4.0 * c.x) + c.y * 6.283);
    return s * tw * boost * (0.4 + 0.6 * (r - (1.0 - density)) / density);
  }
  void main() {
    vec3 d = normalize(vDir);
    float h = d.y;
    vec3 col = mix(uHorizon, uTop, smoothstep(-0.05, 0.6, h));
    // milky way: a faint noisy band across the sky
    float band = exp(-pow(dot(d, normalize(vec3(0.35, 0.55, 0.76))) * 3.2, 2.0));
    float mw = band * (0.55 * vnoise(d * 6.0) + 0.3 * vnoise(d * 14.0) + 0.15 * vnoise(d * 30.0));
    col += vec3(0.10, 0.12, 0.22) * mw * 0.55;
    float up = smoothstep(0.0, 0.22, h);
    float s = stars(d, 170.0, 0.035, 1.6) + stars(d, 320.0, 0.035 + 0.07 * band, 0.85) + stars(d, 80.0, 0.012, 2.6);
    col += vec3(0.85, 0.9, 1.0) * s * up;
    gl_FragColor = vec4(col, 1.0);
  }`;

// ---------- flame: camera-facing (around Y) quad with scrolling noise ----------
const flameVert = /* glsl */`
  uniform vec2 uSize;
  varying vec2 vUv;
  void main() {
    vUv = uv;
    vec3 c = (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    vec3 toCam = cameraPosition - c; toCam.y = 0.0;
    vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), toCam + vec3(1e-4, 0.0, 0.0)));
    vec3 w = c + right * position.x * uSize.x + vec3(0.0, 1.0, 0.0) * position.y * uSize.y;
    gl_Position = projectionMatrix * viewMatrix * vec4(w, 1.0);
  }`;
const flameFrag = /* glsl */`
  varying vec2 vUv;
  uniform float uTime, uSeed, uGain;
  float h12(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
  float vn(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(h12(i), h12(i + vec2(1, 0)), f.x), mix(h12(i + vec2(0, 1)), h12(i + vec2(1, 1)), f.x), f.y); }
  float fbm(vec2 p) { return 0.55 * vn(p) + 0.3 * vn(p * 2.1 + 3.7) + 0.15 * vn(p * 4.3 + 9.1); }
  void main() {
    vec2 uv = vUv;
    float n = fbm(vec2(uv.x * 3.0 + uSeed, uv.y * 2.4 - uTime * 2.6));
    float n2 = fbm(vec2(uv.x * 6.0 - uSeed, uv.y * 5.0 - uTime * 4.0));
    float x = uv.x - 0.5 + (n - 0.5) * 0.35 * uv.y;
    float w = 0.42 * pow(max(1.0 - uv.y, 0.0), 0.75) * (0.75 + 0.5 * n2);
    float f = smoothstep(w, w * 0.15, abs(x));
    f *= smoothstep(1.0, 0.25 + 0.45 * n, uv.y) * smoothstep(0.0, 0.1, uv.y);
    float core = smoothstep(0.45, 0.95, f * (1.15 - uv.y));
    vec3 col = mix(vec3(0.9, 0.18, 0.02), vec3(1.0, 0.55, 0.12), smoothstep(0.0, 0.6, f));
    col = mix(col, vec3(1.0, 0.78, 0.4), core * 0.8);
    gl_FragColor = vec4(col * uGain * (0.6 + 0.8 * f), f);
  }`;

function canvasTexture(size, draw, repeat = 1) {
  const c = document.createElement('canvas'); c.width = c.height = size;
  draw(c.getContext('2d'), size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(repeat, repeat);
  t.anisotropy = 4;
  return t;
}

export function createWorld(scene) {
  const rng = mulberry32(7);
  scene.background = FOG;
  scene.fog = new THREE.FogExp2(FOG, 0.026);

  // Sky
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false, vertexShader: skyVert, fragmentShader: skyFrag,
    uniforms: { uTop: { value: new THREE.Color(0x030716) }, uHorizon: { value: new THREE.Color(0x0d1a38) }, uTime: { value: 0 } },
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(1500, 48, 24), skyMat);
  sky.renderOrder = -1;
  scene.add(sky);

  // Ambient night light: cold blue from above, moonlight from one side.
  scene.add(new THREE.HemisphereLight(0x4a68b0, 0x0a0806, 0.8));
  const moon = new THREE.DirectionalLight(0x7f9ae0, 0.45);
  moon.position.set(-40, 70, -30);
  scene.add(moon);

  // Forest floor: dark soil, needles and moss, lit by the fire.
  const PERIOD = 6; // m covered by one texture tile
  const floorTex = canvasTexture(512, (g, S) => {
    g.fillStyle = '#16130f'; g.fillRect(0, 0, S, S);
    const r = mulberry32(3);
    for (let i = 0; i < 900; i++) { // soft blotches: soil, moss
      const x = r() * S, y = r() * S, rad = 6 + r() * 40;
      const tone = r();
      g.fillStyle = tone < 0.45 ? `rgba(40,34,26,${0.15 + r() * 0.2})` : tone < 0.75 ? `rgba(22,32,24,${0.15 + r() * 0.25})` : `rgba(8,8,10,${0.2 + r() * 0.3})`;
      for (const dx of [-S, 0, S]) for (const dy of [-S, 0, S]) { g.beginPath(); g.arc(x + dx, y + dy, rad, 0, 7); g.fill(); }
    }
    g.lineWidth = 1.2;
    for (let i = 0; i < 2600; i++) { // pine needles and twigs
      const x = r() * S, y = r() * S, a = r() * 7, l = 3 + r() * 9;
      g.strokeStyle = r() < 0.5 ? `rgba(70,52,34,${0.35 + r() * 0.4})` : `rgba(38,30,22,${0.4 + r() * 0.4})`;
      g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * l, y + Math.sin(a) * l); g.stroke();
    }
  }, 3000 / PERIOD);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(3000, 3000),
    new THREE.MeshStandardMaterial({ map: floorTex, color: 0xb0b4c0, roughness: 1, metalness: 0 }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  // ---------- trees: one instanced conifer, near-black with a blue hue ----------
  const parts = [];
  const part = (geo, y, rgb) => {
    geo.translate(0, y, 0);
    const n = geo.attributes.position.count, c = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) c.set(rgb, i * 3);
    geo.setAttribute('color', new THREE.BufferAttribute(c, 3));
    parts.push(geo.toNonIndexed());
  };
  part(new THREE.CylinderGeometry(0.1, 0.2, 2.2, 7), 1.1, [0.06, 0.05, 0.05]);
  [[1.5, 2.6, 2.4], [1.2, 2.3, 3.6], [0.9, 2.0, 4.7], [0.55, 1.7, 5.7]].forEach(([r, h, y], i) =>
    part(new THREE.ConeGeometry(r, h, 8), y, [0.045 + i * 0.004, 0.07 + i * 0.006, 0.11 + i * 0.008]));
  const treeGeo = mergeGeometries(parts);
  const treeMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, flatShading: true });
  const N = 2600;
  const trees = new THREE.InstancedMesh(treeGeo, treeMat, N);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), col = new THREE.Color();
  const Y = new THREE.Vector3(0, 1, 0);
  for (let i = 0; i < N; i++) {
    const a = rng() * Math.PI * 2;
    const edge = CLEARING + Math.sin(a * 3 + 1) * 1.2 + Math.sin(a * 7) * 0.6; // irregular clearing
    const r = edge + Math.pow(rng(), 1.6) * (FOREST_R - edge);
    const k = 0.75 + rng() * 0.9 + (r > 40 ? rng() * 0.5 : 0);
    p.set(Math.cos(a) * r, 0, Math.sin(a) * r);
    q.setFromAxisAngle(Y, rng() * Math.PI * 2);
    s.set(k * (0.85 + rng() * 0.3), k * (0.9 + rng() * 0.35), k * (0.85 + rng() * 0.3));
    trees.setMatrixAt(i, m.compose(p, q, s));
    const v = 0.8 + rng() * 0.45;
    trees.setColorAt(i, col.setRGB(v * 0.95, v, v * (1 + rng() * 0.15)));
    obstacles.push({ kind: 'cyl', x: p.x, z: p.z, r: 0.18 * s.x + 0.12 });
  }
  trees.computeBoundingSphere();
  scene.add(trees);
  solid.push(trees);

  // ---------- campfire ----------
  const fire = new THREE.Group();
  scene.add(fire);
  const stoneMat = new THREE.MeshStandardMaterial({ color: 0x5b5753, roughness: 0.95, flatShading: true });
  for (let i = 0; i < 11; i++) {
    const a = (i / 11) * Math.PI * 2 + rng() * 0.2, rr = 0.62 + rng() * 0.06;
    const st = new THREE.Mesh(new THREE.DodecahedronGeometry(0.13 + rng() * 0.06, 0), stoneMat);
    st.position.set(Math.cos(a) * rr, 0.06, Math.sin(a) * rr);
    st.scale.set(1.2, 0.7, 1); st.rotation.set(rng() * 3, rng() * 3, rng() * 3);
    st.castShadow = true; st.receiveShadow = true;
    fire.add(st);
  }
  // Burning logs (teepee) with glowing cracks.
  const emberTex = canvasTexture(128, (g, S) => {
    g.fillStyle = '#000'; g.fillRect(0, 0, S, S);
    const r = mulberry32(11);
    for (let i = 0; i < 60; i++) {
      g.strokeStyle = `rgba(255,${120 + r() * 80},40,${0.4 + r() * 0.6})`; g.lineWidth = 1 + r() * 3;
      const x = r() * S, y = r() * S;
      g.beginPath(); g.moveTo(x, y); g.lineTo(x + (r() - 0.5) * 30, y + (r() - 0.5) * 50); g.stroke();
    }
  });
  const burnMat = new THREE.MeshStandardMaterial({ color: 0x1b120c, roughness: 1, emissive: 0xff4a10, emissiveMap: emberTex, emissiveIntensity: 0.6 });
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2 + 0.3;
    const lg = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.07, 0.95, 7), burnMat);
    lg.position.set(Math.cos(a) * 0.2, 0.3, Math.sin(a) * 0.2);
    lg.lookAt(0, 0.95, 0); lg.rotateX(Math.PI / 2); // lean toward the centre
    lg.castShadow = true;
    fire.add(lg);
  }
  // Bed of coals.
  const coals = new THREE.Mesh(new THREE.CircleGeometry(0.48, 24),
    new THREE.MeshStandardMaterial({ color: 0x120c08, roughness: 1, emissive: 0xff4a10, emissiveMap: emberTex, emissiveIntensity: 1.2 }));
  coals.rotation.x = -Math.PI / 2; coals.position.y = 0.02;
  fire.add(coals);
  // Warm glow on the ground around the fire (soft additive disc).
  const glowTex = canvasTexture(128, (g, S) => {
    const gr = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    gr.addColorStop(0, 'rgba(255,140,60,1)'); gr.addColorStop(0.35, 'rgba(255,90,30,0.35)'); gr.addColorStop(1, 'rgba(255,60,20,0)');
    g.fillStyle = gr; g.fillRect(0, 0, S, S);
  });
  glowTex.wrapS = glowTex.wrapT = THREE.ClampToEdgeWrapping;
  const glowMat = new THREE.MeshBasicMaterial({ map: glowTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0.5 });
  const glow = new THREE.Mesh(new THREE.PlaneGeometry(6, 6), glowMat);
  glow.rotation.x = -Math.PI / 2; glow.position.y = 0.025;
  fire.add(glow);
  // Flames: a few crossed noise billboards.
  const flames = [];
  [[0, 0, 0.75, 1.35, 1.0], [0.1, 0.06, 0.6, 1.05, 0.8], [-0.1, -0.05, 0.55, 0.95, 0.8], [0.02, -0.1, 0.38, 0.7, 1.1]].forEach(([x, z, w, h, gain], i) => {
    const mat = new THREE.ShaderMaterial({
      vertexShader: flameVert, fragmentShader: flameFrag, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0 }, uSeed: { value: i * 7.3 }, uGain: { value: 1.05 * gain }, uSize: { value: new THREE.Vector2(w, h) } },
    });
    const g = new THREE.PlaneGeometry(1, 1); g.translate(0, 0.5, 0);
    const f = new THREE.Mesh(g, mat);
    f.position.set(x, 0.08, z); f.frustumCulled = false;
    fire.add(f); flames.push(f);
  });
  // The light: warm, flickering, casting soft shadows.
  // Decay below the physical 2 so the light carries across the clearing without burning out up close.
  const light = new THREE.PointLight(0xff8a3c, 12, 70, 1.25);
  light.position.set(0, 0.9, 0);
  light.castShadow = true;
  light.shadow.mapSize.set(512, 512);
  light.shadow.camera.near = 0.3; light.shadow.camera.far = 30;
  light.shadow.bias = -0.004; light.shadow.radius = 4;
  fire.add(light);
  // Soft fill from higher up (no shadows): lights faces and bodies evenly around the fire.
  const fill = new THREE.PointLight(0xffa060, 6, 60, 1);
  fill.position.set(0, 3, 0);
  fire.add(fill);
  // Embers: sparks rising and drifting.
  const NE = 70;
  const eGeo = new THREE.BufferGeometry();
  const ePos = new Float32Array(NE * 3), eCol = new Float32Array(NE * 3);
  eGeo.setAttribute('position', new THREE.BufferAttribute(ePos, 3));
  eGeo.setAttribute('color', new THREE.BufferAttribute(eCol, 3));
  const dotTex = canvasTexture(32, (g, S) => {
    const gr = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.4, 'rgba(255,255,255,0.5)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, S, S);
  });
  dotTex.wrapS = dotTex.wrapT = THREE.ClampToEdgeWrapping;
  const embers = new THREE.Points(eGeo, new THREE.PointsMaterial({
    size: 0.06, map: dotTex, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
  }));
  embers.frustumCulled = false;
  fire.add(embers);
  const ember = Array.from({ length: NE }, () => ({ life: 0, max: 1, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, ph: 0 }));
  // Smoke: soft dark puffs rising and spreading.
  const smokeTex = canvasTexture(64, (g, S) => {
    const gr = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    gr.addColorStop(0, 'rgba(255,255,255,0.55)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, S, S);
  });
  smokeTex.wrapS = smokeTex.wrapT = THREE.ClampToEdgeWrapping;
  const smoke = Array.from({ length: 9 }, (_, i) => {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: smokeTex, color: 0x2c303a, transparent: true, depthWrite: false, opacity: 0 }));
    fire.add(sp);
    return { sp, t: i / 9 };
  });
  obstacles.push({ kind: 'cyl', x: 0, z: 0, r: 0.85 }); // don't walk into the fire

  // ---------- logs to sit on ----------
  const barkTex = canvasTexture(128, (g, S) => {
    g.fillStyle = '#3a2a1e'; g.fillRect(0, 0, S, S);
    const r = mulberry32(5);
    for (let i = 0; i < 70; i++) {
      g.strokeStyle = r() < 0.5 ? 'rgba(20,14,10,0.7)' : 'rgba(90,70,50,0.35)'; g.lineWidth = 1 + r() * 3;
      const x = r() * S; g.beginPath(); g.moveTo(x, 0); g.bezierCurveTo(x + (r() - 0.5) * 20, S / 3, x + (r() - 0.5) * 20, S * 2 / 3, x, S); g.stroke();
    }
  });
  const ringTex = canvasTexture(128, (g, S) => {
    g.fillStyle = '#9a7a52'; g.fillRect(0, 0, S, S);
    for (let rr = 4; rr < S / 2; rr += 5) { g.strokeStyle = `rgba(90,62,36,${0.35 + (rr % 3) * 0.1})`; g.lineWidth = 1.5; g.beginPath(); g.arc(S / 2, S / 2, rr, 0, 7); g.stroke(); }
    g.strokeStyle = '#3a2a1e'; g.lineWidth = 8; g.beginPath(); g.arc(S / 2, S / 2, S / 2 - 4, 0, 7); g.stroke();
  });
  ringTex.wrapS = ringTex.wrapT = THREE.ClampToEdgeWrapping;
  const barkMat = new THREE.MeshStandardMaterial({ map: barkTex, roughness: 1 });
  const endMat = new THREE.MeshStandardMaterial({ map: ringTex, roughness: 0.9 });
  const logs = [];
  [[Math.PI * 0.25, 2.5, 2.1, 0.23], [Math.PI * 0.75, 2.6, 1.8, 0.21], [Math.PI * 1.25, 2.5, 2.2, 0.24], [Math.PI * 1.72, 2.7, 1.6, 0.2]].forEach(([a, rr, L, R]) => {
    const lg = new THREE.Mesh(new THREE.CylinderGeometry(R, R * 1.05, L, 14), [barkMat, endMat, endMat]);
    const x = Math.cos(a) * rr, z = Math.sin(a) * rr;
    lg.position.set(x, R * 0.92, z);
    lg.rotation.set(0, -a + Math.PI / 2, Math.PI / 2); // lying down, tangent to the circle around the fire
    lg.castShadow = lg.receiveShadow = true;
    scene.add(lg); solid.push(lg); logs.push({ a, rr, L, R });
    // collision: box along the tangent
    const ang = -a + Math.PI / 2;
    obstacles.push({ kind: 'box', x, z, c: Math.cos(ang), s: Math.sin(ang), hx: L / 2, hz: R });
  });

  // ---------- adventurers' backpacks ----------
  const packs = [
    { main: 0x4f5534, flap: 0x3b2a1c, roll: 0x8a2a22, at: [Math.PI * 0.25, 2.9], yaw: 0.25, lean: -0.32 },
    { main: 0x6b4a2e, flap: 0x2c1f15, roll: 0x3e5470, at: [Math.PI * 1.25, 2.92], yaw: -0.3, lean: -0.3 },
    { main: 0x8a7a58, flap: 0x4a3420, roll: 0x355a34, at: [Math.PI * 0.95, 2.05], yaw: 1.1, lean: 0, lying: true },
  ];
  for (const pk of packs) {
    const g = makeBackpack(pk);
    const [a, rr] = pk.at;
    g.position.set(Math.cos(a) * rr, 0, Math.sin(a) * rr);
    if (pk.lying) { // dropped on its side near the fire
      g.rotation.set(0, Math.atan2(-g.position.x, -g.position.z) + pk.yaw, Math.PI / 2); g.position.y = 0.21;
    } else { // on the outer side of a log, its back leaning against it
      g.rotation.y = Math.atan2(g.position.x, g.position.z) + pk.yaw; g.rotateX(pk.lean);
    }
    scene.add(g);
  }

  const ray = new THREE.Raycaster();
  let flick = 1;
  return {
    fire: new THREE.Vector3(0, 0, 0),
    // Push a circle (player) out of every obstacle it overlaps (XZ plane).
    collide(pos, radius = 0.45) {
      for (const o of obstacles) {
        const dx = pos.x - o.x, dz = pos.z - o.z;
        if (dx * dx + dz * dz > 100) continue; // far away
        if (o.kind === 'cyl') {
          const d = Math.hypot(dx, dz), min = o.r + radius;
          if (d < min && d > 1e-6) { pos.x = o.x + (dx / d) * min; pos.z = o.z + (dz / d) * min; }
          continue;
        }
        // Box: go to its local frame, find the closest point, push out along it.
        const lx = dx * o.c - dz * o.s, lz = dx * o.s + dz * o.c;
        const cx = Math.max(-o.hx, Math.min(o.hx, lx)), cz = Math.max(-o.hz, Math.min(o.hz, lz));
        let nx = lx - cx, nz = lz - cz, d = Math.hypot(nx, nz);
        if (d >= radius) continue;
        if (d < 1e-6) { // centre inside the box: leave through the nearest face
          const px = o.hx - Math.abs(lx), pz = o.hz - Math.abs(lz);
          if (px < pz) { nx = Math.sign(lx) || 1; nz = 0; d = -px; } else { nx = 0; nz = Math.sign(lz) || 1; d = -pz; }
        } else { nx /= d; nz /= d; }
        const push = radius - d;
        const wx = nx * o.c + nz * o.s, wz = -nx * o.s + nz * o.c; // back to world axes
        pos.x += wx * push; pos.z += wz * push;
      }
    },
    // Third-person camera: if something stands between the target and the camera, move the camera in front of it.
    clipCamera(target, cam) {
      const dir = cam.clone().sub(target);
      const len = dir.length();
      ray.set(target, dir.normalize());
      ray.far = len;
      const hit = ray.intersectObjects(solid, false)[0];
      if (hit) cam.copy(target).addScaledVector(dir, Math.max(hit.distance - 0.3, 0.8));
    },
    // t: world clock (stands still while time is stopped)
    update(t, playerPos) {
      skyMat.uniforms.uTime.value = t;
      ground.position.set(Math.round(playerPos.x / PERIOD) * PERIOD, 0, Math.round(playerPos.z / PERIOD) * PERIOD);
      const dt = Math.min(Math.max(t - (this._t ?? t), 0), 0.1); this._t = t;
      if (dt === 0 && t > 0.5) return; // frozen in time
      // Fire flicker: a few sines plus a little noise, smoothed.
      const target = 0.82 + 0.1 * Math.sin(t * 7.3) + 0.07 * Math.sin(t * 13.1 + 1.3) + 0.06 * Math.sin(t * 23.7 + 0.4) + (Math.random() - 0.5) * 0.12;
      flick += (target - flick) * Math.min(dt * 14, 1);
      light.intensity = 12 * flick; fill.intensity = 6 * (0.85 + 0.15 * flick);
      light.position.set(Math.sin(t * 5.1) * 0.05, 0.9 + Math.sin(t * 8.7) * 0.04, Math.cos(t * 6.3) * 0.05);
      glowMat.opacity = 0.42 * flick;
      burnMat.emissiveIntensity = 0.35 + 0.3 * flick; coals.material.emissiveIntensity = 0.6 + 0.4 * flick;
      for (const f of flames) f.material.uniforms.uTime.value = t;
      // embers
      for (let i = 0; i < NE; i++) {
        const e = ember[i];
        e.life -= dt;
        if (e.life <= 0) {
          e.max = e.life = 1.2 + Math.random() * 2.2;
          e.x = (Math.random() - 0.5) * 0.4; e.y = 0.2 + Math.random() * 0.4; e.z = (Math.random() - 0.5) * 0.4;
          e.vx = (Math.random() - 0.5) * 0.4; e.vy = 0.7 + Math.random() * 1.1; e.vz = (Math.random() - 0.5) * 0.4; e.ph = Math.random() * 6;
        }
        e.vy *= 1 - dt * 0.25;
        e.x += (e.vx + Math.sin(t * 2.3 + e.ph) * 0.35) * dt; e.y += e.vy * dt; e.z += (e.vz + Math.cos(t * 1.9 + e.ph) * 0.35) * dt;
        ePos[i * 3] = e.x; ePos[i * 3 + 1] = e.y; ePos[i * 3 + 2] = e.z;
        const k = Math.min(e.life / e.max * 1.5, 1) * (0.6 + 0.4 * Math.sin(t * 20 + e.ph));
        eCol[i * 3] = 1.6 * k; eCol[i * 3 + 1] = (0.45 + 0.4 * (e.life / e.max)) * k; eCol[i * 3 + 2] = 0.12 * k;
      }
      eGeo.attributes.position.needsUpdate = true; eGeo.attributes.color.needsUpdate = true;
      // smoke
      for (const sm of smoke) {
        sm.t = (sm.t + dt / 6) % 1;
        const u = sm.t;
        sm.sp.position.set(Math.sin(u * 5 + sm.sp.id) * 0.25 * u, 1.1 + u * 4.5, Math.cos(u * 4 + sm.sp.id) * 0.25 * u);
        sm.sp.scale.setScalar(0.6 + u * 2.4);
        sm.sp.material.opacity = 0.1 * Math.sin(Math.PI * u) * (u < 0.1 ? u / 0.1 : 1);
        sm.sp.material.rotation = u * 1.5 + sm.sp.id;
      }
    },
  };
}

// A canvas rucksack: main bag, leather lid and front pocket, a rolled blanket strapped on top, a
// metal cup hanging on the side.
function makeBackpack({ main, flap, roll }) {
  const g = new THREE.Group();
  const M = (c, r = 0.95, mt = 0) => new THREE.MeshStandardMaterial({ color: c, roughness: r, metalness: mt });
  const canvas = M(main), leather = M(flap, 0.75), wool = M(roll), metal = M(0x8a8f96, 0.45, 0.7), strap = M(0x2a1d14, 0.8);
  const add = (geo, mat, x, y, z, rx = 0, ry = 0, rz = 0) => {
    const o = new THREE.Mesh(geo, mat); o.position.set(x, y, z); o.rotation.set(rx, ry, rz);
    o.castShadow = o.receiveShadow = true; g.add(o); return o;
  };
  add(new THREE.BoxGeometry(0.42, 0.52, 0.26), canvas, 0, 0.27, 0);                 // main bag
  add(new THREE.CylinderGeometry(0.13, 0.13, 0.42, 12), canvas, 0, 0.5, 0, 0, 0, Math.PI / 2); // rounded top
  add(new THREE.BoxGeometry(0.44, 0.04, 0.3), leather, 0, 0.6, 0.0);                // lid
  add(new THREE.BoxGeometry(0.4, 0.2, 0.03), leather, 0, 0.5, 0.15, -0.1);          // lid front flap
  add(new THREE.BoxGeometry(0.3, 0.2, 0.09), canvas, 0, 0.17, 0.16);                // front pocket
  add(new THREE.BoxGeometry(0.06, 0.06, 0.02), metal, 0, 0.41, 0.168);              // buckle
  add(new THREE.CylinderGeometry(0.095, 0.095, 0.56, 14), wool, 0, 0.72, -0.01, 0, 0, Math.PI / 2); // bedroll
  for (const x of [-0.16, 0.16]) {
    add(new THREE.TorusGeometry(0.1, 0.012, 6, 16), strap, x, 0.72, -0.01, 0, Math.PI / 2, 0); // bedroll straps
    add(new THREE.BoxGeometry(0.045, 0.5, 0.02), strap, x * 0.8, 0.3, -0.14);       // shoulder straps
  }
  add(new THREE.CylinderGeometry(0.045, 0.04, 0.08, 12, 1, true), metal, 0.24, 0.3, 0.02); // tin cup
  return g;
}

const obstacles = []; // collision shapes (XZ): circles for trunks and the fire, oriented boxes for logs
const solid = [];     // meshes the camera must not go through

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
