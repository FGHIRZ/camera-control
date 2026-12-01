// Room-based multiplayer with no game server: players in the same room connect directly to each
// other (WebRTC, through Trystero; peers find each other via public Nostr relays). Works on a static
// host like GitHub Pages. A room is a short code; the invite link is the page URL with ?room=CODE.
//
// Each player is the authority over themselves:
//   state (15 Hz, to everyone): name, position, heading, every avatar joint (Character.snapshot),
//     flags (laser on, flying), hp.
//   events: 'shot' (a bullet: everyone draws it; only the shooter checks it for hits),
//     'hit' (to the player who was hit: they lower their own hp), 'ko' (announce a knock-out),
//     'warudo' (time stop starts / ends: everyone else freezes until it ends).
// Other players' avatars glide toward their latest state (no visible 15 Hz steps).
import * as THREE from 'three';
import { Character } from './character.js';

const TRYSTERO = 'https://cdn.jsdelivr.net/npm/trystero@0.26.0/+esm';
const APP_ID = 'fghirz-camera-control-v1';
const SEND_HZ = 15;
export const COLORS = ['#4dd6ff', '#ff5ea8', '#8cff6b', '#c58bff', '#ffd23d', '#ff7a4d', '#3dffd0', '#ff4d6a'];
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I

export const MP_TUNING = {
  bulletDamage: 0.12,
  laserDps: 0.5,        // hp per second while a laser beam is on someone
  laserSend: 0.2,       // s: laser damage is sent in chunks this long
  hitRadius: 0.38,      // m: body radius for hits (a vertical capsule)
  hitTop: 1.9,          // m: capsule height above the player's feet
  follow: 14,           // 1/s: how fast other avatars glide to their latest state
};

