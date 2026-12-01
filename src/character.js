import * as THREE from 'three';
import { LM } from './landmarks.js';

// Articulated mannequin. Local +Z is forward, +X is the character's left.
// Every limb segment is a pivot Object3D whose rest direction points down (-Y).

const DOWN = new THREE.Vector3(0, -1, 0);
const HAND_SCALE = 2.5;
const ARM_UPPER = 0.25, ARM_FORE = 0.23; // a bit shorter than realistic: reads better with the big hands
const tmpQ = new THREE.Quaternion();
const tmpQ2 = new THREE.Quaternion();
const tmpV = new THREE.Vector3();
const tmpV2 = new THREE.Vector3();

export class Character {
  constructor() {
    this.root = new THREE.Group();
    this.mat = {
      body: new THREE.MeshStandardMaterial({ color: 0xc9c3b6, roughness: 0.55, metalness: 0.05 }),
      dark: new THREE.MeshStandardMaterial({ color: 0x2b2f38, roughness: 0.7 }),
      joint: new THREE.MeshStandardMaterial({ color: 0xff8a3d, roughness: 0.4, emissive: 0xff5a1a, emissiveIntensity: 0.35 }),
      blade: new THREE.MeshStandardMaterial({ color: 0xdfe8f0, roughness: 0.2, metalness: 0.9 }),
      visor: new THREE.MeshStandardMaterial({ color: 0x5ee8ff, emissive: 0x2bd9ff, emissiveIntensity: 1.6 }),
      magic: new THREE.MeshBasicMaterial({ color: 0x8fd8ff, transparent: true, opacity: 0.9 }),
    };
    this.build();
    this.walkPhase = 0;
    this.attackT = 1;
    this.shoutT = 1;
    this.crouchAmt = 0;
    this.blockAmt = 0;
    this.castAmt = 0;
    this.lean = new THREE.Vector2();
    this.trackWeight = 0; // 0 = procedural arms, 1 = arms follow the user
  }

  seg(parent, len, radius, mat, pos) {
    const pivot = new THREE.Object3D();
    pivot.position.copy(pos);
    parent.add(pivot);
    const mesh = new THREE.Mesh(new THREE.CapsuleGeometry(radius, Math.max(len - radius * 2, 0.01), 4, 10), mat);
    mesh.position.y = -len / 2;
    mesh.castShadow = true;
    pivot.add(mesh);
    const j = new THREE.Mesh(new THREE.SphereGeometry(radius * 1.08, 12, 10), this.mat.joint);
    pivot.add(j);
    pivot.userData.len = len;
    return pivot;
  }

