import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { startCamera, createSource, SOURCES, BONES } from './pose.js';
import { BrowserHands, HandState, handsFromBody, HAND_EDGES } from './hands.js';
import { BodySolver, SOLVER_TUNING } from './bodysolver.js';
import { recordSession, MOVE_SESSION } from './recorder.js';
import { DepthProbe, DEPTH_JOINTS } from './depth.js';
import { BrowserFace } from './face.js';
import { Calibrator } from './calibration.js';

// ---------- Avatar body solver ----------
// Gestures keep their own (tuned) filtering; the avatar gets the solver's output: one filter with
// render-time prediction (no lag), fixed bone lengths, knee hinge, L/R swap fix, held hidden limbs,
// planted feet + leg IK when legs aren't visible. Scored offline with research/tools/bench.mjs.
const bodySolver = new BodySolver({ interp: 0 }); // 2026-12-01: blending stair-stepped (frames arrive 20-40 ms late); outTau glide instead
let smoothLevel = 0.7, lastRawPose = null;
function setSmoothing(s) {
  smoothLevel = s;
  bodySolver.P.minCutoff = 2.5 * (1 - s) ** 2 + 0.075; // 0 -> 2.6 Hz (light), 0.7 -> 0.3 Hz (bench pick), 1 -> 0.08 Hz
}
setSmoothing(smoothLevel);
const solveForAvatar = (pose, hands) => {
  const raw = pose?.raw;
  if (raw && raw !== lastRawPose) { bodySolver.update(raw); lastRawPose = raw; }
  const world = bodySolver.sample(performance.now());
  return { pose: pose && world ? { ...pose, world } : pose, hands };
};
import { GestureEngine, KeyboardInput, emptyActions } from './gestures.js';
import { Locomotion } from './locomotion.js';
import { Powers } from './powers.js';
import { PoseBook } from './posebook.js';
import { TimeStop } from './timestop.js';
import { Multiplayer, newRoomCode, cleanCode } from './multiplayer.js';
import { Character } from './character.js';
import { createWorld } from './world.js';
import { Effects } from './effects.js';

const $ = (s) => document.querySelector(s);

// ---------- Renderer / scene ----------
const viewport = $('#viewport');
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.shadowMap.enabled = true; // the campfire casts soft shadows
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
viewport.prepend(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 3000);
const world = createWorld(scene);
const hero = new Character();
hero.root.traverse((o) => { if (o.isMesh && !o.material.transparent) o.castShadow = true; });
scene.add(hero.root, hero.shadow);
const fx = new Effects(scene);

const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.55, 0.5, 0.82);
composer.addPass(bloom);
const timeStop = new TimeStop(); // the-warudo pose: inverting sphere, then grey frozen world (src/timestop.js)
composer.addPass(timeStop.pass);
composer.addPass(new OutputPass());

function resize() {
  const r = viewport.getBoundingClientRect();
  renderer.setSize(r.width, r.height, false);
  composer.setSize(r.width, r.height);
  camera.aspect = r.width / r.height;
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(viewport);
resize();

// ---------- Input ----------
const video = $('#cam');
const overlay = $('#overlay');
const octx = overlay.getContext('2d');
let tracker = null;
const gestures = new GestureEngine();
const powers = new Powers(); // fun commands: both arms forward + open hands = laser (src/powers.js)
const locomotion = new Locomotion(); // Play mode: walk in place / turn hips / hop (src/locomotion.js)
const keyboard = new KeyboardInput();

gestures.onAutoCalibrate = () => { log('CALIBRATING — stand still', 'sys'); };
gestures.onCalibrated = () => { log('CALIBRATED', 'sys'); setStatus('Tracking', 'ok'); roomBase = null; locomotion.recenter(); };

// Mirror mode: where you stood at calibration is the avatar's spot; moving in the room moves it.
let roomBase = null;
// Guided calibration (pose prompts on the game view); runs when a pose source starts + Recalibrate.
const calibrator = new Calibrator({
  guide: $('#guide'), gestures, solver: bodySolver,
  onStep: (s) => log(s === 'done' ? 'CALIBRATED' : 'CALIBRATION · ' + s.toUpperCase(), 'sys'),
  onDone: () => { setStatus('Tracking', 'ok'); roomBase = null; locomotion.recenter(); }, // your spot = where you calibrated
});
let lastAvatarPose = null;

// ---------- Hands (independent of the body AI) ----------
const handState = new HandState();
let browserHands = null, browserHandsLoading = false, cameraOn = false;
const handMode = () => $('#handMode').value;
async function ensureBrowserHands() {
  if (browserHands || browserHandsLoading || !cameraOn) return;
  browserHandsLoading = true;
  try { const h = new BrowserHands(video); await h.init(); browserHands = h; log('HAND TRACKING ON', 'sys'); }
  catch (e) { console.error(e); setStatus('Hand tracker error: ' + (e.message || e), 'err'); }
  browserHandsLoading = false;
}
$('#handMode').addEventListener('change', () => { if (handMode() === 'mp') ensureBrowserHands(); });
// Head tracking (face landmarker on a head crop): loaded with the camera when "head" is ticked.
let browserFace = null, browserFaceLoading = false;
async function ensureBrowserFace() {
  if (browserFace || browserFaceLoading || !cameraOn || !$('#optHead').checked) return;
  browserFaceLoading = true;
  try { const f = new BrowserFace(video); await f.init(); browserFace = f; log('HEAD TRACKING ON', 'sys'); }
  catch (e) { console.error(e); setStatus('Head tracker error: ' + (e.message || e), 'err'); }
  browserFaceLoading = false;
}
$('#optHead').addEventListener('change', () => ensureBrowserFace());
const HAND_ICON = { open: '✋', fist: '✊', point: '☝', victory: '✌', pinch: '🤏', thumbs_up: '👍', other: '·', none: '—' };
const avatarMode = () => $('#avatarMode').value;
$('#avatarMode').addEventListener('change', () => { roomBase = null; });

// ---------- Player state ----------
const player = {
  pos: new THREE.Vector3(0, 0, -4), vel: new THREE.Vector3(), velY: 0, heading: 0, grounded: true, // start facing the campfire
  hp: 1, mp: 1, sp: 1, castCharge: 0, camDist: 6.5, camPitch: 0, shake: 0,
};
const beacons = [{ pos: new THREE.Vector3(0, 0, 0), color: '#ffa24d' }]; // the campfire, on the compass

// Mouse: drag on the 3D view to turn (left/right) and tilt the camera (up/down).
let drag = null;
renderer.domElement.addEventListener('pointerdown', (e) => { if (e.button === 0) { drag = { x: e.clientX, y: e.clientY }; renderer.domElement.setPointerCapture(e.pointerId); } });
renderer.domElement.addEventListener('pointerup', () => { drag = null; });
renderer.domElement.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y; drag = { x: e.clientX, y: e.clientY };
  if (avatarMode() !== 'play') player.heading -= dx * 0.006 * (avatarMode() === 'mirror' ? -1 : 1); // mirror view is flipped; Play: your hips steer
  player.camPitch = THREE.MathUtils.clamp(player.camPitch + dy * 0.002, -0.25, 0.45);
});
viewport.addEventListener('wheel', (e) => {
  player.camDist = THREE.MathUtils.clamp(player.camDist + e.deltaY * 0.005, 3, 18);
}, { passive: true });

