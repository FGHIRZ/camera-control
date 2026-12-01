import * as THREE from 'three';

// Infinite-feeling editor-style ground: procedural grid in a shader, fog, scattered props.

const groundVert = /* glsl */`
  varying vec3 vW;
  void main() {
    vec4 w = modelMatrix * vec4(position, 1.0);
    vW = w.xyz;
    gl_Position = projectionMatrix * viewMatrix * w;
  }`;

const groundFrag = /* glsl */`
  varying vec3 vW;
  uniform vec3 uBase, uMinor, uMajor, uFog, uPlayer;
  uniform float uFogFar, uTime;
  float line(vec2 p, float s, float w) {
    vec2 q = p / s;
    vec2 g = abs(fract(q - 0.5) - 0.5) / (fwidth(q) * w);
    return 1.0 - min(min(g.x, g.y), 1.0);
  }
  void main() {
    vec2 p = vW.xz;
    float d = distance(cameraPosition.xz, p);
    vec3 col = uBase;
    // subtle checker tint on 10 m tiles
    vec2 t = floor(p / 10.0);
    col *= 0.94 + 0.06 * mod(t.x + t.y, 2.0);
    col = mix(col, uMinor, line(p, 1.0, 1.0) * 0.35 * (1.0 - smoothstep(20.0, 60.0, d)));
    col = mix(col, uMinor, line(p, 10.0, 1.4) * 0.7);
    col = mix(col, uMajor, line(p, 100.0, 2.2) * 0.9);
    // world axes like an editor: X red, Z blue
    float ax = 1.0 - min(abs(p.y) / (fwidth(p.y) * 2.5), 1.0);
    float az = 1.0 - min(abs(p.x) / (fwidth(p.x) * 2.5), 1.0);
    col = mix(col, vec3(0.95, 0.3, 0.3), ax);
    col = mix(col, vec3(0.3, 0.55, 1.0), az);
    // pulse ring around the player
    float r = distance(p, uPlayer.xz);
    float ring = smoothstep(0.06, 0.0, abs(r - 1.2)) * 0.6;
    col += vec3(1.0, 0.55, 0.2) * ring;
    float fog = smoothstep(uFogFar * 0.15, uFogFar, d);
    gl_FragColor = vec4(mix(col, uFog, fog), 1.0);
  }`;

export function createWorld(scene) {
  const fogColor = new THREE.Color(0x1a2130);
  scene.background = fogColor;
  scene.fog = new THREE.Fog(fogColor, 40, 420);

  // Sky dome with a gradient
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(1500, 32, 16),
    new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: { top: { value: new THREE.Color(0x0b0f18) }, bottom: { value: fogColor } },
      vertexShader: `varying float h; void main(){ h = normalize(position).y; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0);}`,
      fragmentShader: `uniform vec3 top, bottom; varying float h; void main(){ gl_FragColor = vec4(mix(bottom, top, smoothstep(0.0, 0.5, h)), 1.0);}`,
    }),
  );
  scene.add(sky);

  const groundMat = new THREE.ShaderMaterial({
    vertexShader: groundVert,
    fragmentShader: groundFrag,
    uniforms: {
      uBase: { value: new THREE.Color(0x222a37) },
      uMinor: { value: new THREE.Color(0x3b4a60) },
      uMajor: { value: new THREE.Color(0x6aa8c8) },
      uFog: { value: fogColor },
      uPlayer: { value: new THREE.Vector3() },
      uFogFar: { value: 420 },
      uTime: { value: 0 },
    },
  });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(4000, 4000), groundMat);
  ground.rotation.x = -Math.PI / 2;
  scene.add(ground);

  scene.add(new THREE.HemisphereLight(0xbfd4ff, 0x2a2018, 1.1));
  const sun = new THREE.DirectionalLight(0xffe2c0, 2.2);
  sun.position.set(30, 60, 20);
  scene.add(sun);

  // Scattered reference props so motion reads clearly.
  const rng = mulberry32(7);
  const pillarGeo = new THREE.BoxGeometry(1, 1, 1);
  const pillarMat = new THREE.MeshStandardMaterial({ color: 0x5a6578, roughness: 0.85 });
  const N = 900;
  const pillars = new THREE.InstancedMesh(pillarGeo, pillarMat, N);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
  for (let i = 0; i < N; i++) {
    const r = 12 + Math.pow(rng(), 0.7) * 900, a = rng() * Math.PI * 2;
    const h = 0.4 + Math.pow(rng(), 3) * 9;
    const w = 0.4 + rng() * 2.2;
    p.set(Math.cos(a) * r, h / 2, Math.sin(a) * r);
    q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), rng() * Math.PI);
    s.set(w, h, w * (0.5 + rng()));
    pillars.setMatrixAt(i, m.compose(p, q, s));
    const ang = 2 * Math.atan2(q.y, q.w); // yaw of this box
    obstacles.push({ kind: 'box', x: p.x, z: p.z, c: Math.cos(ang), s: Math.sin(ang), hx: s.x / 2, hz: s.z / 2 });
  }
  scene.add(pillars);

  // A few tall landmarks with glowing beacons, for orientation.
  const beaconColors = [0xff6b3d, 0x4dd6ff, 0xa2ff5c, 0xff4fd8];
  [[0, -120], [140, 40], [-90, 160], [-200, -60]].forEach(([x, z], i) => {
    const g = new THREE.Group();
    const tower = new THREE.Mesh(new THREE.CylinderGeometry(1.2, 2.4, 28, 6), pillarMat);
    tower.position.y = 14;
    const glow = new THREE.Mesh(
      new THREE.OctahedronGeometry(1.6),
      new THREE.MeshBasicMaterial({ color: beaconColors[i] }),
    );
    glow.position.y = 31;
    glow.userData.spin = true;
    g.add(tower, glow);
    g.position.set(x, 0, z);
    scene.add(g);
    obstacles.push({ kind: 'cyl', x, z, r: 2.4 });
    solid.push(tower);
    beaconsList.push(glow);
  });

  // Start pad
  const pad = new THREE.Mesh(
    new THREE.RingGeometry(3.6, 4, 64),
    new THREE.MeshBasicMaterial({ color: 0xff8a3d, transparent: true, opacity: 0.5, side: THREE.DoubleSide }),
  );
  pad.rotation.x = -Math.PI / 2;
  pad.position.y = 0.02;
  scene.add(pad);

  solid.push(pillars);
  const ray = new THREE.Raycaster();
  return {
    groundMat,
    // Push a circle (player) out of every obstacle it overlaps (XZ plane).
    collide(pos, radius = 0.45) {
      for (const o of obstacles) {
        const dx = pos.x - o.x, dz = pos.z - o.z;
        if (dx * dx + dz * dz > 400) continue; // far away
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
    update(t, playerPos) {
      groundMat.uniforms.uPlayer.value.copy(playerPos);
      ground.position.set(Math.round(playerPos.x / 100) * 100, 0, Math.round(playerPos.z / 100) * 100);
      groundMat.uniforms.uTime.value = t;
      for (const b of beaconsList) { b.rotation.y = t; b.position.y = 31 + Math.sin(t * 1.5) * 0.6; }
    },
  };
}

const beaconsList = [];
const obstacles = []; // collision shapes (XZ): oriented boxes for pillars, circles for towers
const solid = [];     // meshes the camera must not go through

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
