// Guided test-session recorder. Saves every raw (unfiltered) frame of body + hands with a label
// of what the user was asked to do, to research/recordings/<name>.json, for the offline replay bench
// (research/tools/bench.mjs). Each phase has a 1.5 s "get into position" lead-in that's labelled 'move'.

export const SESSION = [
  ['still', 'STAND STILL, arms relaxed', 5],
  ['arms-fast', 'SWING YOUR ARMS FAST (big circles, punches)', 7],
  ['arms-slow', 'MOVE YOUR ARMS SLOWLY (like tai chi)', 6],
  ['reach', 'REACH both hands TOWARD THE CAMERA, pull them back to your chest, repeat', 6],
  ['turn-side', 'TURN SIDEWAYS: left profile, then right profile', 7],
  ['turn-back', 'TURN YOUR BACK to the camera, then face it again', 7],
  ['squat', 'SQUAT down and up twice', 6],
  ['legs-hidden', 'STEP CLOSER so your legs leave the frame, then squat a bit', 8],
  ['step', 'STEP BACK, then walk around a little (left / right)', 7],
  ['hands', 'HANDS: open, fist, hide them behind you, show them again', 8],
  ['still-end', 'STAND STILL', 4],
];

// Movement test (Play mode locomotion, research/tools/locobench.mjs): the march / steer phases should move
// the avatar, the others must not.
export const MOVE_SESSION = [
  ['still', 'STAND ON YOUR SPOT, arms relaxed', 5],
  ['arms-play', 'STAY ON YOUR SPOT, move your arms around (grab, point, wave)', 7],
  ['step-fwd', 'ONE STEP FORWARD, wait, then back to your spot', 6],
  ['step-fwd-big', 'TWO STEPS FORWARD, wait, then back to your spot', 7],
  ['step-back', 'ONE STEP BACK, wait, then back to your spot', 6],
  ['step-left', 'ONE STEP TO YOUR LEFT, wait, then back to your spot', 6],
  ['step-right', 'ONE STEP TO YOUR RIGHT, wait, then back to your spot', 6],
  ['look-around', 'ON YOUR SPOT: look and turn left and right', 6],
  ['jog', 'JOG IN PLACE, knees high', 6],
  ['squat', 'SQUAT down and up twice', 6],
  ['hop', 'HOP twice', 5],
  ['still-end', 'STAND STILL', 4],
];

const plain = (arr, vis = true) => arr.map((p) => (vis ? [p.x, p.y, p.z ?? 0, p.visibility ?? 1] : [p.x, p.y, p.z ?? 0]));

export async function recordSession({ getSource, getHandsRaw, getDepth = () => null, overlay, sourceId, video = null, session = SESSION }) {
  const frames = [];
  let phase = 'move', lastPose = null, lastHands = null, lastDepth = null;
  let running = true;
  // Capture loop: one entry per new camera frame (body) or new hand result.
  const capture = () => {
    if (!running) return;
    const p = getSource()?.last?.raw;
    const h = getHandsRaw();
    const d = getDepth();
    if ((p && p !== lastPose) || (h && h !== lastHands) || (d && d !== lastDepth)) {
      frames.push({
        t: performance.now(), phase,
        pose: p && p !== lastPose ? { image: plain(p.image), world: plain(p.world), root: p.root ?? null, t: p.t, vt: p.vt ?? null } : null,
        // depth: per-joint disparity offset vs the chest (+ = nearer), for the pose frame at time d.t
        depth: d && d !== lastDepth ? { t: d.t, torso: d.torso, rel: d.rel } : null,
        hands: h && h !== lastHands ? Object.fromEntries(Object.entries(h).map(([k, v]) => [k, v && { world: plain(v.world, false), image: plain(v.image, false), ...(v.label ? { label: v.label, score: v.score } : {}) }])) : null,
      });
      lastPose = p; lastHands = h; lastDepth = d;
    }
    requestAnimationFrame(capture);
  };
  requestAnimationFrame(capture);

  // Webcam video, for the replay viewer and for offline "teacher" models (ground truth).
  // vt0 = video.currentTime when recording started: webm time = pose vt - vt0.
  let rec = null, chunks = [], vt0 = null, videoMime = null;
  const stream = video?.srcObject;
  if (stream && window.MediaRecorder) {
    videoMime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
    try {
      rec = new MediaRecorder(stream, { mimeType: videoMime, videoBitsPerSecond: 6e6 });
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.onstart = () => { vt0 = video.currentTime; };
      rec.start(1000);
    } catch (e) { console.warn('video recording unavailable', e); rec = null; }
  }

  for (const [id, label, sec] of session) {
    const lead = performance.now() + 1500, end = lead + sec * 1000;
    while (performance.now() < end) {
      phase = performance.now() < lead ? 'move' : id;
      const left = Math.ceil((end - performance.now()) / 1000);
      overlay.innerHTML = `${label}<div style="font-size:24px;color:#ff8a3d;margin-top:8px">${phase === 'move' ? 'get ready…' : left}</div>`;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  running = false;
  overlay.innerHTML = 'Saving…';
  let videoBlob = null;
  if (rec) { await new Promise((r) => { rec.onstop = r; rec.stop(); }); videoBlob = new Blob(chunks, { type: 'video/webm' }); }
  const name = `session-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  const videoName = videoBlob ? name.replace(/\.json$/, '.webm') : null;
  const body = JSON.stringify({ source: sourceId, created: new Date().toISOString(), video: videoName, vt0,
    videoSize: video ? [video.videoWidth, video.videoHeight] : null, frames });
  // Keep the session in the page so a failed upload never loses it: window.__lastRecording.save()
  const save = async () => {
    try {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 60000);
      if (videoBlob && !(await fetch(`research/recordings/${videoName}`, { method: 'POST', body: videoBlob, signal: ctrl.signal })).ok) return false;
      return (await fetch(`research/recordings/${name}`, { method: 'POST', body, signal: ctrl.signal })).ok;
    } catch { return false; }
  };
  window.__lastRecording = { name, body, save };
  const res = { ok: await save() };
  overlay.innerHTML = res.ok ? `Saved ${frames.length} frames` : 'Save failed — data kept in the page, retry with __lastRecording.save()';
  setTimeout(() => { overlay.innerHTML = ''; }, 2500);
  return { name, frames: frames.length, ok: res.ok };
}
