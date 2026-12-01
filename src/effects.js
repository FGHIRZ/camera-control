import * as THREE from 'three';

// Juice: spell projectiles, shout shockwave, dust puffs.

export class Effects {
  constructor(scene) {
    this.scene = scene;
    this.items = [];
    this.timeScale = 1; // 0 = time stopped (the-warudo): projectiles and particles hang in the air
  }

  // Repulsor flame from a palm (pose book: flying-ironman). Every frame with the ray, null to stop.
  thruster(key, from, dir, dt) {
    this.thrusters ??= {};
    let t = this.thrusters[key];
    if (!from) { if (t) t.group.visible = false; return; }
    if (!t) {
      const add = (color, opacity) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, blending: THREE.AdditiveBlending });
      // cones along +Y, tip at the far end, base at the palm
      const cone = (r, color, opacity) => new THREE.Mesh(new THREE.ConeGeometry(r, 1, 16, 1, true).rotateX(Math.PI).translate(0, 0.5, 0), add(color, opacity));
      const group = new THREE.Group();
      const outer = cone(0.13, 0x3d8bff, 0.35), inner = cone(0.06, 0xd8f0ff, 0.9);
      const disc = new THREE.Mesh(new THREE.CircleGeometry(0.1, 24), add(0xeaf6ff, 1));
      disc.rotation.x = -Math.PI / 2;
      const light = new THREE.PointLight(0x6fb6ff, 10, 6);
      group.add(outer, inner, disc, light);
      this.scene.add(group);
      t = this.thrusters[key] = { group, outer, inner, disc };
    }
    t.group.visible = true;
    t.group.position.copy(from);
    t.group.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    const flick = 0.85 + Math.random() * 0.3;
    t.outer.scale.set(flick, 0.9 * flick, flick); t.inner.scale.set(1, 0.6 * flick, 1);
    t.disc.scale.setScalar(0.9 + Math.random() * 0.25);
    if (Math.random() < 0.6) this.sparks(from.clone().addScaledVector(dir, 0.3), dir, 1, 0x9fd0ff, 6);
  }

  // Small fast additive sparks shooting along dir (spread ±30%).
  sparks(at, dir, n = 4, color = 0xffd27a, speed = 5) {
    for (let i = 0; i < n; i++) {
      const p = new THREE.Mesh(new THREE.SphereGeometry(0.025, 5, 4),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 1, depthWrite: false, blending: THREE.AdditiveBlending }));
      p.position.copy(at);
      const v = dir.clone().add(new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(0.6)).normalize().multiplyScalar(speed * (0.6 + Math.random() * 0.6));
      this.scene.add(p);
      this.items.push({ kind: 'spark', obj: p, vel: v, life: 0.35, max: 0.35 });
    }
  }

  // Tracer bullet (pose book: shooter): a bright streak flying along dir, sparks where it lands.
  // Returns the live item (its obj.position moves; set life = 0 to remove it).
  bullet(from, dir) {
    const m = new THREE.Mesh(
      new THREE.CylinderGeometry(0.025, 0.025, 0.9, 6).rotateX(Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0xffe08a, transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    m.position.copy(from);
    m.lookAt(from.clone().add(dir));
    m.add(new THREE.PointLight(0xffb84d, 4, 5));
    this.scene.add(m);
    const bullet = { kind: 'bullet', obj: m, vel: dir.clone().multiplyScalar(70), life: 1.6 };
    this.items.push(bullet);
    // muzzle flash
    const flash = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 6),
      new THREE.MeshBasicMaterial({ color: 0xfff1b0, transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false }));
    flash.position.copy(from);
    flash.add(new THREE.PointLight(0xffc266, 12, 4));
    this.scene.add(flash);
    this.items.push({ kind: 'flash', obj: flash, life: 0.07, max: 0.07 });
    return bullet; // multiplayer: the shooter checks it against other players (life = 0 removes it)
  }

  // Billboard text (canvas texture), always drawn on top. Returns the sprite; caller positions it.
  text(str, { color = '#ffe14d', stroke = '#3b1260', height = 0.38 } = {}) {
    const c = document.createElement('canvas');
    const g = c.getContext('2d');
    const font = "italic 900 150px 'Arial Black', Impact, sans-serif";
    g.font = font;
    c.width = Math.ceil(g.measureText(str).width + 80); c.height = 220;
    g.font = font; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.lineJoin = 'round'; g.lineWidth = 26; g.strokeStyle = stroke; g.strokeText(str, c.width / 2, c.height / 2);
    g.fillStyle = color; g.fillText(str, c.width / 2, c.height / 2);
    const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false }));
    sp.renderOrder = 10;
    sp.scale.set(height * c.width / c.height, height, 1);
    sp.userData.base = sp.scale.clone();
    this.scene.add(sp);
    return sp;
  }
  removeText(sp) { if (!sp) return; this.scene.remove(sp); sp.material.map.dispose(); sp.material.dispose(); }

  spell(from, dir, charge) {
    const size = 0.12 + charge * 0.12;
    const m = new THREE.Mesh(
      new THREE.IcosahedronGeometry(size, 2),
      new THREE.MeshBasicMaterial({ color: 0x9fe4ff }),
    );
    m.position.copy(from);
    const light = new THREE.PointLight(0x5fc8ff, 8, 10);
    m.add(light);
    this.scene.add(m);
    this.items.push({ kind: 'spell', obj: m, vel: dir.clone().multiplyScalar(28 + charge * 14), life: 2.2 });
  }

  shockwave(at) {
    for (let i = 0; i < 3; i++) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.8, 1.1, 64),
        new THREE.MeshBasicMaterial({ color: 0xbfe9ff, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }),
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(at.x, 0.05 + i * 0.6, at.z);
      this.scene.add(ring);
      this.items.push({ kind: 'ring', obj: ring, life: 1.1 + i * 0.15, max: 1.1 + i * 0.15, delay: i * 0.08 });
    }
  }

  dust(at, n = 8, color = 0x9aa6b8, y = 0.1) {
    for (let i = 0; i < n; i++) {
      const p = new THREE.Mesh(
        new THREE.SphereGeometry(0.08 + Math.random() * 0.08, 6, 5),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.7, depthWrite: false }),
      );
      p.position.set(at.x, y, at.z);
      const a = Math.random() * Math.PI * 2;
      this.scene.add(p);
      this.items.push({ kind: 'dust', obj: p, vel: new THREE.Vector3(Math.cos(a) * 2, 1 + Math.random(), Math.sin(a) * 2), life: 0.6, max: 0.6 });
    }
  }

  // Laser beam from a hand: call every frame with the ray while firing, with null to stop.
  // Additive glowing cylinders (the bloom pass makes them shine), a flare at the hand, and sparks
  // where the beam meets the ground (or a far point when it goes over the horizon).
  beam(key, from, dir, dt) {
    this.beams ??= {};
    let b = this.beams[key];
    if (!from) { if (b) b.group.visible = false; return; }
    if (!b) {
      const unitY = (r) => new THREE.CylinderGeometry(r, r, 1, 12, 1, true).translate(0, 0.5, 0);
      const add = (color, opacity) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, blending: THREE.AdditiveBlending });
      const group = new THREE.Group();
      const core = new THREE.Mesh(unitY(0.025), add(0xffffff, 1));
      const glow = new THREE.Mesh(unitY(0.09), add(0xff2a6a, 0.55));
      const halo = new THREE.Mesh(unitY(0.22), add(0xff2a6a, 0.12));
      const flare = new THREE.Mesh(new THREE.SphereGeometry(0.12, 16, 12), add(0xffd0e0, 0.9));
      const hit = new THREE.Mesh(new THREE.SphereGeometry(0.35, 16, 12), add(0xff5a8a, 0.7));
      const light = new THREE.PointLight(0xff3a7a, 6, 6);
      flare.add(light);
      group.add(core, glow, halo, flare, hit);
      this.scene.add(group);
      b = this.beams[key] = { group, core, glow, halo, flare, hit, t: 0 };
    }
    b.group.visible = true;
    b.t += dt;
    // Length: to the ground if the beam points down, else 80 m.
    let L = 80;
    if (dir.y < -0.01) L = Math.min(L, from.y / -dir.y);
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    const flick = 1 + Math.sin(b.t * 60) * 0.12 + (Math.random() - 0.5) * 0.15;
    for (const [m, w] of [[b.core, 1], [b.glow, flick], [b.halo, 1 + Math.sin(b.t * 9) * 0.2]]) {
      m.position.copy(from); m.quaternion.copy(q); m.scale.set(w, L, w);
    }
    b.flare.position.copy(from); b.flare.scale.setScalar(0.8 + Math.random() * 0.5);
    const end = from.clone().addScaledVector(dir, L);
    b.hit.position.copy(end); b.hit.scale.setScalar(0.7 + Math.random() * 0.6);
    b.hit.visible = L < 80;
    if (L < 80 && Math.random() < 0.7) this.dust(end, 2, 0xff6a9a, Math.max(end.y, 0.05));
  }

  update(realDt) {
    const dt = realDt * this.timeScale;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      it.life -= dt;
      if (it.kind === 'bullet') {
        it.obj.position.addScaledVector(it.vel, dt);
        if (it.obj.position.y <= 0.02) { // hit the ground
          const at = it.obj.position.clone().setY(0.05);
          this.sparks(at, new THREE.Vector3(0, 1, 0), 10, 0xffc266, 4); this.dust(at, 3, 0x8a8f99, 0.05);
          it.life = 0;
        }
      } else if (it.kind === 'spark') {
        it.obj.position.addScaledVector(it.vel, dt);
        it.obj.material.opacity = Math.max(it.life / it.max, 0);
      } else if (it.kind === 'flash') {
        it.obj.scale.setScalar(1 + (1 - it.life / it.max) * 2);
        it.obj.material.opacity = Math.max(it.life / it.max, 0);
      } else if (it.kind === 'spell') {
        it.obj.position.addScaledVector(it.vel, dt);
        it.obj.rotation.x += dt * 6;
        if (Math.random() < 0.6) this.dust(it.obj.position, 1, 0x6fd0ff, it.obj.position.y);
      } else if (it.kind === 'ring') {
        if (it.delay > 0) { it.delay -= dt; it.life += dt; continue; }
        const k = 1 - it.life / it.max;
        it.obj.scale.setScalar(1 + k * 22);
        it.obj.material.opacity = (1 - k) * 0.9;
      } else if (it.kind === 'dust') {
        it.vel.y -= 4 * dt;
        it.obj.position.addScaledVector(it.vel, dt);
        it.obj.material.opacity = Math.max(it.life / it.max, 0) * 0.7;
      }
      if (it.life <= 0) {
        this.scene.remove(it.obj);
        it.obj.geometry.dispose();
        it.obj.material.dispose();
        it.obj.children.forEach((c) => c.dispose?.());
        this.items.splice(i, 1);
      }
    }
  }
}