// ---------- UI ----------
const pills = {};
document.querySelectorAll('[data-pill]').forEach((el) => { pills[el.dataset.pill] = { el, until: 0 }; });
const axes = {};
document.querySelectorAll('[data-axis]').forEach((el) => { axes[el.dataset.axis] = el.querySelector('i'); });
const meterEls = {};
document.querySelectorAll('[data-meter]').forEach((el) => { meterEls[el.dataset.meter] = el; });

function setStatus(text, kind = '') {
  const s = $('#status');
  s.textContent = text;
  s.dataset.kind = kind;
}

function log(text, kind = '') {
  const feed = $('#feed');
  const row = document.createElement('div');
  row.className = 'feed-row ' + kind;
  row.textContent = text;
  feed.prepend(row);
  setTimeout(() => row.classList.add('out'), 1800);
  setTimeout(() => row.remove(), 2400);
  while (feed.children.length > 6) feed.lastChild.remove();
}

function bindSetting(id, key, parse = (el) => el.checked) {
  const el = $(id);
  el.addEventListener('input', () => {
    gestures.settings[key] = parse(el);
    if (key === 'sensitivity') $('#sensVal').textContent = gestures.settings.sensitivity.toFixed(2) + '×';
  });
}
bindSetting('#optLean', 'lean');
bindSetting('#optMarch', 'march');
bindSetting('#optTwist', 'twist');
bindSetting('#optInvStrafe', 'invertStrafe');
bindSetting('#optInvTurn', 'invertTurn');
bindSetting('#optInvLean', 'invertLean');
bindSetting('#optSens', 'sensitivity', (el) => parseFloat(el.value));
$('#optInterp').addEventListener('input', (e) => {
  bodySolver.P.interp = parseFloat(e.target.value);
  $('#interpVal').textContent = e.target.value + ' ms';
});
$('#optLead').addEventListener('input', (e) => {
  bodySolver.P.lead = parseFloat(e.target.value) / 1000;
  $('#leadVal').textContent = e.target.value + ' ms';
});
async function recordTest(session) {
  if (!tracker) { setStatus('Start the camera first', 'warn'); return; }
  $('#recordBtn').disabled = $('#recordMoveBtn').disabled = true;
  const r = await recordSession({
    getSource: () => tracker, getHandsRaw: () => browserHands?.raw ?? null, getDepth: () => depthProbe?.last ?? null,
    overlay: $('#guide'), sourceId: $('#source').value, video, ...(session ? { session } : {}),
  });
  log(r.ok ? `RECORDED ${r.frames} FRAMES` : 'RECORDING FAILED', 'sys');
  $('#recordBtn').disabled = $('#recordMoveBtn').disabled = false;
}
$('#recordBtn').addEventListener('click', () => recordTest(null));
$('#recordMoveBtn').addEventListener('click', () => recordTest(MOVE_SESSION));