export function newRoomCode(n = 5) {
  let s = ''; for (let i = 0; i < n; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return s;
}
export const cleanCode = (c) => (c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
const hashColor = (id) => COLORS[[...id].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7) % COLORS.length];

export class Multiplayer {
  // scene, fx (Effects), cb: { log(text, kind), onHit(dmg, byName, kind, byId), onWarudo(peerId, on, name), onPeers() }
  constructor({ scene, fx, cb }) {
    this.scene = scene; this.fx = fx; this.cb = cb;
    this.T = { ...MP_TUNING };
    this.room = null; this.code = null; this.selfId = null; this.name = 'Player';
    this.peers = new Map();    // peerId -> remote player
    this.myBullets = [];       // { item, prev } bullets I fired, checked against other players
    this.sendT = 0; this.laserAcc = new Map();
    this.state = 'offline';    // offline | joining | online
  }

  get online() { return !!this.room; }

  async join(code, name) {
    this.leave();
    this.code = cleanCode(code); this.name = (name || 'Player').slice(0, 16);
    this.state = 'joining'; this.cb.onPeers?.();
    const T = await import(TRYSTERO);
    this.selfId = T.selfId;
    this.color = hashColor(this.selfId);
    const room = this.room = T.joinRoom({ appId: APP_ID }, 'room-' + this.code);
    this.aState = room.makeAction('st');
    this.aEvent = room.makeAction('ev');
    this.aState.onMessage = (d, { peerId }) => this.onState(peerId, d);
    this.aEvent.onMessage = (d, { peerId }) => this.onEvent(peerId, d);
    room.onPeerJoin = (id) => { this.ensure(id); this.sendT = 1; this.cb.onPeers?.(); };
    room.onPeerLeave = (id) => this.drop(id, true);
    this.state = 'online'; this.cb.onPeers?.();
  }

  leave() {
    if (!this.room) return;
    try { this.room.leave(); } catch { /* already gone */ }
    this.room = null; this.aState = this.aEvent = null;
    for (const id of [...this.peers.keys()]) this.drop(id, false);
    this.myBullets = []; this.state = 'offline'; this.code = null;
    this.cb.onPeers?.();
  }

  // ---- other players ----
  ensure(id) {
    let r = this.peers.get(id);
    if (r) return r;
    const char = new Character();
    r = { id, char, name: '…', color: hashColor(id), got: false, flags: 0, hp: 1, pos: new THREE.Vector3(), heading: 0,
      target: null, tag: null, flash: 0 };
    char.tint(r.color);
    char.root.traverse((o) => { if (o.isMesh && !o.material.transparent) o.castShadow = true; });
    char.root.visible = false; char.shadow.visible = false; // until the first state arrives
    this.scene.add(char.root, char.shadow);
    this.peers.set(id, r);
    return r;
  }

  drop(id, announce) {
    const r = this.peers.get(id); if (!r) return;
    this.scene.remove(r.char.root, r.char.shadow);
    this.fx.removeText(r.tag);
    for (const k of ['L', 'R']) { this.fx.beam(`${id}:${k}`, null); this.fx.thruster(`${id}:${k}`, null); }
    this.peers.delete(id);
    if (announce && r.got) this.cb.log?.(`${r.name.toUpperCase()} LEFT`, 'sys');
    this.cb.onWarudo?.(id, false);
    this.cb.onPeers?.();
  }

  onState(id, d) {
    const r = this.ensure(id);
    if (!r.got) { r.got = true; this.cb.log?.(`${String(d.n).toUpperCase()} JOINED`, 'sys'); }
    if (d.n !== r.name) {
      r.name = String(d.n).slice(0, 16);
      this.fx.removeText(r.tag);
      r.tag = this.fx.text(r.name, { color: r.color, stroke: '#0b0f16', height: 0.2 });
      this.cb.onPeers?.();
    }
    r.target = { pos: new THREE.Vector3(d.p[0] / 100, d.p[1] / 100, d.p[2] / 100), heading: d.h / 1000, snap: d.s };
    r.flags = d.f | 0; r.hp = d.hp ?? 1;
    if (!r.char.root.visible) { // first state: appear in place
      r.char.root.visible = r.char.shadow.visible = true;
      r.pos.copy(r.target.pos); r.heading = r.target.heading;
      r.char.root.position.copy(r.pos); r.char.root.rotation.y = r.heading;
      r.char.applySnapshot(d.s, 1);
    }
  }

  onEvent(id, e) {
    const r = this.peers.get(id);
    const who = r?.name ?? 'someone';
    if (e.t === 'shot') {
      this.fx.bullet(new THREE.Vector3(...e.from), new THREE.Vector3(...e.dir)); // drawn only; the shooter checks hits
    } else if (e.t === 'hit') {
      this.cb.onHit?.(e.dmg, who, e.kind, id);
    } else if (e.t === 'ko') {
      this.cb.log?.(`${who.toUpperCase()} KNOCKED OUT ${e.victim === this.selfId ? 'YOU' : (this.peers.get(e.victim)?.name ?? '').toUpperCase()}`, 'hit');
    } else if (e.t === 'warudo') {
      this.cb.onWarudo?.(id, !!e.on, who);
    }
  }

  // ---- sending ----
  send(e, target) { try { this.aEvent?.send(e, target ? { target } : undefined); } catch (err) { console.warn('mp send', err); } }
  shot(from, dir, item) {
    if (!this.online) return;
    this.send({ t: 'shot', from: from.toArray().map((v) => +v.toFixed(3)), dir: dir.toArray().map((v) => +v.toFixed(4)) });
    if (item) this.myBullets.push({ item, prev: item.obj.position.clone() });
  }
  warudo(on) { if (this.online) this.send({ t: 'warudo', on }); }
  knockedOutBy(byId) { if (this.online) this.send({ t: 'ko', victim: this.selfId, by: byId }); }

  // Is p (world) inside player r's body capsule? Returns the distance-ish score or -1.
  inBody(r, p) {
    const dx = p.x - r.pos.x, dz = p.z - r.pos.z, y = p.y - r.pos.y;
    return y > 0.05 && y < this.T.hitTop && dx * dx + dz * dz < this.T.hitRadius ** 2;
  }

  // Every frame. me: { P, hero, flags, frozen, lasers: [{from, dir}] }
  update(dt, me) {
    // other players: glide toward their latest state, draw their powers
    const k = 1 - Math.exp(-this.T.follow * dt);
    for (const r of this.peers.values()) {
      if (!r.target || !r.char.root.visible) continue;
      r.pos.lerp(r.target.pos, k);
      let dh = r.target.heading - r.heading; dh = Math.atan2(Math.sin(dh), Math.cos(dh));
      r.heading += dh * k;
      r.char.root.position.copy(r.pos); r.char.root.rotation.y = r.heading;
      r.char.applySnapshot(r.target.snap, k);
      r.char.root.updateMatrixWorld(true);
      if (r.tag) { r.char.head.getWorldPosition(r.tag.position); r.tag.position.y += 0.55; }
      r.flash = Math.max(r.flash - dt * 3, 0);
      r.char.mat.body.emissive.setRGB(r.flash, r.flash * 0.15, r.flash * 0.15);
      for (const [k2, side] of [['L', 'left'], ['R', 'right']]) {
        const laser = r.flags & 1 ? r.char.palmRay(side) : null;
        this.fx.beam(`${r.id}:${k2}`, laser?.from, laser?.dir, dt);
        const fly = r.flags & 2 ? r.char.palmRay(side, 90) : null;
        this.fx.thruster(`${r.id}:${k2}`, fly?.from, fly && fly.dir.add(new THREE.Vector3(0, -1.2, 0)).normalize(), dt);
      }
    }
    if (!this.online) return;

    // my bullets vs other players (swept: a bullet moves ~1 m per frame)
    this.myBullets = this.myBullets.filter((b) => {
      if (b.item.life <= 0) return false;
      const cur = b.item.obj.position;
      for (let s = 1; s <= 6; s++) {
        const p = b.prev.clone().lerp(cur, s / 6);
        for (const r of this.peers.values()) {
          if (!r.char.root.visible || !this.inBody(r, p)) continue;
          b.item.life = 0;
          this.fx.sparks(p, new THREE.Vector3(0, 1, 0), 12, r.color, 4);
          r.flash = 1;
          this.send({ t: 'hit', dmg: this.T.bulletDamage, kind: 'bullet' }, r.id);
          this.cb.log?.(`HIT ${r.name.toUpperCase()}`, 'hit');
          return false;
        }
      }
      b.prev.copy(cur);
      return true;
    });

    // my lasers vs other players: march along each beam
    for (const r of this.peers.values()) {
      let hit = null;
      for (const L of me.lasers ?? []) {
        for (let d = 0.3; d < 60 && !hit; d += 0.25) {
          const p = L.from.clone().addScaledVector(L.dir, d);
          if (p.y < 0) break;
          if (this.inBody(r, p)) hit = p;
        }
      }
      if (!hit) continue;
      r.flash = Math.max(r.flash, 0.6);
      if (Math.random() < 0.5) this.fx.sparks(hit, L_UP, 2, r.color, 3);
      const acc = (this.laserAcc.get(r.id) ?? 0) + dt;
      if (acc >= this.T.laserSend) { this.send({ t: 'hit', dmg: this.T.laserDps * acc, kind: 'laser' }, r.id); this.laserAcc.set(r.id, 0); }
      else this.laserAcc.set(r.id, acc);
    }

    // my state, 15 times a second
    this.sendT += dt;
    if (this.sendT >= 1 / SEND_HZ && this.aState) {
      this.sendT = 0;
      const P = me.P;
      try {
        this.aState.send({ n: this.name, p: [Math.round(P.pos.x * 100), Math.round(P.pos.y * 100), Math.round(P.pos.z * 100)],
          h: Math.round(P.heading * 1000), s: me.hero.snapshot(), f: me.flags, hp: +P.hp.toFixed(2) });
      } catch (err) { console.warn('mp state', err); }
    }
  }

  positionOf(id) { return this.peers.get(id)?.pos ?? null; }
  list() { return [...this.peers.values()].filter((r) => r.got); }
}
const L_UP = new THREE.Vector3(0, 1, 0);