  build() {
    const M = this.mat, V = (x, y, z) => new THREE.Vector3(x, y, z);
    this.hips = new THREE.Object3D();
    this.hips.position.y = 0.98;
    this.root.add(this.hips);

    const pelvis = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.16, 0.2), M.dark);
    this.hips.add(pelvis);

    this.spine = new THREE.Object3D();
    this.spine.position.y = 0.06;
    this.hips.add(this.spine);
    const abdomen = new THREE.Mesh(new THREE.CapsuleGeometry(0.12, 0.12, 4, 10), M.body);
    abdomen.position.y = 0.12;
    this.spine.add(abdomen);

    this.chest = new THREE.Object3D();
    this.chest.position.y = 0.24;
    this.spine.add(this.chest);
    const torso = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.3, 0.24), M.body);
    torso.position.y = 0.14;
    const plate = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.2, 0.04), M.dark);
    plate.position.set(0, 0.16, 0.13);
    this.chest.add(torso, plate);

    this.neck = new THREE.Object3D();
    this.neck.position.y = 0.32;
    this.chest.add(this.neck);
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.34, 0.32), M.body);
    head.position.y = 0.2;
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.065, 0.02), M.visor);
    visor.position.set(0, 0.23, 0.165);
    this.neck.add(head, visor);
    this.head = head;

    // Arms (L = +X)
    this.lUpper = this.seg(this.chest, ARM_UPPER, 0.055, M.body, V(0.26, 0.26, 0));
    this.lFore = this.seg(this.lUpper, ARM_FORE, 0.048, M.body, V(0, -ARM_UPPER, 0));
    this.rUpper = this.seg(this.chest, ARM_UPPER, 0.055, M.body, V(-0.26, 0.26, 0));
    this.rFore = this.seg(this.rUpper, ARM_FORE, 0.048, M.body, V(0, -ARM_UPPER, 0));
    this.hands = { left: this.buildHand(this.lFore, 1), right: this.buildHand(this.rFore, -1) };


    // Spell orb in left hand.
    this.orb = new THREE.Mesh(new THREE.IcosahedronGeometry(0.07, 2), M.magic);
    this.orb.position.y = -ARM_FORE - 0.08;
    this.orb.visible = false;
    this.lFore.add(this.orb);
    this.orbLight = new THREE.PointLight(0x6fd0ff, 0, 4);
    this.orb.add(this.orbLight);

    // Legs
    // Hip joints ±8.5 cm: the solver aims thighs from the real joints (hipInset), not the outer hip
    // points the models give, so the thighs splay outward like real ones (wider anchors = bow legs).
    this.lThigh = this.seg(this.hips, 0.44, 0.07, M.body, V(0.085, -0.05, 0));
    this.lShin = this.seg(this.lThigh, 0.44, 0.06, M.body, V(0, -0.44, 0));
    this.rThigh = this.seg(this.hips, 0.44, 0.07, M.body, V(-0.085, -0.05, 0));
    this.rShin = this.seg(this.rThigh, 0.44, 0.06, M.body, V(0, -0.44, 0));
    // Feet pivot at the ankle; rest direction (heel -> toe) is +Z.
    this.feet = [this.lShin, this.rShin].map((shin) => {
      const pivot = new THREE.Object3D();
      pivot.position.y = -0.44;
      const foot = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.07, 0.24), M.dark);
      foot.position.set(0, -0.02, 0.06);
      pivot.add(foot);
      shin.add(pivot);
      return pivot;
    });

    // Blob shadow (cheap, readable, very "game").
    const sh = new THREE.Mesh(
      new THREE.CircleGeometry(0.55, 32),
      new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.35, depthWrite: false }),
    );
    sh.rotation.x = -Math.PI / 2;
    sh.renderOrder = 1;
    this.shadow = sh;
  }

  // Aim a pivot so its rest direction (-Y) points along `dirRoot` (in character root space).
  // Hand: a palm with 5 fingers of 3 segments each (MediaPipe 21-point layout).
  // Local frame: fingers point -Y, the index side is +X. The pivot sits at the wrist.
  // palmSide: +1/-1 = which local Z the palm faces (left/right hand).
  buildHand(fore, palmSide = 1) {
    const M = this.mat;
    const wrist = new THREE.Object3D();
    wrist.position.y = -ARM_FORE;
    wrist.scale.setScalar(HAND_SCALE); // cartoon-big hands so finger poses read from the game camera
    fore.add(wrist);
    const palm = new THREE.Mesh(new THREE.BoxGeometry(0.075, 0.08, 0.028), M.dark);
    palm.position.y = -0.045;
    wrist.add(palm);
    const fingerMat = M.body;
    // [base position, segment lengths] for thumb, index, middle, ring, pinky
    const spec = [
      [new THREE.Vector3(0.03, -0.015, 0.012), [0.032, 0.03, 0.026]],
      [new THREE.Vector3(0.027, -0.085, 0), [0.04, 0.025, 0.02]],
      [new THREE.Vector3(0.009, -0.088, 0), [0.045, 0.028, 0.022]],
      [new THREE.Vector3(-0.009, -0.085, 0), [0.042, 0.026, 0.02]],
      [new THREE.Vector3(-0.027, -0.078, 0), [0.032, 0.02, 0.018]],
    ];
    const fingers = spec.map(([base, lens], f) => {
      let parent = wrist, pos = base;
      return lens.map((len) => {
        const seg = this.seg(parent, len, f === 0 ? 0.011 : 0.0095, fingerMat, pos);
        parent = seg; pos = new THREE.Vector3(0, -len, 0);
        return seg;
      });
    });
    // Relaxed default curl so hands look natural without finger tracking.
    fingers.forEach((chain, f) => chain.forEach((s) => s.rotation.set(f === 0 ? -0.2 : -0.35, 0, f === 0 ? 0.5 : 0)));
    return { wrist, palm, fore, fingers, rest: fingers.map((c) => c.map((s) => s.quaternion.clone())) };
  }

  // Where a beam leaves this hand: the palm centre, aimed along the whole arm (shoulder -> palm:
  // steadier than the forearm, which MediaPipe squashes when it points at the camera), tilted at
  // most ~25° up or down so it reads as shooting ahead. World space.
  // maxTilt: how far up/down the ray may point (°); 90 = along the arm as it is.
  palmRay(side, maxTilt = 25) {
    const h = this.hands[side];
    h.palm.updateWorldMatrix(true, false);
    const from = h.palm.getWorldPosition(new THREE.Vector3());
    const sh = h.fore.parent.getWorldPosition(new THREE.Vector3());
    const dir = from.clone().sub(sh).normalize();
    const flat = Math.hypot(dir.x, dir.z) || 1e-6, maxY = Math.tan(Math.min(maxTilt, 89.9) * Math.PI / 180);
    if (Math.abs(dir.y) / flat > maxY) { dir.y = Math.sign(dir.y) * maxY * flat; dir.normalize(); }
    return { from: from.addScaledVector(dir, 0.06), dir };
  }

  // Drive a hand from 21 tracked joints (camera axes), blending with weight W.
  applyHand(hand, w, W) {
    const P = (i) => Character.mp(w[i]);
    // Hand orientation: fingers along wrist -> middle knuckle, across = pinky -> index knuckle.
    this.orient(hand.wrist, P(5).sub(P(17)), P(0).sub(P(9)), W);
    hand.wrist.updateMatrixWorld();
    const chains = [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [17, 18, 19, 20]];
    chains.forEach((ids, f) => {
      hand.fingers[f].forEach((seg, k) => {
        this.aim(seg, P(ids[k + 1]).sub(P(ids[k])), W);
        seg.updateMatrixWorld();
      });
    });
  }

  relaxHand(hand, k) {
    hand.wrist.quaternion.slerp(new THREE.Quaternion(), k);
    hand.fingers.forEach((c, f) => c.forEach((s, i) => s.quaternion.slerp(hand.rest[f][i], k)));
  }

  aim(pivot, dirRoot, weight, rest = DOWN) {
    if (dirRoot.lengthSq() < 1e-6) return;
    // Parent's orientation relative to the root.
    pivot.parent.updateWorldMatrix(true, false);
    pivot.parent.getWorldQuaternion(tmpQ);
    this.root.getWorldQuaternion(tmpQ2);
    tmpQ.premultiply(tmpQ2.invert()); // root -> parent
    tmpV.copy(dirRoot).normalize().applyQuaternion(tmpQ.invert());
    tmpQ2.setFromUnitVectors(rest, tmpV);
    pivot.quaternion.slerp(tmpQ2, weight);
  }

  // MediaPipe world (x=left, y=down, z=away) -> character root space (x=left, y=up, z=forward)
  static mp(p) { return new THREE.Vector3(p.x, -p.y, -p.z); }

  update(dt, s) {
    this.lastDt = dt;
    // s: { speed, moveX, moveY, grounded, crouch, block, cast, attack, shout, pose, lean }
    const sp = s.speed;
    this.walkPhase += dt * (sp > 0.05 ? 2.2 + sp * 1.25 : 0);
    const stride = Math.min(sp / 4, 1) * (s.grounded ? 1 : 0.2);
    const ph = this.walkPhase;
    const dir = s.moveY < -0.1 ? -1 : 1;

    this.crouchAmt = THREE.MathUtils.damp(this.crouchAmt, s.crouch ? 1 : 0, 10, dt);
    this.blockAmt = THREE.MathUtils.damp(this.blockAmt, s.block ? 1 : 0, 14, dt);
    this.castAmt = THREE.MathUtils.damp(this.castAmt, s.cast ? 1 : 0, 10, dt);
    if (s.attack) this.attackT = 0;
    if (s.shout) this.shoutT = 0;
    this.attackT = Math.min(this.attackT + dt * 2.6, 1);
    this.shoutT = Math.min(this.shoutT + dt * 1.4, 1);
    this.trackWeight = THREE.MathUtils.damp(this.trackWeight, s.pose ? 1 : 0, 4, dt);

    // Hips: bob while walking, drop when crouching.
    const bob = Math.abs(Math.sin(ph)) * 0.05 * stride;
    this.hips.position.y = 0.98 - this.crouchAmt * 0.32 + bob;
    this.hips.rotation.y = Math.sin(ph) * 0.12 * stride;

    // Legs
    const c = this.crouchAmt;
    const swing = (o) => Math.sin(ph + o) * 0.75 * stride * dir;
    const knee = (o) => Math.max(0, Math.sin(ph + o + Math.PI / 2)) * 1.1 * stride;
    this.lThigh.rotation.set(-swing(0) - c * 1.05, 0, 0);
    this.rThigh.rotation.set(-swing(Math.PI) - c * 1.05, 0, 0);
    this.lShin.rotation.set(knee(0) + c * 1.75, 0, 0);
    this.rShin.rotation.set(knee(Math.PI) + c * 1.75, 0, 0);
    if (!s.grounded) { // tuck legs in the air
      this.lThigh.rotation.x -= 0.5; this.rThigh.rotation.x -= 0.25;
      this.lShin.rotation.x += 0.9; this.rShin.rotation.x += 0.5;
    }

    // Torso: lean follows the user's lean, plus forward tilt when running / crouching.
    this.lean.x = THREE.MathUtils.damp(this.lean.x, s.lean.x, 8, dt);
    this.lean.y = THREE.MathUtils.damp(this.lean.y, s.lean.y, 8, dt);
    const shoutK = Math.sin(this.shoutT * Math.PI);
    this.spine.rotation.set(
      this.lean.y * 0.35 + stride * 0.15 + c * 0.35 - shoutK * 0.25,
      -this.hips.rotation.y * 1.6,
      -this.lean.x * 0.25,
    );
    this.neck.rotation.x = -c * 0.3 + shoutK * 0.35;

    // Arms — procedural pose first.
    const armSwing = (o) => Math.sin(ph + o) * 0.6 * stride;
    const atk = this.attackT < 1 ? this.attackCurve(this.attackT) : null;
    this.lUpper.rotation.set(armSwing(Math.PI) * dir, 0, 0.12);
    this.lFore.rotation.set(-0.25 - stride * 0.4, 0, 0);
    this.rUpper.rotation.set(armSwing(0) * dir - 0.3, 0, -0.12);
    this.rFore.rotation.set(-0.9, 0, 0);

    if (this.blockAmt > 0.01) {
      const b = this.blockAmt;
      this.lUpper.rotation.x += (-1.3 - this.lUpper.rotation.x) * b;
      this.lUpper.rotation.z += (-0.5 - this.lUpper.rotation.z) * b;
      this.lFore.rotation.x += (-1.3 - this.lFore.rotation.x) * b;
      this.rUpper.rotation.x += (-1.3 - this.rUpper.rotation.x) * b;
      this.rUpper.rotation.z += (0.5 - this.rUpper.rotation.z) * b;
      this.rFore.rotation.x += (-1.3 - this.rFore.rotation.x) * b;
    }
    if (this.castAmt > 0.01) {
      const k = this.castAmt;
      this.lUpper.rotation.x += (-1.5 - this.lUpper.rotation.x) * k;
      this.lUpper.rotation.z += (0.0 - this.lUpper.rotation.z) * k;
      this.lFore.rotation.x += (-0.1 - this.lFore.rotation.x) * k;
    }
    if (shoutK > 0.01) {
      this.lUpper.rotation.z += 0.9 * shoutK; this.rUpper.rotation.z -= 0.9 * shoutK;
      this.lUpper.rotation.x -= 0.6 * shoutK; this.rUpper.rotation.x -= 0.6 * shoutK;
    }

    // Arms follow the real person when tracked (mirror-free: your left = its left).
    if (s.pose && this.trackWeight > 0.02) {
      const w = s.pose.world, W0 = this.trackWeight;
      const P = (i) => Character.mp(w[i]);
      const W = Math.min(w[LM.lWrist].visibility ?? 1, w[LM.rWrist].visibility ?? 1) > 0.5 ? W0 : W0 * 0.03;
      this.aim(this.lUpper, tmpV2.copy(P(LM.lElbow)).sub(P(LM.lShoulder)), W);
      this.lFore.updateMatrixWorld();
      this.aim(this.lFore, tmpV2.copy(P(LM.lWrist)).sub(P(LM.lElbow)), W);
      this.aim(this.rUpper, tmpV2.copy(P(LM.rElbow)).sub(P(LM.rShoulder)), W);
      this.rFore.updateMatrixWorld();
      this.aim(this.rFore, tmpV2.copy(P(LM.rWrist)).sub(P(LM.rElbow)), W);
    }

    // Mirror mode: the whole body copies the person (overrides the procedural pose above).
    this.hips.position.x = 0; this.hips.position.z = 0;
    if (!s.mirror) this.feet.forEach((f) => f.quaternion.slerp(new THREE.Quaternion(), Math.min(dt * 6, 1)));
    // While moving (keys / gamepad) the legs blend into the walk cycle: copied standing legs would
    // just slide. Upper body keeps copying you.
    this.walkBlend = THREE.MathUtils.damp(this.walkBlend ?? 0, Math.min(stride * 1.6, 1) || (s.grounded ? 0 : 1), 8, dt);
    if (s.mirror && s.pose && this.trackWeight > 0.02) this.applyMirror(s.pose, s.roomOffset, this.trackWeight, s.head, this.trackWeight * (1 - this.walkBlend));

    // Hands: every finger joint when tracked, relaxed otherwise.
    for (const side of ['left', 'right']) {
      const h = s.hands?.[side];
      if (h) this.applyHand(this.hands[side], h.world, 0.85);
      else this.relaxHand(this.hands[side], Math.min(dt * 6, 1));
    }

    // Keyboard attack (or tracked attack without big swing) gets an animated slash on top.
    if (atk && (!s.pose || s.attackFromKeyboard)) {
      this.rUpper.rotation.set(atk.ux, 0, atk.uz);
      this.rFore.rotation.set(atk.fx, 0, 0);
      this.spine.rotation.y += atk.twist;
    }


    // Spell orb
    this.orb.visible = this.castAmt > 0.05;
    const pulse = 1 + Math.sin(performance.now() * 0.02) * 0.12;
    this.orb.scale.setScalar(this.castAmt * pulse * (1 + Math.min(s.castCharge, 1.5)));
    this.orbLight.intensity = this.castAmt * 6;
    this.orb.rotation.y += dt * 4;

    this.updateShadow();
  }

  // ---- Multiplayer (src/multiplayer.js): the avatar's whole pose as numbers, and back ----
  // Every joint pivot in build order: identical on every copy of the avatar, so a snapshot from
  // one player's avatar drives another player's copy joint for joint (fingers included).
  joints() {
    if (!this._joints) {
      this._joints = [];
      this.root.traverse((o) => { if (o !== this.root && !o.isMesh && !o.isLight && !o.isSprite) this._joints.push(o); });
    }
    return this._joints;
  }
  // { q: joint quaternions as ints (×32767), hp: hips position (mm) }
  snapshot() {
    const q = [];
    for (const j of this.joints()) q.push(...j.quaternion.toArray().map((v) => Math.round(v * 32767)));
    return { q, hp: this.hips.position.toArray().map((v) => Math.round(v * 1000)) };
  }
  // Move toward a snapshot (k = 1: jump to it).
  applySnapshot(s, k = 1) {
    const J = this.joints();
    if (!s?.q || s.q.length !== J.length * 4) return;
    J.forEach((j, i) => { tmpQ.set(s.q[i * 4], s.q[i * 4 + 1], s.q[i * 4 + 2], s.q[i * 4 + 3]).normalize(); j.quaternion.slerp(tmpQ, k); });
    if (s.hp) this.hips.position.lerp(tmpV.set(s.hp[0] / 1000, s.hp[1] / 1000, s.hp[2] / 1000), k);
    this.updateShadow();
  }
  // Recolour (other players): body panels and joints in the player's colour.
  tint(color) {
    const c = new THREE.Color(color);
    const swap = new Map([
      [this.mat.body, this.mat.body.clone()], [this.mat.joint, this.mat.joint.clone()], [this.mat.visor, this.mat.visor.clone()]]);
    const [body, joint, visor] = [...swap.values()];
    body.color.copy(c).lerp(new THREE.Color(0xffffff), 0.45);
    joint.color.copy(c); joint.emissive.copy(c);
    visor.color.copy(c); visor.emissive.copy(c);
    this.root.traverse((o) => { if (o.isMesh && swap.has(o.material)) o.material = swap.get(o.material); });
    this.mat = { ...this.mat, body, joint, visor };
  }
  updateShadow() {
    this.hips.getWorldPosition(tmpV);
    this.shadow.position.set(tmpV.x, 0.01, tmpV.z);
    const h = Math.max(this.root.position.y, 0);
    this.shadow.scale.setScalar(1 / (1 + h * 0.6));
    this.shadow.material.opacity = 0.35 / (1 + h);
  }

  // Rotate `obj` so its local X axis points along xDir and local Y along yDir (root space).
  orient(obj, xDir, yDir, weight) {
    const x = xDir.clone().normalize();
    const z = new THREE.Vector3().crossVectors(x, yDir).normalize();
    const y = new THREE.Vector3().crossVectors(z, x);
    const target = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
    obj.parent.updateWorldMatrix(true, false);
    const qParent = obj.parent.getWorldQuaternion(new THREE.Quaternion());
    const qRoot = this.root.getWorldQuaternion(new THREE.Quaternion());
    qParent.premultiply(qRoot.invert()); // parent relative to root
    obj.quaternion.slerp(qParent.invert().multiply(target), weight);
  }

  // Full-body retarget from 3D joints. Works with any pose source (same 33-joint layout).
  // legW: weight of the copied legs (lower while walking with the controls).
  applyMirror(pose, roomOffset, W, head = null, legW = W) {
    const w = pose.world;
    const P = (i) => Character.mp(w[i]);
    const mid = (a, b) => P(a).add(P(b)).multiplyScalar(0.5);
    const hip = mid(LM.lHip, LM.rHip), sh = mid(LM.lShoulder, LM.rShoulder);
    const spineUp = sh.clone().sub(hip);

    // Torso: hips from the hip line, chest from the shoulder line, both "up" along the spine.
    this.spine.quaternion.identity();
    this.orient(this.hips, P(LM.lHip).sub(P(LM.rHip)), spineUp, W);
    this.orient(this.chest, P(LM.lShoulder).sub(P(LM.rShoulder)), spineUp, W);
    // Head: ear line + ears-above-shoulders. Ears are often hidden (hair) and their depth is noisy,
    // which made the head flip around: lean on the shoulder line (a head turns ~±70° at most
    // relative to the chest) and ease toward the target instead of snapping.
    const ears = mid(7, 8);
    const earX = P(7).sub(P(8)).normalize(), shX = P(LM.lShoulder).sub(P(LM.rShoulder)).normalize();
    const earsSure = Math.min(w[7].visibility ?? 1, w[8].visibility ?? 1) > 0.6;
    const headX = earX.clone().lerp(shX, earsSure ? 0.4 : 0.85);
    if (headX.dot(shX) < 0.35) headX.copy(shX); // more than ~70° from the chest: not a real head turn
    if (head) {
      // Face tracker: the real head rotation (already in root space). Eased a little against noise.
      const hx = new THREE.Vector3(head.left.x, head.left.y, head.left.z);
      const hy = new THREE.Vector3(head.up.x, head.up.y, head.up.z);
      this.orient(this.neck, hx, hy, W * 0.45);
    } else this.orient(this.neck, headX, ears.clone().sub(sh), W * 0.2);

    // Limbs: aim every segment at the next joint.
    // Low-confidence joints (out of frame, hidden): hold the limb almost still instead of twitching.
    const seg = (pivot, a, b) => {
      const sure = Math.min(w[a].visibility ?? 1, w[b].visibility ?? 1) > 0.5;
      this.aim(pivot, P(b).sub(P(a)), sure ? W : W * 0.03);
      pivot.updateMatrixWorld();
    };
    seg(this.lUpper, LM.lShoulder, LM.lElbow); seg(this.lFore, LM.lElbow, LM.lWrist);
    seg(this.rUpper, LM.rShoulder, LM.rElbow); seg(this.rFore, LM.rElbow, LM.rWrist);
    const legSeg = (pivot, a, b) => {
      const sure = Math.min(w[a].visibility ?? 1, w[b].visibility ?? 1) > 0.5;
      this.aim(pivot, P(b).sub(P(a)), sure ? legW : legW * 0.03);
      pivot.updateMatrixWorld();
    };
    legSeg(this.lThigh, LM.lHip, LM.lKnee); legSeg(this.lShin, LM.lKnee, LM.lAnkle);
    legSeg(this.rThigh, LM.rHip, LM.rKnee); legSeg(this.rShin, LM.rKnee, LM.rAnkle);
    // Feet: heel -> big toe (when the model sees them).
    const FWD = new THREE.Vector3(0, 0, 1);
    [[0, 29, 31], [1, 30, 32]].forEach(([i, heel, toe]) => {
      if ((w[heel].visibility ?? 1) > 0.5 && (w[toe].visibility ?? 1) > 0.5) this.aim(this.feet[i], P(toe).sub(P(heel)), legW, FWD);
    });

    // Walking around the room moves the avatar (only sources that know where you are).
    if (roomOffset) { this.hips.position.x = roomOffset.x; this.hips.position.z = roomOffset.z; }

    // Plant the lowest foot on the ground, whatever the proportions (crouches just work).
    this.root.updateMatrixWorld(true);
    const ankle = (shin) => this.root.worldToLocal(shin.localToWorld(new THREE.Vector3(0, -shin.userData.len, 0)));
    const lowest = Math.min(ankle(this.lShin).y, ankle(this.rShin).y);
    // Eased rather than snapped (idea from ganeshsar/UnityPythonMediaPipeAvatar): noisy legs no longer
    // make the whole body bob; real crouches still follow within ~0.1 s.
    const want = 0.06 - lowest, dtg = this.lastDt ?? 1 / 60;
    this.groundOff = this.groundOff === undefined ? want : THREE.MathUtils.damp(this.groundOff, want, 10, dtg);
    this.hips.position.y += this.groundOff;
  }

  // Wind-up -> slash across -> recover.
  attackCurve(t) {
    const e = (x) => x * x * (3 - 2 * x);
    if (t < 0.25) { const k = e(t / 0.25); return { ux: -2.2 * k, uz: -0.9 * k, fx: -1.2 * k, twist: -0.4 * k }; }
    if (t < 0.55) { const k = e((t - 0.25) / 0.3); return { ux: -2.2 + 1.4 * k, uz: -0.9 + 2.1 * k, fx: -1.2 + 0.9 * k, twist: -0.4 + 1.0 * k }; }
    const k = e((t - 0.55) / 0.45);
    return { ux: -0.8 + 0.5 * k, uz: 1.2 - 1.32 * k, fx: -0.3 - 0.6 * k, twist: 0.6 - 0.6 * k };
  }
}