// ---------- Pose book: define a pose by doing it (src/posebook.js) ----------
// What each captured pose does, by pose id (the file name in poses/). Hooks: start(ctx), hold(ctx, dt),
// end(ctx). Poses without an entry just show "POSE · NAME" and a sparkle so you can see they trigger.
// Continuous visuals (flames, floating, time stop) are drawn in the frame loop from `powerState`.
const powerState = { flying: false, shooting: false, shotT: 0, warudoLift: false, warudoText: null, warudoT: 0 };
const SHOT_EVERY = 0.45; // s between bullets while the shooter pose is held
function shoot(P) {
  const r = hero.palmRay('right', 35);
  const from = r.from.addScaledVector(r.dir, 0.12);
  mp.shot(from, r.dir, fx.bullet(from, r.dir));
  P.shake = Math.max(P.shake, 0.08);
}
const poseEffects = {
  // Arms down and slightly out, palms to the floor: repulsors fire from both palms and lift you to
  // ~3 m; walk (step off your spot) to fly around, faster than on foot. Drop the pose to fall.
  'flying-ironman': {
    start: ({ player: P }) => { powerState.flying = true; log('REPULSORS', 'magic'); P.shake = Math.max(P.shake, 0.2); },
    end: () => { powerState.flying = false; },
  },
  // Finger gun: a tracer bullet from the fingertip along the arm, then one every SHOT_EVERY s.
  shooter: {
    start: ({ player: P }) => { powerState.shooting = true; powerState.shotT = SHOT_EVERY; shoot(P); log('BANG', 'hit'); },
    hold: ({ player: P }, dt) => { powerState.shotT -= dt; if (powerState.shotT <= 0) { powerState.shotT += SHOT_EVERY; shoot(P); } },
    end: () => { powerState.shooting = false; },
  },
  // Arms out low, palms up: float up a little, "ZA WARUDO!" over your head, then time stops
  // (src/timestop.js) for as long as you hold it (3 s at least): bullets and particles hang in the air.
  'the-warudo': {
    start: ({ player: P }) => {
      if (timeStop.active && timeStop.phase !== 'resume') return;
      timeStop.begin('me'); mp.warudo(true); powerState.warudoLift = true; powerState.warudoT = 0;
      fx.removeText(powerState.warudoText);
      powerState.warudoText = fx.text('ZA WARUDO!');
      P.shake = Math.max(P.shake, 0.3); log('ZA WARUDO!', 'magic');
    },
    end: () => { timeStop.release(); },
  },
};
// ---------- Multiplayer (src/multiplayer.js): rooms by code, players connect directly ----------
const SPAWN_R = 4;
function respawn(P) {
  const a = Math.random() * Math.PI * 2;
  P.pos.set(Math.cos(a) * SPAWN_R, 0, Math.sin(a) * SPAWN_R); P.heading = Math.atan2(-P.pos.x, -P.pos.z); P.vel.set(0, 0, 0); P.velY = 0; P.grounded = true; P.hp = 1;
}
const mp = new Multiplayer({ scene, fx, cb: {
  log,
  onPeers: () => renderRoom(),
  // Someone hit me: lose hp; at zero, knocked out -> respawn near the middle with full hp.
  onHit: (dmg, by, kind, byId) => {
    const P = player;
    if (P.hp <= 0) return;
    P.hp = Math.max(P.hp - dmg, 0);
    P.shake = Math.max(P.shake, kind === 'laser' ? 0.12 : 0.3);
    if (kind !== 'laser') log(`HIT BY ${by.toUpperCase()}`, 'hit');
    if (P.hp <= 0) { log(`KNOCKED OUT BY ${by.toUpperCase()}`, 'hit'); mp.knockedOutBy(byId); fx.shockwave(P.pos); respawn(P); }
  },
  // Another player's ZA WARUDO: time stops for me too, and I can't move until it ends.
  onWarudo: (id, on, who) => {
    if (on && !timeStop.active) { timeStop.begin(id); log(`${(who ?? '').toUpperCase()}: ZA WARUDO!`, 'magic'); }
    else if (!on && timeStop.owner === id) timeStop.release(true);
  },
} });
function renderRoom() {
  const online = mp.state !== 'offline';
  $('#mpJoin').hidden = online; $('#mpIn').hidden = !online;
  $('#mpStatus').textContent = mp.state === 'joining' ? 'joining…' : online ? `${mp.list().length + 1} in room` : 'offline';
  if (!online) return;
  $('#mpRoom').textContent = mp.code;
  const rows = [`<div><i style="background:${mp.color ?? '#ff8a3d'}"></i>${escapeHtml(mp.name)} <span class="dim">(you)</span></div>`]
    .concat(mp.list().map((r) => `<div><i style="background:${r.color}"></i>${escapeHtml(r.name)} <span class="dim">${Math.round(r.hp * 100)} hp</span></div>`));
  if (!mp.list().length) rows.push('<div class="dim">Waiting for players: share the invite link</div>');
  $('#mpPlayers').innerHTML = rows.join('');
}
const escapeHtml = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const storedName = (() => { try { return localStorage.getItem('cc.name'); } catch { return null; } })();
$('#mpName').value = storedName || `Player ${Math.floor(100 + Math.random() * 900)}`;
async function joinRoom(code) {
  code = cleanCode(code);
  if (!code) { $('#mpCode').focus(); return; }
  const name = $('#mpName').value.trim() || 'Player';
  try { localStorage.setItem('cc.name', name); } catch { /* private mode */ }
  try {
    await mp.join(code, name);
    respawn(player);
    const u = new URL(location.href); u.searchParams.set('room', code); history.replaceState(null, '', u);
    log(`ROOM ${code}`, 'sys');
  } catch (e) { console.error(e); mp.leave(); log('COULD NOT JOIN (offline?)', 'sys'); }
  renderRoom();
}
$('#mpCreateBtn').addEventListener('click', () => joinRoom(newRoomCode()));
$('#mpJoinBtn').addEventListener('click', () => joinRoom($('#mpCode').value));
$('#mpCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom($('#mpCode').value); });
$('#mpLeave').addEventListener('click', () => {
  mp.leave(); const u = new URL(location.href); u.searchParams.delete('room'); history.replaceState(null, '', u); renderRoom();
});
$('#mpCopy').addEventListener('click', async () => {
  const u = new URL(location.href); u.search = ''; u.searchParams.set('room', mp.code);
  try { await navigator.clipboard.writeText(u.href); log('INVITE LINK COPIED', 'sys'); } catch { prompt('Invite link:', u.href); }
});
setInterval(() => { if (mp.online) renderRoom(); }, 1000); // hp in the player list
// Invite link: ?room=CODE joins straight away.
const inviteCode = cleanCode(new URLSearchParams(location.search).get('room'));
if (inviteCode) { $('#mpCode').value = inviteCode; joinRoom(inviteCode); }

const poseBook = new PoseBook();
const poseRows = {};
function renderPoseList() {
  const list = $('#poseList');
  list.innerHTML = '';
  for (const k in poseRows) delete poseRows[k];
  if (!poseBook.poses.length) { list.innerHTML = '<div class="dim">No poses yet. Click ◎ Capture pose.</div>'; return; }
  for (const p of poseBook.poses) {
    const row = document.createElement('div');
    row.className = 'pose-row';
    row.title = p.description || '';
    row.innerHTML = `<b></b><span class="why"></span><div class="meter"><i></i></div>`;
    row.querySelector('b').textContent = p.name + (poseEffects[p.id] ? '' : ' ·');
    list.append(row);
    poseRows[p.id] = { row, why: row.querySelector('.why'), bar: row.querySelector('i') };
  }
}
poseBook.load().then(renderPoseList);
let poseUiT = 0;
function updatePoseList(results, dt) {
  poseUiT += dt;
  if (poseUiT < 0.1) return;
  poseUiT = 0;
  for (const r of results) {
    const el = poseRows[r.id]; if (!el) continue;
    el.row.classList.toggle('on', r.active);
    // bar: full when every joint is within its tolerance, empty at twice the tolerance
    el.bar.style.width = `${Math.round(100 * Math.max(0, Math.min(1, 2 - r.ratio)))}%`;
    el.why.textContent = r.active ? 'ACTIVE' : r.worst;
  }
}
// Photo of what the tracker saw: camera frame + skeleton overlay.
function posePhoto() {
  if (!video.videoWidth) return Promise.resolve(null);
  const c = document.createElement('canvas');
  c.width = video.videoWidth; c.height = video.videoHeight;
  const g = c.getContext('2d');
  g.drawImage(video, 0, 0, c.width, c.height);
  if (overlay.width) g.drawImage(overlay, 0, 0, c.width, c.height);
  return new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
}
let capturing = false;
async function capturePose(name, description) {
  if (!tracker) { setStatus('Start the camera first', 'warn'); return; }
  if (calibrator.active) { log('FINISH CALIBRATING FIRST', 'sys'); return; } // both use the on-screen prompt
  capturing = true;
  $('#capturePoseBtn').disabled = true;
  const guide = $('#guide');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 5; i > 0; i--) {
    guide.innerHTML = `GET INTO YOUR POSE<div style="font-size:24px;color:#ff8a3d;margin-top:8px">${name.toUpperCase()} · ${i}</div>`;
    await wait(1000);
  }
  poseBook.startCapture();
  let photo = null;
  for (let i = 0; i < 20; i++) { // 2 s
    guide.innerHTML = `HOLD IT<div style="font-size:24px;color:#ff8a3d;margin-top:8px">${((20 - i) / 10).toFixed(1)}</div>`;
    if (i === 10) photo = await posePhoto();
    await wait(100);
  }
  guide.innerHTML = 'Saving…';
  const r = await poseBook.finishCapture({ name, description, source: $('#source').value, photo });
  guide.innerHTML = r.error ? r.error : !r.saved ? 'Pose works for now, but saving failed — only the local dev server (serve.py) can save'
    : `Saved pose "${r.pose.name}"` + (r.wobbly.length ? `<div style="font-size:18px;color:#ff8a3d;margin-top:8px">You moved a bit (${r.wobbly.join(', ')}) — hold still and capture again for a tighter match</div>` : '');
  log(r.error ? 'POSE NOT CAPTURED' : `POSE SAVED · ${r.pose.name.toUpperCase()}`, 'sys');
  renderPoseList();
  setTimeout(() => { guide.innerHTML = ''; }, r.wobbly?.length ? 5000 : 2500);
  $('#capturePoseBtn').disabled = false;
  capturing = false;
}
$('#capturePoseBtn').addEventListener('click', () => {
  $('#poseForm').hidden = false;
  $('#poseName').focus();
});
$('#poseCancel').addEventListener('click', () => { $('#poseForm').hidden = true; });
$('#poseForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('#poseName').value.trim();
  if (!name || capturing) return;
  $('#poseForm').hidden = true;
  capturePose(name, $('#poseDesc').value);
  $('#poseName').value = ''; $('#poseDesc').value = '';
});
// Experimental depth map (Depth Anything V2): loaded on first use.
let depthProbe = null;
async function setDepth(on) {
  if (!on) { if (depthProbe) depthProbe.state = 'paused'; return; }
  if (!depthProbe) { depthProbe = new DepthProbe(video); log('LOADING DEPTH MODEL…', 'sys'); await depthProbe.init(); log(depthProbe.state === 'on' ? 'DEPTH ON' : 'DEPTH FAILED', 'sys'); }
  else if (depthProbe.state === 'paused') depthProbe.state = 'on';
}
$('#optDepth').addEventListener('change', (e) => { if (cameraOn || !e.target.checked) setDepth(e.target.checked); });
window.__depth = () => depthProbe;
$('#optSmooth').addEventListener('input', (e) => {
  setSmoothing(parseFloat(e.target.value));
  $('#smoothVal').textContent = Math.round(smoothLevel * 100) + '%';
});
$('#recal').addEventListener('click', () => {
  if (!tracker) return;
  calibrator.start(); // guided: re-measures body proportions too (e.g. another person steps in)
  locomotion.reset(); // re-learn how you normally stand (hip angle)
});

// Research mode: on localhost (or with ?dev) the page also offers what needs this machine: the local
// pose server and open-body-tracker sources (research/server, research/models), the test recorders
// and the depth probe. The public site (GitHub Pages) shows only the in-browser MediaPipe sources.
const DEV = ['localhost', '127.0.0.1', '[::1]', ''].includes(location.hostname) || new URLSearchParams(location.search).has('dev');
if (!DEV) for (const id of ['#recordBtn', '#recordMoveBtn']) $(id).hidden = true;
if (!DEV) $('#optDepth').closest('label').hidden = true;
const SOURCE_IDS = Object.keys(SOURCES).filter((id) => DEV || SOURCES[id].kind === 'browser');

// Fill both source pickers (intro + camera card) from the registry.
for (const sel of [$('#model'), $('#source')]) {
  sel.innerHTML = SOURCE_IDS.map((id) => `<option value="${id}">${SOURCES[id].label}</option>`).join('');
  // Default: MediaPipe Full in the browser (no local server needed; runs in a worker). The
  // open-body-tracker sources are more accurate (~2x, teacher-scored) but need research/server/run.ps1.
  sel.value = 'mp-full';
}

let switching = 0;
async function selectSource(id, fallback = null) {
  const token = ++switching;
  tracker?.dispose();
  tracker = null;
  $('#source').value = id;
  $('#model').value = id;
  // Each model has its own biases: start a fresh calibration for it.
  gestures.base = null; gestures.autoCalibrated = false; gestures.stableSince = 0;
  const src = createSource(id, video);
  try {
    await src.init((t) => setStatus(t, 'warn'));
    if (token !== switching) { src.dispose(); return; }
    tracker = src;
    // Body smoothing per model family (bodysolver.js SOLVER_TUNING).
    Object.assign(bodySolver.P, SOLVER_TUNING[SOURCES[id].kind === 'browser' ? 'mediapipe' : 'obt']);
    bodySolver.reset();
    setStatus('Step back so your whole body is visible', 'warn');
    calibrator.start();
    locomotion.reset();
    log(SOURCES[id].label.toUpperCase(), 'sys');
  } catch (e) {
    console.error(e);
    if (token !== switching) return;
    src.dispose();
    const hint = SOURCES[id].kind === 'server' ? ' — start it with research/server/run.ps1' : '';
    if (fallback && fallback !== id) {
      log(`${SOURCES[id].label.toUpperCase()} UNAVAILABLE${hint.toUpperCase()} · USING ${SOURCES[fallback].label.toUpperCase()}`, 'sys');
      return selectSource(fallback);
    }
    setStatus('Pose source error: ' + (e.message || e) + hint, 'err');
  }
}
$('#source').addEventListener('change', (e) => selectSource(e.target.value));

async function start(withCamera) {
  $('#intro').classList.add('hidden');
  if (!withCamera) { setStatus('Keyboard only', 'warn'); $('#camCard').classList.add('nocam'); return; }
  try {
    setStatus('Starting camera…', 'warn');
    await startCamera(video);
    cameraOn = true;
    if (handMode() === 'mp') ensureBrowserHands();
    ensureBrowserFace();
    if ($('#optDepth').checked) setDepth(true); // on by default (loads in the background)
  } catch (e) {
    console.error(e);
    setStatus('Camera error: ' + (e.message || e), 'err');
    $('#camCard').classList.add('nocam');
    return;
  }
  await selectSource($('#model').value, 'mp-full');
}
$('#startCam').addEventListener('click', () => start(true));
$('#startKb').addEventListener('click', () => start(false));

// ---------- Depth overlay: thumbnail (bottom-left on screen; canvas is mirrored) + joint rings ----------
let depthCanvas = null;
function drawDepth(w, h) {
  const d = depthProbe;
  if (!d || d.state !== 'on' || !d.thumb) return;
  depthCanvas ??= document.createElement('canvas');
  if (depthCanvas.width !== d.thumb.width) { depthCanvas.width = d.thumb.width; depthCanvas.height = d.thumb.height; }
  depthCanvas.getContext('2d').putImageData(d.thumb, 0, 0);
  const tw = w * 0.3, th = tw * d.thumb.height / d.thumb.width;
  octx.globalAlpha = 0.9; octx.drawImage(depthCanvas, w - tw - 6, h - th - 6, tw, th); octx.globalAlpha = 1;
  // Ring per joint: outer = depth map, inner = MediaPipe. Orange = nearer than chest, blue = farther.
  const raw = tracker?.last?.raw, L = d.last;
  if (!raw || !L) return;
  const col = (v, s) => { const k = Math.max(-1, Math.min(1, v / s)); return k > 0 ? `rgba(255,138,61,${0.25 + 0.75 * k})` : `rgba(94,170,255,${0.25 - 0.75 * k})`; };
  for (const j of DEPTH_JOINTS) {
    if (L.rel[j] === undefined) continue;
    const p = raw.image[j], r = Math.max(6, w / 70);
    octx.lineWidth = Math.max(2, w / 300);
    octx.strokeStyle = col(L.rel[j], 0.15); octx.beginPath(); octx.arc(p.x * w, p.y * h, r * 1.6, 0, Math.PI * 2); octx.stroke();
    octx.strokeStyle = col(L.mpDz[j], 0.3); octx.beginPath(); octx.arc(p.x * w, p.y * h, r * 1.05, 0, Math.PI * 2); octx.stroke();
  }
}

// ---------- Pose overlay ----------
let overlayHead = null;
function drawOverlay(pose, hands) {
  const w = video.videoWidth || 640, h = video.videoHeight || 360;
  if (overlay.width !== w) { overlay.width = w; overlay.height = h; }
  octx.clearRect(0, 0, w, h);
  drawDepth(w, h);
  if (!$('#optSkel').checked) return;
  // Head: a line from the nose where the face points (green = face tracker).
  const nose = (pose?.raw ?? pose)?.image?.[0];
  if (overlayHead && nose) {
    const f = overlayHead.fwd, L = h * 0.12;
    octx.strokeStyle = 'rgba(162,255,92,0.95)'; octx.lineWidth = Math.max(2, w / 250);
    octx.beginPath(); octx.moveTo(nose.x * w, nose.y * h); octx.lineTo(nose.x * w + f.x * L, nose.y * h - f.y * L); octx.stroke();
  }
  // Hands: every finger joint.
  for (const side of ['left', 'right']) {
    const hd = hands?.[side];
    if (!hd || hd.stale) continue;
    octx.lineWidth = Math.max(1.5, w / 400);
    octx.strokeStyle = side === 'left' ? 'rgba(162,255,92,0.95)' : 'rgba(255,138,61,0.95)';
    for (const [a2, b2] of HAND_EDGES) {
      octx.beginPath();
      octx.moveTo(hd.image[a2].x * w, hd.image[a2].y * h);
      octx.lineTo(hd.image[b2].x * w, hd.image[b2].y * h);
      octx.stroke();
    }
    octx.fillStyle = '#fff';
    for (const i of [4, 8, 12, 16, 20]) { octx.beginPath(); octx.arc(hd.image[i].x * w, hd.image[i].y * h, octx.lineWidth * 1.4, 0, Math.PI * 2); octx.fill(); }
  }
  if (!pose) return;
  const p = pose.image;
  // InstantHMR: draw all 70 joints as small dots (fingers, toes, heels…).
  if (pose.extra?.img70) {
    octx.fillStyle = 'rgba(255,255,255,0.55)';
    for (const [x, y] of pose.extra.img70) { octx.beginPath(); octx.arc(x * w, y * h, Math.max(1.5, w / 500), 0, Math.PI * 2); octx.fill(); }
  }
  octx.lineWidth = Math.max(2, w / 260);
  octx.lineCap = 'round';
  octx.strokeStyle = 'rgba(94,232,255,0.9)';
  for (const [a, b] of BONES) {
    if (p[a].visibility < 0.4 || p[b].visibility < 0.4) continue;
    octx.beginPath();
    octx.moveTo(p[a].x * w, p[a].y * h);
    octx.lineTo(p[b].x * w, p[b].y * h);
    octx.stroke();
  }
  for (const i of [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]) {
    if (p[i].visibility < 0.4) continue;
    octx.fillStyle = i === 15 || i === 16 ? '#ff8a3d' : '#ffffff';
    octx.beginPath();
    octx.arc(p[i].x * w, p[i].y * h, octx.lineWidth * 1.6, 0, Math.PI * 2);
    octx.fill();
  }
  // Calibration baseline for hips (jump / crouch reference)
  if (gestures.base) {
    const y = gestures.base.shy * h;
    octx.setLineDash([8, 8]);
    octx.strokeStyle = 'rgba(255,138,61,0.6)';
    octx.lineWidth = 2;
    octx.beginPath(); octx.moveTo(0, y); octx.lineTo(w, y); octx.stroke();
    octx.setLineDash([]);
  }
}

// ---------- Compass ----------
const compass = $('#compass');
const marks = [];
const addMark = (deg, label, cls = '') => {
  const el = document.createElement('span');
  el.className = 'mark ' + cls;
  el.textContent = label;
  compass.appendChild(el);
  marks.push({ el, deg });
};
['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'].forEach((l, i) => addMark(i * 45, l, i % 2 ? 'minor' : 'major'));
for (let d = 0; d < 360; d += 15) if (d % 45) addMark(d, '|', 'tick');
const beaconMarks = beacons.map((b) => {
  const el = document.createElement('span');
  el.className = 'mark beacon';
  el.style.color = b.color;
  el.textContent = '◆';
  compass.appendChild(el);
  return el;
});
// Bearing: 0 = +Z ("north"), increases clockwise when turning right.
const bearingOf = (dx, dz) => ((-Math.atan2(dx, dz) * 180 / Math.PI) + 360) % 360;
function updateCompass(heading) {
  const W = compass.clientWidth, fov = 160, pxPerDeg = W / fov;
  const bearing = bearingOf(Math.sin(heading), Math.cos(heading));
  const place = (el, deg) => {
    let d = ((deg - bearing + 540) % 360) - 180;
    el.style.display = Math.abs(d) > fov / 2 ? 'none' : '';
    el.style.transform = `translateX(${W / 2 + d * pxPerDeg}px) translateX(-50%)`;
    el.style.opacity = 1 - Math.abs(d) / (fov / 2) * 0.7;
  };
  marks.forEach((m) => place(m.el, m.deg));
  beacons.forEach((b, i) => place(beaconMarks[i], bearingOf(b.pos.x - player.pos.x, b.pos.z - player.pos.z)));
}

// ---------- Main loop ----------
const clock = new THREE.Clock();
let fpsAcc = 0, fpsN = 0;
const prof = {}; // ms per frame spent in each stage (window.__prof, refreshed every 0.5 s)
const tmpA = new THREE.Vector3(), tmpB = new THREE.Vector3(), camTarget = new THREE.Vector3();
const DOWN = new THREE.Vector3(0, -1.2, 0), tmpC = new THREE.Vector3();
let worldT = 0; // world animation clock: stands still while time is stopped (the-warudo)
const prevActions = {};

function frame() {
  requestAnimationFrame(frame);
  const dt = Math.min(clock.getDelta(), 0.05);
  const t = clock.elapsedTime;

  // 1. Perception (each stage timed: the main thread is shared by models, physics and rendering)
  let tp = performance.now(); const lap = (k) => { const n = performance.now(); prof[k] = (prof[k] ?? 0) + n - tp; tp = n; };
  const pose = tracker ? tracker.detect() : null;
  lap('body');
  calibrator.update(tracker?.last?.raw ?? null);
  depthProbe?.tick(tracker?.last?.raw ?? null);
  lap('depth');
  let a = gestures.update(pose, pose?.dt ?? dt);
  // Avatar modes: 'play' (copies your body, camera behind, you move with keys / mouse / gamepad),
  // 'mirror' (copies your body, camera in front, flipped like a mirror: for judging the tracking),
  // 'game' (gestures drive a procedural character).
  const mode = avatarMode(), copyBody = mode !== 'game', mirror = mode === 'mirror';
  // When the avatar copies your body, your body IS the avatar: leaning must not also walk it around.
  // Combat gestures are off too (raised hands fired spells/shouts with flashes); keyboard still works.
  if (copyBody) {
    // (Gesture actions off; Play mode gets its movement from Locomotion below.)
    a.moveX = 0; a.moveY = 0; a.turn = 0; a.sprint = false; a.jump = a.attack = a.block = a.cast = a.shout = a.crouch = false; }
  let roomOffset = null;
  const heldRoot = (pose ?? lastAvatarPose)?.root;
  if (mirror && heldRoot) { // Play: your spot in the room is the joystick (src/locomotion.js) instead
    roomBase ??= { ...heldRoot };
    const c = (v) => THREE.MathUtils.clamp(v, -3, 3);
    // camera x = your left = avatar's left (+X); toward the camera = avatar's forward (+Z)
    roomOffset = { x: c(heldRoot.x - roomBase.x), z: c(-(heldRoot.z - roomBase.z)) };
  }
  const gestureAttack = a.attack;

  // Hands: dedicated browser tracker, or the body AI's own fingers (InstantHMR).
  const hm = handMode();
  const handsRaw = hm === 'mp' ? browserHands?.detect(pose) : hm === 'body' ? handsFromBody(pose) : null;
  lap('handsAI');
  const hands = hm === 'off' ? null : handState.update(handsRaw, dt, pose);
  // Head: only while fresh (face lost for > 0.3 s -> the avatar falls back to the body's head estimate).
  const headOn = $('#optHead').checked && browserFace;
  const faceHead = headOn ? browserFace.detect(pose) : null;
  const head = faceHead && performance.now() - faceHead.t < 300 ? faceHead : null;
  lap('head');
  overlayHead = head;
  const gl = hands?.left?.gesture ?? 'none', gr = hands?.right?.gesture ?? 'none';
  if (gr === 'pinch' && prevActions.gr !== 'pinch') log('INTERACT · PINCH', 'magic');
  if (gl !== prevActions.gl && gl !== 'none' && gl !== 'other') log('LEFT HAND ' + gl.toUpperCase().replace('_', ' '));
  if (gr !== prevActions.gr && gr !== 'none' && gr !== 'other' && gr !== 'pinch') log('RIGHT HAND ' + gr.toUpperCase().replace('_', ' '));
  prevActions.gl = gl; prevActions.gr = gr;
  for (const [id, g, hd] of [['#handL', gl, hands?.left], ['#handR', gr, hands?.right]]) {
    const el = $(id);
    el.textContent = `${HAND_ICON[g] ?? '·'} ${g.replace('_', ' ')}${hd?.stale ? ' (held)' : ''}`;
    el.classList.toggle('stale', !!hd?.stale);
  }
  if (mode === 'play') {
    // Your body is the controller: walk in place to move, turn your hips to steer, hop to jump.
    const m = locomotion.update(pose, pose?.dt ?? dt);
    a = { ...emptyActions(), moveY: m.moveY, turn: m.turn, sprint: m.sprint, jump: m.jump };
  } else a = keyboard.merge(a); // keyboard only outside Play mode (Mirror: test moves, Game: fallback)
  // Another player stopped time: you can't move, use powers, or even twitch until it ends.
  const frozenByOther = timeStop.frozen && timeStop.owner !== 'me';
  if (frozenByOther) { a = emptyActions(); player.vel.set(0, 0, 0); }
  const attackFromKeyboard = a.attack && !gestureAttack;
  window.__cc && (window.__cc.last = { a, pose });

  // 2. Game rules
  const P = player;
  P.heading -= a.turn * 2.2 * dt;
  const fwd = tmpA.set(Math.sin(P.heading), 0, Math.cos(P.heading));
  const right = tmpB.set(-Math.cos(P.heading), 0, Math.sin(P.heading));
  const canSprint = a.sprint && P.sp > 0.05 && !a.crouch;
  const flyBoost = powerState.flying && P.pos.y > 1 ? 2.2 : 1; // repulsor flight: faster than walking
  const maxSpeed = (a.crouch ? 1.8 : canSprint ? 7.5 : 3.6) * flyBoost;
  const blockSlow = a.block ? 0.5 : 1;
  const target = fwd.clone().multiplyScalar(a.moveY).addScaledVector(right, a.moveX);
  if (target.lengthSq() > 1) target.normalize();
  target.multiplyScalar(maxSpeed * blockSlow);
  const airGrip = powerState.flying ? 4 : 2;
  P.vel.x = THREE.MathUtils.damp(P.vel.x, target.x, P.grounded ? 10 : airGrip, dt);
  P.vel.z = THREE.MathUtils.damp(P.vel.z, target.z, P.grounded ? 10 : airGrip, dt);
  P.pos.addScaledVector(P.vel, dt);
  world.collide(P.pos);

  if (a.jump && P.grounded && P.sp > 0.1) { P.velY = 6.2; P.grounded = false; P.sp -= 0.1; fx.dust(P.pos, 6); log('JUMP'); }
  // Powers that lift you (flying-ironman ~3 m, the-warudo a little): rise to that height and hover;
  // when they end, gravity takes over again.
  const lift = powerState.flying ? 3 : powerState.warudoLift ? 0.45 : 0;
  if (lift > 0) P.grounded = false;
  if (!P.grounded) {
    if (lift > 0) {
      const want = THREE.MathUtils.clamp((lift - P.pos.y) * 2.5, -2, powerState.flying ? 2.2 : 0.8);
      P.velY = THREE.MathUtils.damp(P.velY, want, 5, dt);
    } else P.velY -= 18 * dt;
    P.pos.y += P.velY * dt;
    if (P.pos.y <= 0) {
      if (lift <= 0) { if (P.velY < -6) P.shake = Math.max(P.shake, 0.25); P.grounded = true; fx.dust(P.pos, 10); }
      P.pos.y = 0; P.velY = 0;
    }
  }

  const speed = Math.hypot(P.vel.x, P.vel.z);
  P.sp = THREE.MathUtils.clamp(P.sp + (canSprint && speed > 4 ? -0.18 : 0.12) * dt, 0, 1);

  if (a.cast && P.mp > 0.02) { P.castCharge = Math.min(P.castCharge + dt, 2); P.mp -= 0.08 * dt; }
  if (a.castRelease && P.castCharge > 0.15) {
    hero.orb.getWorldPosition(camTarget);
    const dir = fwd.clone().setY(0.02).normalize();
    fx.spell(camTarget, dir, P.castCharge);
    P.mp = Math.max(P.mp - 0.06, 0);
    log(P.castCharge > 1 ? 'SPELL · CHARGED' : 'SPELL', 'magic');
  }
  if (!a.cast) P.castCharge = 0;
  P.mp = Math.min(P.mp + 0.04 * dt, 1);

  if (a.attack) { log(attackFromKeyboard ? 'ATTACK' : 'ATTACK · SWING', 'hit'); P.sp = Math.max(P.sp - 0.05, 0); }
  if (a.shout) { fx.shockwave(P.pos); P.shake = 0.6; log('SHOUT', 'magic'); }
  if (a.crouch && !prevActions.crouch) log('SNEAK');
  if (a.block && !prevActions.block) log('BLOCK');

  // 3. Character + effects
  hero.root.position.copy(P.pos);
  hero.root.rotation.y = P.heading;
  // Local-space move intent drives the body lean (x = strafe, y = forward).
  // Tracking lost (out of frame, occluded): the avatar keeps its last pose instead of going limp.
  if (pose) lastAvatarPose = pose;
  const smooth = solveForAvatar(pose ?? lastAvatarPose, hands);
  if (!frozenByOther) hero.update(dt, {
    speed, moveY: a.moveY, grounded: P.grounded, crouch: a.crouch, block: a.block,
    cast: a.cast, castCharge: P.castCharge, attack: a.attack, shout: a.shout, attackFromKeyboard,
    pose: smooth.pose, hands: smooth.hands, head, mirror: copyBody, roomOffset, lean: { x: a.moveX * 0.6, y: a.moveY * 0.5 },
  });
  hero.root.updateMatrixWorld(true);
  // Powers: laser beams from both palms while the pose is held.
  const pw = hm !== 'off' && !frozenByOther ? powers.update(pose, hands, dt) : { laser: false };
  if (pw.laser && !prevActions.laser) { log('LASER', 'magic'); P.shake = Math.max(P.shake, 0.25); }
  prevActions.laser = pw.laser;
  for (const side of ['left', 'right']) {
    const r = pw.laser ? hero.palmRay(side) : null;
    fx.beam(side, r?.from, r?.dir, dt);
  }
  // Captured poses (pose book): coded effects, or a sparkle + log line until one is coded.
  const poseResults = frozenByOther ? [] : poseBook.update(pose, hands, dt);
  for (const r of poseResults) {
    const eff = poseEffects[r.id], ctx = { pose, hands, hero, fx, player: P, log };
    if (r.started) { if (eff?.start) eff.start(ctx); else { log(`POSE · ${r.name.toUpperCase()}`, 'magic'); fx.dust(P.pos, 18, 0xffd27a, 1.1); } }
    if (r.active) eff?.hold?.(ctx, dt);
    if (r.ended) eff?.end?.(ctx);
  }
  updatePoseList(poseResults, dt);
  // Repulsor flames: from each palm, pointing down past the hand; kick up dust under you.
  for (const side of ['left', 'right']) {
    const r = powerState.flying ? hero.palmRay(side, 90) : null;
    fx.thruster(side, r?.from, r && r.dir.add(DOWN).normalize(), dt);
  }
  if (powerState.flying && P.pos.y < 5 && Math.random() < 0.15) fx.dust(P.pos, 1, 0x9aa6b8, 0.1);
  // ZA WARUDO text over the head: pops in, holds, fades; lift ends when time starts again.
  if (powerState.warudoText) {
    const sp = powerState.warudoText, k = (powerState.warudoT += dt);
    hero.head.getWorldPosition(sp.position); sp.position.y += 0.75;
    sp.scale.copy(sp.userData.base).multiplyScalar(1 + 0.8 * Math.exp(-k * 12));
    sp.material.opacity = THREE.MathUtils.clamp((3 - k) / 0.6, 0, 1);
    if (k > 3) { fx.removeText(sp); powerState.warudoText = null; }
  }
  if (powerState.warudoLift && (!timeStop.active || timeStop.phase === 'resume')) powerState.warudoLift = false;
  // Multiplayer: draw the other players, check my bullets / lasers against them, send my state.
  if (timeStop.owner === 'me' && timeStop.phase === 'resume' && prevActions.tsPhase === 'stopped') mp.warudo(false);
  prevActions.tsPhase = timeStop.phase;
  mp.update(dt, { P, hero, flags: (pw.laser ? 1 : 0) | (powerState.flying ? 2 : 0),
    lasers: pw.laser ? [hero.palmRay('left'), hero.palmRay('right')] : [] });
  P.hp = Math.min(P.hp + 0.03 * dt, 1); // slow regeneration
  // Stopped time freezes projectiles, particles and the world's own animation (you still move).
  fx.timeScale = timeStop.frozen ? 0 : 1;
  fx.update(dt);
  if (!timeStop.frozen) worldT += dt;
  world.update(worldT, P.pos);

  // 4. Camera: third-person follow
  const f2 = new THREE.Vector3(Math.sin(P.heading), 0, Math.cos(P.heading));
  // Mirror mode: a closer, lower camera in front so the body is big enough to judge the tracking,
  // image flipped like the webcam preview (selfie view). Play mode: over-the-shoulder distance
  // behind, close enough to see the arms and hands copy you. Mouse drag tilts it (camPitch).
  const camD = mirror ? Math.min(P.camDist, 3.2) : copyBody ? Math.min(P.camDist, 4.2) : P.camDist;
  const camH = mirror ? 1.5 + camD * 0.12 : copyBody ? 1.55 + camD * (0.12 + P.camPitch) : 2.2 + camD * 0.22;
  const want = P.pos.clone().addScaledVector(f2, mirror ? camD : -camD).add(new THREE.Vector3(0, camH, 0));
  camera.position.x = THREE.MathUtils.damp(camera.position.x, want.x, 6, dt);
  camera.position.y = THREE.MathUtils.damp(camera.position.y, want.y, 6, dt);
  camera.position.z = THREE.MathUtils.damp(camera.position.z, want.z, 6, dt);
  camTarget.copy(P.pos).add(new THREE.Vector3(0, mirror ? 1.15 : copyBody ? 1.25 : 1.4, 0)).addScaledVector(f2, mirror ? 0 : copyBody ? 1 : 2);
  renderer.domElement.style.transform = mirror ? 'scaleX(-1)' : '';
  world.clipCamera(P.pos.clone().add(new THREE.Vector3(0, 1.6, 0)), camera.position);
  P.shake = Math.max(P.shake - dt, 0);
  if (P.shake > 0) camera.position.add(new THREE.Vector3((Math.random() - 0.5), (Math.random() - 0.5), 0).multiplyScalar(P.shake * 0.4));
  camera.lookAt(camTarget);

  lap('logic');
  if (timeStop.active) {
    camera.updateMatrixWorld();
    const centre = timeStop.owner === 'me' ? P.pos : mp.positionOf(timeStop.owner) ?? P.pos;
    const c = tmpC.copy(centre).setY(centre.y + 1.2).project(camera);
    timeStop.update(dt, new THREE.Vector2(c.x * 0.5 + 0.5, c.y * 0.5 + 0.5), camera.aspect);
  }
  composer.render();
  lap('render');

  // 5. HUD
  drawOverlay(pose, hands);
  updateCompass(P.heading);
  updateBus(a, t);
  updateHud(P, pose);
  lap('hud');
  if (tracker && calibrator.active) setStatus(`Calibrating: ${calibrator.step}`, 'warn');
  else if (tracker && gestures.calibrating) setStatus(`Calibrating… ${Math.round(gestures.calibProgress * 100)}%`, 'warn');
  else if (tracker && !pose) setStatus('No body detected — step into frame', 'warn');
  else if (tracker && pose && gestures.base) setStatus('Tracking', 'ok');

  fpsAcc += dt; fpsN++;
  if (fpsAcc > 0.5) {
    window.__prof = Object.fromEntries(Object.entries(prof).map(([k, v]) => [k, +(v / fpsN).toFixed(1)]));
    for (const k in prof) prof[k] = 0;
    $('#fps').textContent = Math.round(fpsN / fpsAcc);
    $('#infer').textContent = tracker ? tracker.statsText : '—';
    $('#srcStats').textContent = (tracker ? tracker.statsText : '') + (browserHands && handMode() === 'mp' ? ` · hands ${browserHands.ms.toFixed(1)} ms, crop hit ${browserHands.stats.roi ? Math.round(100 * browserHands.stats.roiHit / browserHands.stats.roi) : 0}%` : '') + (browserFace && $('#optHead').checked ? ` · head ${browserFace.ms.toFixed(1)} ms, found ${browserFace.stats.runs ? Math.round(100 * browserFace.stats.hits / browserFace.stats.runs) : 0}%` : '') + (depthProbe?.state && depthProbe.state !== 'paused' ? ` · ${depthProbe.statsText}` : '');
    fpsAcc = 0; fpsN = 0;
  }
  prevActions.crouch = a.crouch; prevActions.block = a.block;
}

function updateBus(a, t) {
  const now = performance.now();
  const setAxis = (k, v) => {
    const el = axes[k];
    el.style.left = v < 0 ? `${50 + v * 50}%` : '50%';
    el.style.width = `${Math.abs(v) * 50}%`;
  };
  setAxis('moveX', a.moveX); setAxis('moveY', a.moveY); setAxis('turn', a.turn);
  const held = { sprint: a.sprint, crouch: a.crouch, block: a.block, cast: a.cast };
  const pulse = { jump: a.jump, attack: a.attack, shout: a.shout };
  for (const [k, p] of Object.entries(pills)) {
    if (pulse[k]) p.until = now + 300;
    p.el.classList.toggle('on', !!held[k] || now < p.until);
  }
  const m = gestures.meters;
  const fmt = (v, d = 2) => (v === undefined ? '—' : v.toFixed(d));
  meterEls.lean.textContent = fmt(m.lean, 1) + '°';
  meterEls.side.textContent = fmt(m.side, 1) + '°';
  meterEls.twist.textContent = fmt(m.twist);
  meterEls.cadence.textContent = fmt(m.cadence, 1);
  meterEls.hip.textContent = fmt(m.hip, 1);
  meterEls.swing.textContent = fmt(m.swing, 1);
  meterEls.reach.textContent = fmt(m.reach);
}

function updateHud(P) {
  $('#hp').style.width = `${P.hp * 100}%`;
  $('#mp').style.width = `${P.mp * 100}%`;
  $('#sp').style.width = `${P.sp * 100}%`;
  $('#pos').textContent = `${P.pos.x.toFixed(1)}, ${P.pos.z.toFixed(1)}`;
  $('#hdg').textContent = Math.round(bearingOf(Math.sin(P.heading), Math.cos(P.heading))) + '°';
}

camera.position.set(0, 4, -11);
// Debug handle for live tuning from the devtools console.
window.__cc = { gestures, player, hero, selectSource, handState, bodySolver, powers, locomotion, poseBook, poseEffects, timeStop, powerState, mp, fx, get tracker() { return tracker; } };
frame();
