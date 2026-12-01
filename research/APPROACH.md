# Camera Controls — Body-to-Game Input

> **Paths (2026-12-01 reorganisation):** research files moved under `research/`: `tools/` → `research/tools/`, `server/` → `research/server/`, `recordings/` → `research/recordings/`, `models/` → `research/models/`, `replay.html` → `research/`; the dev server is `serve.py` at the root. Older entries below use the old paths.

Goal: play Skyrim (and later other games) by moving in front of a plain webcam.

## The pipeline

```
Webcam ──► Pose AI ──► Smoothing ──► Gesture layer ──► Action bus ──► Output bridge ──► Game
 30-60fps   33 joints    One-Euro     lean / march /     {moveX,       virtual Xbox pad   Skyrim
            (2D + 3D)    filter       swing / crouch     moveY, turn,  (ViGEm) or keys    (any game)
                                                         attack ...}
```

Each stage is swappable. The web prototype covers everything up to the **action bus**
and replaces "the game" with a Three.js sandbox, so we can tune gestures before touching Skyrim.

## 1. Pose estimation: which AI

| Option | Output | Runs in | Notes |
|---|---|---|---|
| **MediaPipe Pose Landmarker** (Google, `@mediapipe/tasks-vision` 1.2.x, Nov 2026) | 33 joints, 2D + metric 3D "world" coords | Browser (WASM + GPU), Python, native | **Chosen for the prototype.** Single person, ~30-60 fps on a laptop, Apache-2.0, 3D out of the box. |
| **RTMW3D / RTMPose** (OpenMMLab) | Whole-body 3D (body + hands + face) | ONNX Runtime Web (WebGPU), Python | Better accuracy and hand detail. Heavier. Good upgrade path if we need finger gestures. |
| **MoveNet** (TF.js) | 17 joints, 2D only | Browser | Very fast, but no depth, so no "lean forward" or torso turn. |
| **YOLO-pose (v11 / 26)** | 2D, multi-person | Python / GPU | Great for multi-player, 2D only. |
| **MediaPipe Holistic / Hand Landmarker** | + 21 joints per hand | Browser | Add later for hand signs (e.g. a fist to equip, open palm to cast). |

Why not a big multimodal LLM? Vision-language models (Gemini, GPT, Claude) can describe a pose,
but at ~1 call per second with 0.5-2 s latency. Games need < 100 ms. LLMs fit better as an
**offline helper**: auto-generating gesture-to-action configs per game, or naming a custom gesture
you record.

## 2. Turning joints into intents (gesture layer)

Mostly hand-written rules on top of the joints, relative to a **calibration pose** (stand still 2 s):

| Body | Detection | Game action |
|---|---|---|
| Lean torso forward / back | shoulder-centre depth vs hips (3D) | Walk forward / back (analog) |
| Lean sideways | shoulder-centre x vs hips | Strafe (analog) |
| Twist shoulders | depth difference between left/right shoulder | Turn camera (analog) |
| March in place | alternating knee lifts → cadence | Run forward (speed = cadence) |
| Quick hop | hips rise > 18% of torso length | Jump |
| Squat | hips drop > 25% of torso length | Sneak toggle |
| Fast right-wrist swing | wrist speed (torso lengths / s) | Attack (right hand) |
| Left arm pointed forward | straight arm, wrist ahead of shoulder | Cast spell (left hand) |
| Forearms crossed in front of face | both wrists near nose | Block |
| Both hands above head | wrists above nose | Shout |

Later: a small learned classifier (kNN or a tiny 1D-CNN over 1 s of joints) trained on your own
recordings handles fuzzier gestures (a bow draw, a shield bash). This can also run in the browser.

## 3. Getting actions into Skyrim

Skyrim SE/AE accepts a gamepad, so the most robust output is a **virtual Xbox 360 controller**:

- **Bridge app** (Python, ~100 lines): `websockets` server + [`vgamepad`](https://github.com/yannbouteiller/vgamepad)
  (wraps the ViGEmBus driver). The browser page sends the action bus as JSON over
  `ws://localhost:8765` at 60 Hz; the bridge maps it to left stick (move), right stick (look),
  triggers (attack / cast), buttons (jump, sneak, shout).
- Analog sticks give smooth, proportional walking and turning, much better than spamming WASD.
- Fallback: keyboard and mouse injection (`pydirectinput`, `SendInput`) for games without pad support.
- The browser tab must stay alive in the background (or later move pose inference into the
  Python bridge with the MediaPipe Python package, then drop the browser entirely).

Per-game profiles (`skyrim.json`, `eldenring.json`...) just remap the action bus to pad inputs.

## 4. Roadmap

1. **Now:** web prototype: pose → gestures → avatar in a sandbox map. Tune thresholds.
2. Python bridge + ViGEm → walk around in Skyrim.
3. Gesture profile editor + recording your own gestures (kNN classifier).
4. Hands (Holistic) for finer actions, then per-game profiles.

## Known challenges

- **Latency budget:** camera (~33 ms) + inference (~15-25 ms) + filter. Keep it < 100 ms.
- **Space:** a full body in frame needs ~2.5 m from the camera. An upper-body-only mode
  (lean + arms only) is useful for a desk setup.
- **Fatigue:** analog lean for walking is less tiring than marching in place. Both are offered.
- **Turning while facing a screen:** twisting the torso works, but you can't do a 180°.
  Use rate-based turning (twist = rotation speed), not absolute angle.

## Running the prototype

The camera needs `localhost` or HTTPS, so serve the folder:

```
python -m http.server 5173
```

Then open http://localhost:5173, click **Enable camera**, and stand back until your whole body is
in frame. Calibration runs automatically after ~1.5 s (stand still). If an axis feels backwards
(e.g. the strafe direction), tick the matching **invert** box in Tuning.

## Tuning notes (from live recordings, 2026-11-30)

Measured with a webcam ~2 m away, upper body to knees in frame:

- **MediaPipe depth (z) drifts** as you move around the room, so the neutral pose can't be a fixed
  snapshot. Every neutral value is an adaptive baseline: it catches up in ~2.5 s inside the dead
  zone and ~25 s outside it, so a held lean keeps working while slow drift is absorbed.
- **Lean forward** = spine angle in world coordinates, +6° dead zone, full speed at +15°.
  Sideways lean leaks into this angle (−11° for a 7° side lean), so the dead zone widens with tilt.
- **Lean back is invisible in depth.** It's detected as the upper body shrinking in the image
  (shoulder width −8% to −18%). Taking a step back does the same; a new standing distance
  becomes neutral after ~6 s.
- **Side lean** = shoulders-vs-hips angle in the image (±7–10° when leaning). Very clean.
- **Twist** = left/right shoulder depth difference (±0.7 when twisting). Gated against strafe.
- **March:** knees are often at the frame's edge, so marching is also detected from the hips
  bouncing (≥ 3 reversals of ≥ 0.035 torso-lengths in 1.5 s).
- **Hop** = hips and shoulders both moving up at > 1.4–1.5 torso-lengths/s. **Squat** = shoulders
  drop > 0.35 torso lengths.
- **Slash** = right wrist moving > 3 torso-lengths/s relative to the shoulder (5–6.6 measured),
  with the left wrist slower. 650 ms cooldown, because a slash is wind-up + strike.
- To re-tune: `window.__cc.gestures.T` holds all thresholds live in the devtools console.

## Detailed skeleton & hands (2026-11-30)

- **Body AI options** (webcam panel): MediaPipe Lite/Full/Heavy in the browser (33 joints, ~45 fps),
  or the local pose server (`server/run.ps1`) running MediaPipe or **InstantHMR** (70 joints incl.
  fingers, toes, heels, plus your position in the room; ~16–21 fps on an RTX 4070 with onnxruntime 1.23).
- **Hands** (separate picker): **MediaPipe Hands** in the browser (21 joints per hand at full camera
  resolution) or the body AI's own fingers. Measured with a guided test: MediaPipe Hands recognised open hand,
  fist, point, victory and OK sign (pinch) 100% of the time on both hands, and thumbs up 100% (right) /
  30% (left). InstantHMR's fingers were almost always "open", too coarse for gestures.
- Hand gestures drive: OK sign (pinch) = interact; open right hand puts the sword away, fist draws it.
  The avatar has articulated hands (15 finger joints each) and ankle-pivot feet.
- **Known limit:** InstantHMR + browser MediaPipe Hands together drop to ~8 fps (the browser's GPU work slows
  the server pipeline). Best smooth combo today: MediaPipe Full body + MediaPipe Hands, both in the browser.
- Frames go to the server as raw RGB: the browser JPEG encoder stalled ~1 s per frame while MediaPipe used the GPU.

## Avatar body solver & replay bench (2026-11-30)

- `src/bodysolver.js` sits between the AI and the avatar (gestures keep their own filtering):
  - **Filtering:** one filter, plus extrapolation between camera frames for fast motion.
  - **Physics:** fixed bone lengths, knee hinge, impossible-jump rejection, left/right swap fix.
  - **Hidden limbs:** held relative to the torso, easing to rest after 1.2 s.
  - **Feet:** locked to the ground when still; leg IK with planted feet and auto-steps when the legs are out of frame.
- **Recording:** the **● Record test** button records a guided 70 s session to `recordings/` (raw frames).
- **Scoring:** `node tools/bench.mjs` scores pipelines on every recording (jitter when truly still, delay,
  snap-back glitches, foot sliding, leg wobble). `node tools/diag.mjs <rec>` breaks it down per bone and phase.
- Results on the 2026-11-30 session, old pipeline → solver:
  - delay 133 → 33 ms
  - foot slide 9.6 → 0.5 cm/s
  - leg wobble with legs hidden 10.8 → 6.0 cm
  - jitter 5.3 → 6.5 °/s
- Lesson from the bench: look-ahead prediction overshoots at the end of fast swings, causing more spikes and jitter than it saves, so it defaults to 0 (Prediction slider).
- In that session the feet were never in frame, so the legs ran on IK the whole time.
- Hands: held hands follow the forearm; re-detection needs 3 frames near the body's wrist; the hand filter is more responsive.

## Depth map experiment (src/depth.js)
Tick **depth** in the camera card: Depth Anything V2 Small (transformers.js 3.8.1, WebGPU fp16, ~50 MB
download once) runs on a 252×182 copy of the webcam at up to 10 Hz (~20–35 ms per run after warm-up).
It outputs relative disparity, so each joint is compared to the chest: rings on the overlay show
nearer (orange) / farther (blue) than the chest — outer ring = depth map, inner ring = MediaPipe z.
Stats line: `arms agree X%` = sign agreement on elbows/wrists that MediaPipe puts > 12 cm in front of
or behind the chest, `r` = correlation. Recordings now also store these depth samples per frame.
Not yet fed into the solver: first check on a live session whether it's right more often than MediaPipe.

## Smoothness + hand loss (tools/trackdiag.mjs, tools/rawspikes.mjs)
- `trackdiag` replays a session at 60 Hz through the solver + HandState: pops (snaps), stair-stepping,
  % of time each hand is lost and why. On the 2026-11-30 session the camera ran at ~36 fps and raw
  MediaPipe had almost no one-frame spikes (rawspikes): the "teleporting" was the avatar jumping once
  per camera frame during fast moves.
- Fix: **Motion blending** (solver `interp`, default 45 ms): render 45 ms in the past, interpolating
  between filtered camera frames. Snaps 85 → ~45/min overall (fast arms 400 → ~45),
  glitches 2.2 → 0/min, cost ≈ +30 ms delay (lag 33 → 67 ms). Slider in Tuning; 0 = old behaviour.
- Hands were lost mostly because MediaPipe Hands never detected them (raw L present 59% of frames):
  its palm detector sees the whole frame at 192 px. BrowserHands now crops a square around each body
  wrist (along the forearm), upscales to 256 px and runs a single-hand tracker per side; full frame only
  as fallback. "crop hit %" in the camera card. Cost ~10 ms vs ~6 ms. Needs a live check.

## Verdict on depth + fixes from session 2026-11-30T14-11 (tools/depthcheck.mjs)
- Reference for "hand in front of / behind the chest": the hand's apparent size vs the shoulder width
  (nearer looks bigger), independent of both estimators. In the guided "reach" phase:
  depth map right 85% of clear frames, MediaPipe 100%; "hands" phase: depth 10%, MediaPipe 99%.
  The depth map (Depth Anything V2 Small, 252 px) barely separates the body from the room at 2-3 m.
  -> depth is off by default (still a checkbox); it isn't fed into the solver.
- Hands: the mirror-depth fix judged fingers only and flipped hands that point at the camera, which
  the wrist-range check then rejected. Both hypotheses are now scored on both rules.
  Wrist rejects 346 -> 33 on this session; right hand lost in arms-slow 31% -> 10%.
- Knee hinge correction is now continuous (no 8 cm jump at the threshold).
- Fixed a crash in motion blending when a joint was missing from an older frame.
- Mirror mode: head eased + bounded by the shoulder line (ears hidden by hair made it flip), combat
  gestures off (raised hands fired spell flashes), closer/lower follow camera.

## Body proportions locked + arm IK (solver: lockLengths, fixTorso, armIK)
- Bone lengths, shoulder width and torso sides are measured once from confident front-facing
  frames (both joints > 0.8 confidence, shoulders square to the camera; median of 45) and then
  locked. Recalibrate re-measures (e.g. another person).
- Shoulders: fixed width. A shoulder that's hidden or gives an impossible width is inferred from the
  visible one + the chest's last known orientation relative to the pelvis; switches blend ~150 ms.
- Arms: two-bone IK shoulder -> wrist. The tracked elbow only picks the swing around the
  shoulder-wrist line, weighted by trust (confidence x length consistency x how bent the arm is);
  otherwise the last trusted swing easing to elbows out/down/back. The shoulder-wrist distance is
  eased for small wobbles (near full extension, depth noise would swing the elbow bend). Wrist
  hidden <-> seen switches blend.
- Hip width is NOT enforced (fixHips off): when turning away MediaPipe squeezes the hips together
  and stretching that noisy direction to full width swung the legs (turn-back snaps 120 -> 250).
- Crouch estimate uses the locked torso length (was per-frame).
- Bench (both sessions, 45 ms blending): snaps/min 27 -> 20 and 38 -> 34 (turn-side 17 -> 8.5,
  turn-back 120 -> 77 on the 14-11 session), glitches 1.4 -> 0.7, jitter unchanged, wrist accuracy
  same or better; the elbow now differs more from MediaPipe's raw elbow (2.7 -> 4.1 cm) by design.

## Head tracking (src/face.js)
MediaPipe Face Landmarker on a 256 px crop around the head (placed from the body pose: nose +
shoulder width); the full-frame face detector misses faces at 2-3 m. Its facial transformation
matrix gives the head rotation in camera space, which is the avatar's root space in mirror mode,
so the neck is oriented from its columns (eased a little). Face lost > 0.3 s -> back to the
ear/shoulder estimate. "head" checkbox in the camera card; stats show ms and found %.
Checked on 3 webcam frames from a screen recording: full frame found 0/3 faces, the crop 3/3.

## Phone in hand (src/objects.js, since removed)
> **Note (2026-12-01):** `src/objects.js` and the phone feature are no longer in the code; this
> section is kept as history.

MediaPipe Object Detector (EfficientDet-Lite0, COCO "cell phone") on a 320 px crop around each hand
(2.4x the tracked hand's size, or around the body wrist), 5 runs/s alternating hands. Hysteresis:
shown after 2 detections in a row, hidden after 4 misses. The avatar's hand gets a phone (back on the
palm, glowing screen facing out), popping in/out with a quick scale. Box drawn on the camera view
(dashed = seen once, solid = shown). ~20 ms per run in the built-in browser (synchronous): lower
maxHz if it causes stutter. Detection accuracy not yet checked on a real phone.

## Guided calibration (src/calibration.js)
Runs when a pose source starts and on Recalibrate; prompts are shown big on the game view.
1. STEP BACK: head, shoulders and hips visible (0.6 s); legs optional.
2. STAND STRAIGHT, arms relaxed, facing the camera, still (1.5 s hold) -> gesture baseline
   (the gesture engine's own auto-calibration is disabled) + torso lengths, leg lengths only if
   the legs were clearly seen (else the solver keeps measuring them automatically).
3. T-POSE, arms straight at shoulder height (1.5 s hold) -> arm lengths + shoulder width.
Each step only counts while the pose is held (still = joints moved < 4 cm, wrists < 6 cm, in 0.5 s);
leaving the pose restarts its progress bar. The lengths are set and locked in the solver
(setProportions). Tested with synthetic poses: wrong pose doesn't advance, lengths exact.

## Replay viewer (research/replay.html, research/replay.js)
http://localhost:5173/research/replay.html — plays a recording through 1-4 pipelines side by side with the
real avatar (front view, not mirrored), raw MediaPipe as white ghost lines, a timeline with the test
phases, wrist speed per panel and snap ticks, per-panel snaps/min. Space play/pause, ←/→ frame
(Shift = 0.5 s), drag the timeline to scrub, speed 0.1-1x. "Copy link" gives
research/replay.html?rec=<file>&p=solver,raw&t=42.5 to share an exact moment + setup. Pipelines: current
solver, before arm IK / locked lengths, without motion blending, before the solver (2 filters), raw.
Hands are not replayed yet (relaxed).

## Ground truth pipeline (teacher) — 2026-11-30
- Test sessions now also save the webcam video (recordings/<session>.webm, MediaRecorder VP9 ~6 Mbps,
  remuxed by tools/serve.py with ffmpeg for a seek index). Each pose frame stores `vt` (video time of
  its frame), the session stores `vt0`: webm time = vt - vt0. The replay viewer shows the video.
- server/teacher.py: InstantHMR medium fit2 (EMDB-1 PA-MPJPE 44.4 mm vs MediaPipe ~100 mm class) on
  every frame (~22 fps on this GPU), zero-phase Butterworth smoothing (6 Hz body, 9 Hz hands) ->
  recordings/<session>.teacher.json. Replay viewer has a "Teacher (reference)" panel.
- tools/gt.mjs scores pipelines against it at 60 Hz render ticks (latency counts): limb angle
  error (main metric: the avatar aims segments along directions), arm-only, MPJPE, PA-MPJPE. Only
  limbs the camera saw (raw visibility > 0.3) are scored. Sanity check: raw vs itself ≈ 1°, 5 mm.
- tools/tune.mjs: coordinate-descent tuning of solver params on one session, checked on held-out ones.
- Candidate to evaluate: open-body-tracker (Apache-2.0, DINOv2 student of SAM 3D Body, WebGPU demo,
  self-reported PA-MPJPE ~50 mm vs MediaPipe ~103 mm on Harmony4D).
- open-body-tracker downloaded (models/obt: yolox_nano, obt-body-v0.5.0-small-fp16, obt-body-v0.4.0-fp16;
  SHA-256 checked; code in server/vendor/open-body-tracker). ~11 ms/frame on the GPU via onnxruntime
  CUDA (import torch first: it provides the cuBLAS DLLs). Live: pose server backend "obt", page
  sources "open-body-tracker v0.5 small / v0.4 base · server". Offline: server/obt_offline.py writes
  <session>.obt-<model>.json (same pose-frame timing as the MediaPipe recording) for tools/gt.mjs.
  Score 3..8 (max logit) -> visibility 0..1. Server sources now pass per-joint visibility to world.
- One command for a new session: bash tools/evaluate.sh recordings/<session>.json

## Results vs the teacher (sessions 2026-11-30T15-31 and 15-28, 2026-11-30)
Limb angle error (°, lower = better; session 15-28 only its clean first half: you left the test after ~40 s):
| pipeline | 15-31 | 15-28 (held out) |
|---|---|---|
| MediaPipe raw | 13.4 | 16.8 |
| MediaPipe + old solver | 16.2 | 17.5 |
| MediaPipe + tuned solver | 12.5 | 16.5 |
| open-body-tracker v0.4 raw | 5.6 | 13.9 |
| open-body-tracker v0.4 + tuned solver | ~6 | 13.0 |
Findings: (1) obt is ~2x more accurate than MediaPipe (caveat: obt and the teacher both learned from
SAM 3D Body). (2) The old solver *lowered* accuracy: leg IK/foot lock replaced visible knees (webcam
cuts at the shins) — now legs are judged by the knee (legByKnee, legOn 0.3), footLock off;
arm IK and torso-width fixing cost accuracy -> off by default (kept as options); 45 ms blending
cost accuracy -> 15 ms. Tuned (tools/tune.mjs) on 15-31, checked on 15-28: MediaPipe-tuned params
generalise best for both models; obt-tuned params overfit and shake 3x more when still.
Live default source: open-body-tracker v0.4 via the pose server (9-11 ms model, ~27 ms round trip,
30 fps), falling back to MediaPipe Full in the browser when the server isn't running. A browser
(WebGPU) obt source exists too, but runs ~55 ms/frame here.
Replay viewer: obt panels on the same session, teacher panel, Front/Side/Top views (?view=side).

## Ideas taken from ganeshsar/UnityPythonMediaPipeAvatar + UnityPythonMediaPipeBodyPose
- Room position (their cv2.solvePnP with pseudo intrinsics): src/rootsolve.js solves only the
  translation (our skeletons are already in camera axes) by linear least squares, 65° FOV assumed.
  Exact on synthetic data; on the 15-31 session: ~1.9 m, ±1-3 cm when still, 1.2-1.4 m in the
  "step closer" phase. Used for every source without a position (MediaPipe, open-body-tracker), so
  walking around moves the avatar in Mirror mode.
- Eased grounding (their Lerp of the root height toward the lowest foot): the avatar's height
  offset is now damped (10/s) instead of snapped every frame -> no whole-body bobbing from leg noise.
- Not taken (yet): T-pose per-bone offset calibration (only removes bias near that pose; would need
  a teacher-scored test), spine twist distribution (for a future rigged character).

## RGB MoCap teachers (GVHMR, ExMR) — set up 2026-11-30
- Installed at K:\RGBMoCap (linked as server/vendor/toyxyz_RGBMocap; 21 GB runtimes + models).
  Manual files imported via `RGBMoCapCLI.cmd models import`: SMPL-X v1.1 neutral, MANO right, SAM 3D Body
  (gated, fetched with the HF token). `check --model gvhmr|exmr` -> no missing models.
- Run: `RGBMoCapCLI.cmd reconstruct <video> --model gvhmr|exmr --project <dir> --camera static --no-correction`
  (10 s clip: GVHMR ~4 min, ExMR ~2.5 min incl. loading). Convert:
  `K:\RGBMoCap\runtime\python.exe -I server\rgbmocap_teacher.py <project>\<model> recordings\<session>.json --name <n> [--offset s]`
  -> recordings/<session>.teacher-<n>.json (SMPL-X camera-space params -> MP33, hip-centred); score with TEACHER=.
- Clip check (reach phase, 10 s): teachers agree within 5.6-7.7° (GVHMR~ExMR closest). Ranking identical
  against all three: obt raw 6.8 / 10.5 / 9.8° vs MediaPipe raw 12.0 / 16.9 / 16.0° (InstantHMR / GVHMR / ExMR).
- Full runs (s1 88 s, s2 first 41 s): GVHMR ~15 min / ExMR ~10 min per 88 s. tools/teachers.mjs: per-phase
  agreement; s1 GVHMR~ExMR 4-10° all phases (InstantHMR worst with legs hidden, 13-17°); s2 diverges
  from turn-side on (you left the test). Consensus = GVHMR+ExMR average -> <session>.teacher-consensus.json.
- Vs consensus (limb°, s1 / s2 clean): MediaPipe raw 15.7 / 16.5; obt v0.5 small raw 9.6 / 12.9;
  obt v0.4 raw 8.8 / 9.6; obt v0.4 + current solver 9.6 / 9.3; + old solver 13.0 / 13.8.
- Re-tune vs consensus (s1, obt v0.4): tuner reaches 8.74° (from 9.62) by removing nearly all smoothing
  (minCutoff 2.4, beta 5, interp 0). Held out (s2 clean): current defaults 9.3°, tuned 9.6° -> overfit;
  jitter 3.6 -> 11.4 °/s. Defaults kept. Note: in tools/bench.mjs the variant name "current" is reserved
  for the old pre-solver filters — name solver variants anything else.
- Hands: rgbmocap_teacher.py now exports 21-point hands (SMPL-X hand joints + fingertips -> MediaPipe
  order). ExMR: from its camera-space params. GVHMR: finger poses from handflow_footmr_refined.pt
  (--pose-from; fingers only — that file's body pose differs from the camera-space one and worsened
  agreement 5.4° -> 13.5°). Replay viewer animates hands: teacher panels use their fingers, others the
  recorded MediaPipe hands.

### Teacher wrists: GVHMR's are unreliable, the consensus takes ExMR's hands
With palms shown to the camera (hands phase, s1), palm-toward-camera angle: MediaPipe ~65°, ExMR ~55°,
GVHMR ~0-15° (fingers pointing at the camera, palm aimed down). GVHMR's wrist rotation comes from its
body model; HandFlow refines only the fingers (wrists identical, mean diff 0.0007 rad). The consensus
teacher now uses ExMR's hands (GVHMR's only as a fallback); its body joints are still the average.
Check with `node tools/palmcheck.mjs recordings/<session>.json hands`.

## 2026-12-01: tuning against the consensus teacher (body + hands)
New bench pieces:
- `tools/gt.mjs` now also reports **jit°/s**: limb motion beyond the teacher's own smoothed motion
  (shaking that isn't there). Accuracy alone favoured raw output, which jitters at 39-51 °/s.
- `tools/tune.mjs`: `JIT_W` (objective = limb + JIT_W·jit), `path@phases` per file, `TEACHER_SUFFIX`.
- `tools/pareto.mjs`: small grid (minCutoff × beta × interp) scored on every session at once.
- `tools/handgt.mjs`: replays recorded MediaPipe hands through HandState; palm°, curl°, lost%, jit°/s
  vs a teacher's hands. `CALIB=1` fits the MediaPipe↔SMPL-X palm-frame offset.
- `server/handroi.py`: offline hand-detection replay on the webm (MediaPipe Hands, same networks as
  the browser) with different crop strategies.

Findings:
- Free coordinate-descent tuning overfits in both directions (s1→s2 9.6→10.3°, s2→s1 10.1→10.75°).
  The small grid found one setting better on both sessions: **beta 1.5, motion blending 30 ms**
  (was 0.63 / 15). Body limb error s1 9.6→9.4°, jitter 10.2→9.0 °/s; s2 9.3→9.3°, 6.5→8.1 °/s.
  Raw open-body-tracker is 8.8° on s1: the model itself is now the floor, not the solver.
- Hand **orientation**: the teachers are not good enough to be ground truth. Against MediaPipe's
  own 2D hand detections, MediaPipe's 3D hand is closer than ExMR (in-image hand direction 3° vs 9°
  median, knuckle line 9° vs 15° on s1) and the MP↔ExMR offset differs between sessions by ~45°.
  So hands are judged on losses and jitter; ExMR is still fine for finger curl.
- Hand **detection**: the live crop (body wrist, 2.4× forearm, 256 px, tracking on) is already best,
  85.7% of visible-wrist frames on s1. Static detection, bigger crops, following the last hand
  all tie or lose; fast arms stay at ~50-60% for every variant (motion blur).
- No body-model fallback for lost hands: open-body-tracker has no hand points (17-22 sit on the
  wrist); MediaPipe body's are ~30° off. The held pose carried by the forearm stays.
- Hand filter (0.8, 2) instead of (1.5, 1): palm jitter s2 63→48 °/s, curl unchanged (±0.2°).

## 2026-12-01 (later): making gappy input look natural
Goal shift: the input will always have gaps (blur, dim light, hands turning away). What matters
is that the avatar never pops, steps or shakes, and stays close to what's real.

**The benches lied about timing.** `tools/gt.mjs` fed each camera frame at its capture time; the app
receives it 20-40 ms later (p50 19 ms, p90 40 ms; frames every 31 ms, p90 52 ms). Fixed: frames are
fed at arrival (`f.t`), stamped with capture time (`pose.t`). It now also reports **pops/min** (joint
jumps > 5 cm in a tick and > 4x the neighbouring steps) and **stair%** (moving joint frozen for a tick).

**Body: motion blending replaced by a glide.** Rendering `interp` ms in the past only works when a
newer frame has already arrived; with real arrival delays that needs ~90 ms. At 30 ms it held still
then jumped: s1 156 pops/min, 36% stair; new session (s3) 152 pops/min, 38% stair, 1174/min in fast arms.
Now: no blending, the pose is predicted forward from the last frame (already there), and the rendered
joints glide toward it (`outTau` 50 ms). s1: 5 pops/min, 1% stair, limb 9.6 -> 9.5°. s2: 5/min, 10%,
9.3°. s3: 7.5 pops/min, 2% stair (fast arms 9/min). Also fixed a crash in the L/R swap check when a
limb joint hasn't been seen yet.

**Hands: HandMotion (src/handmotion.js).** The hand = palm rotation + finger shape (points in the palm
frame), each eased with an error-adaptive time constant (wobble smoothed, real moves followed), with
speed caps (palm 480°/s, fingertip 0.8 m/s) so nothing teleports. A lost hand is carried by the forearm
for 0.25 s, then drifts over 1 s to a natural pose (fingers continue the forearm, palm keeps facing the
same way, fingers relax to the hand's own average shape); when found again it glides back.
vs the old per-point filter (s1 / s3): pops 160 -> 0 and 150 -> 0 per min, shake 211 -> 40 and
187 -> 34, palm lag error 16.0 -> 14.7° and 18.4 -> 16.6°, finger curl vs ExMR unchanged.
HandState moved to src/handstate.js (no MediaPipe import) so the replay viewer runs the live hand
pipeline: solver panels show these hands, the "old solver" panel the old ones.
Held-out check on session 2026-11-30T23-52-34 (s3, evening light, teachers agree 4-8°; nothing was
tuned on it), body vs consensus: before today 10.0° / 13.7 °/s jitter / 161 pops/min / 54% stair ->
now 9.7° / 11.0 / 6 / 2%. Hands: pops 150 -> 0, shake 187 -> 34, palm lag 18.4 -> 16.6°, curl 18.0 -> 17.3°.
Its left hand is detected far less (dark desk + black sleeve behind it in dim light); brightening or
CLAHE on the crop didn't help overall (server/handroi.py variants live-auto / live-clahe).

## Hand flips and finger noise (2026-12-01, session s4 = 2026-12-01T09-42-10)

Complaint after the live test: hands sometimes spin a full 180°, fingers move a lot.

- **Cause of the spins:** MediaPipe often fits the back of the hand as the palm (a mirrored hand):
  ~80 jumps > 90° per hand in 88 s, almost all a roll about the forearm, most undone 1-5 frames
  later (`tools/flipcheck.mjs`). The old turn cap only slowed them into a visible spin.
- **Fixes** (`src/handmotion.js`, `src/handstate.js`):
  - Flip gate: a jump > 100° from the current target is ignored until it has held for 0.4 s. The
    hand stays live meanwhile (carried by the forearm) so the gate isn't switched off by "lost".
  - Re-acquire needs 3 frames that agree on the palm (< 60°), not just 3 detections.
  - Forearm-roll veto: palms only reachable by rolling past the forearm's stops are dropped
    (`forearmRoll`, `tools/rollcheck.mjs`; rare, 0-2%).
  - Handedness label (live only, now recorded): MediaPipe's left/right guess disagrees with the
    side on ~10% of detections, and those carry 40-60% of the > 100° jumps (`server/flipcause.py`,
    offline replay of the video). The odd label out is dropped once the side's label has settled.
- **Fingers:** heavier smoothing of small finger changes (shapeSlow 0.25 s, shapeErr 4 cm, tip cap
  0.6 m/s). Jitter fell 3-4×, and finger bend vs ExMR got slightly better on every session.

| session | flips/min before → after | finger jitter mm/tick | finger bend° vs ExMR |
|---|---|---|---|
| s1 | 4.1 → 3.2 | 1.9 → 0.6 | 18.6 → 17.9 |
| s2 | 3.6 → 3.6 | 1.5 → 0.4 | 11.3 → 11.2 |
| s3 | 4.0 → 2.2 | 1.5 → 0.4 | 17.3 → 16.9 |
| s4 | 11.9 → 7.7 | 2.5 → 0.8 | — |

Flips here = the palm turning > 100° within 0.25 s, which also counts some real fast turns. These
numbers don't include the handedness check (old recordings have no label); new recordings will.
The ambiguous cases are genuinely hard: a flat hand in motion blur, a hand edge-on at your side.

## Frame rate (2026-12-01)

Laggy with open-body-tracker: the server's body model was fine (~15 ms), but hands, head and phone
detection ran MediaPipe on the page's main thread, blocking rendering ~45 + 45 + 40 ms per camera
frame (GPU shared with the pose server and the 3D view): ~21 fps with hitches. Now they run in
Web Workers (`src/mpworker.js`, `src/mpclient.js`; one worker per model, MediaPipe's ES-module
WASM build), and the page only cuts crops with `createImageBitmap`. Main-thread time per frame
fell from ~130 ms to ~3 ms; results land a frame later. The server source also stopped re-sending
the same camera frame. Profiling: `window.__prof` (ms per frame per stage) and `?video=<webm>`
to run the app on a recording instead of the camera.

Phone detection removed (2026-12-01, on request): the object detector, the "phone" option and the avatar's phone are gone.

## Default back to MediaPipe (2026-12-01)

Request: no local server needed, so the default body source is MediaPipe Full in the browser again.
- MediaPipe Pose now runs in the same kind of worker as hands and head (`src/pose.js`
  BrowserMediaPipe, `src/mpworker.js` kind 'pose'): page main thread ~3 ms per frame, ~23 ms
  model time off-thread.
- The body tuning of the previous rounds was measured on open-body-tracker input. Re-done on the
  recorded MediaPipe bodies (s1, s2 clean phases, s3; consensus teacher; `tools/pareto.mjs`, which
  now also prints pops and stair). With obt-tuned settings MediaPipe gave limb 16.5°, jitter 19 °/s,
  16 pops/min. The glide time is what matters: outTau 0.12 s -> 16.3°, 10.8 °/s, 5 pops/min; minCutoff
  doesn't matter (0.1-0.6 all within 0.05°), beta 0.7 slightly better than 1.5. Longer glides cut
  jitter further but lose accuracy to lag (0.2 s: 16.4°, 0.32 s: 16.7°).
  `SOLVER_TUNING` in `src/bodysolver.js` picks per model (MediaPipe vs obt); the app applies it on
  source switch, the replay viewer by the recording's source.
- Hands: their tuning (motion model, flip gate, finger smoothing) was already measured on
  MediaPipe-body recordings (s1-s3), so it stands. For reference, obt is still ~2x more accurate
  on the body (10.1° vs 16.3° on the same sessions).

## Knees caving in / crossed legs (2026-12-01)

Complaint: with MediaPipe the knees go inward, legs look crossed, worst when legs aren't seen.
`tools/kneecheck.mjs` (leg shape vs the consensus teacher, binned by knee visibility) found the
cause: MediaPipe's hip points sit on the *outside* of the hips (~22 cm apart; the real joints,
as the SMPL-X teacher has them, ~12 cm), while knee spacing matches (~20 vs 22-24 cm). Thighs aimed
from the outer points slant inward (-1 to -3° seen, -11° raw when hidden) where real thighs splay
~+10°. On the avatar that reads as knock-knees / an X.
- `hipInset` 0.5: the legs are built from points halfway to the pelvis centre (joint width ~12 cm,
  thigh splay +6-7°). Leg error vs consensus: MediaPipe s1 16.5 -> 13.2°, s2 17.9 -> 14.9°, s3 16.4 ->
  13.3°; open-body-tracker (same issue) 8.3 -> 5.8° and 8.3 -> 6.2°. Mean limb (MediaPipe, s1-s3) 16.3 -> 15.1°.
- `thighMinSplay` 0°: a thigh can't swing inward past straight down in the pelvis frame; mostly acts
  on hidden/guessed legs (not in the scored frames, which need a visible knee).
- Avatar hip joints moved from ±11 to ±8.5 cm to match (wide anchors + splayed thighs = bow legs).
- Replay "old solver" panel keeps the old leg behaviour for comparison.

## Play mode: third person + movement (2026-12-01)

New default avatar mode "Play: copy my body, camera behind": the avatar copies the whole body
(like Mirror) but the camera follows from behind at ~4 m (wheel zooms in, mouse drag turns the
character and tilts the camera), unflipped: your left is the avatar's left on screen.
Movement on top of the copied body: WASD / arrows (move), Q/E or arrows (turn), Shift sprint,
Space jump; gamepad (standard mapping): left stick move, right stick turn, A jump, RT / L3 sprint.
While moving, the legs blend into the walk cycle (copied standing legs would slide); the upper
body keeps copying you. Walking around the room still moves the avatar (±3 m), rotated with it.
Mirror (camera in front, flipped) stays for judging the tracking; Game keeps the gesture controls.

### Play mode moves with the body, not the keyboard (2026-12-01)

Request: no keyboard; the world is big and the room is small. `src/locomotion.js`:
- **Walk in place -> walk forward**, jog -> run (cadence >= 3 steps/s). Steps from alternating knees
  (knees in frame) or the hips bobbing (legs out of frame); 2 steps within 1.2 s to start.
- **Turn your hips -> steer**: hip yaw vs how you normally stand (learnt, follows slowly only near
  rest); dead zone 20°, full turn rate at 50°, ignored past 110° (facing away). Hips, not
  shoulders: arms drag the shoulder points. Measured on s1/s3: facing the camera the hip yaw stays
  within ±5° of rest, arm movement reaches 23° at most, a deliberate turn 40-90°.
- **Hop -> jump**. Real steps in the room still move the avatar (±3 m).
- Lean-to-walk is not used: on the recordings the old gesture layer read "walking back" 91-92% of
  the time while standing still (depth-based lean drifts).
- False alarms on 3 older sessions (`tools/locobench.mjs`): walking 0% in every standing phase
  (6% in one fast-arm phase), squats/steps/hands 0%; steering only in the turn-sideways phases.
- Not yet tuned on real walking-in-place: "● Record movement" runs a 60 s guided test
  (`MOVE_SESSION` in src/recorder.js: still, arms, march slow/fast, steer left/right, look around,
  squat, hop) for `tools/locobench.mjs`.
- Keyboard and mouse-turning are off in Play mode (Mirror and Game keep the keyboard); mouse drag
  only tilts the camera.

### Movement test results -> the room is the joystick (2026-12-01, session 2026-12-01T10-48-05)

The walk-in-place design failed on the movement test: gentle walking in place is invisible to
MediaPipe at ~2 m with the feet out of frame. Knee lifts ~0.04 torso lengths (assumed 0.12), the
same size as jitter from arm movement; relative to the hips the knees even move *together*
(corr +0.6-0.7) while walking; hip sway and its rhythm don't separate it either
(tools/stepsig.mjs, kneephase.mjs, swaysig.mjs). The source's smoothing filter (1.5 Hz) also flattened
steps: locomotion now reads pose.raw. Looking around turned the hips up to 39°, like steering.

New scheme (src/locomotion.js): **your spot in the room is a joystick**. Room position (rootsolve)
is steady while standing: sideways ±1-2 cm, distance ±4-7 cm. Step forward >22 cm -> walk (full at
55 cm, run beyond 90%), back >32 cm -> walk back (wider: walking in place drifted the distance
estimate back ~17 cm), sideways >18 cm -> turn (full at 45 cm), back on the spot -> stop. Hips
steer only while moving. Jogging in place with clear knee lifts still walks (strict: 0 false alarms).
The spot is learnt at the first second of stillness after calibration (and after leaving the frame
for 2 s); while you stand on it, it follows slow drift. Play mode no longer moves the avatar with
your room position (that's the joystick now).
Bench (tools/locobench.mjs): s3 "step closer" phase -> forward 93%, side steps -> turn 36%; all
standing / arm / look-around phases 0-3%, squats 4-6% "back". The guided movement test
(MOVE_SESSION) now has step forward / back / left / right phases to tune the zones.

## Powers: laser (2026-12-01, src/powers.js)

Both arms straight out in front, wrists about shoulder height, both hands fully open, held 0.35 s
-> a laser beam from each palm until the pose is let go for 0.3 s. Beams (src/effects.js `beam`):
additive glowing cylinders (bloom), flare + light at the palm, sparks where they hit the ground;
aimed along the avatar's shoulder -> palm, tilted at most 25° up/down (character.js `palmRay`).
Detection notes: MediaPipe squashes arms pointing at the camera (extended arms read ~80° bent,
relaxed ones 30-35°), so no elbow-straightness check; instead wrist >= 0.26 m in front of the
shoulder, arm direction mostly toward the camera, wrist 0.15 m above to 0.3 m below the shoulder.
`tools/powerbench.mjs` (runs the live hand pipeline): "reach toward the camera" phases 64-100%,
open-palm tai-chi pushes 0-29%, showing open hands 22-49%; standing, fast arms, squats, steps ~0.
Also in Mirror and Game modes (needs hand tracking on).

## Pose book: define a pose by doing it (2026-12-01, src/posebook.js)
- **Capture:** ◎ Capture pose → name + "what should it do?" → 5 s countdown → hold 2 s. Saves
  `poses/<id>.json` (template, your note, every raw frame: body world landmarks + hand world/ext/gesture)
  and `poses/<id>.jpg` (camera frame + skeleton) through tools/serve.py (`POST /poses/…`,
  `GET /poses/index.json` lists them). The same name again overwrites. Capture waits for calibration.
- **Features:** body frame L/U/F from shoulders + hips. Directions of upper arm, forearm, thigh, shin
  (per side) and head in that frame, plus spine lean in camera space, palm normal and extended
  fingers per hand. A feature counts only if it was seen in ≥70% of the capture frames. Legs out of
  frame or hidden hands are "don't care". Seen at capture = must be seen live.
- **Tolerance:** per feature, 22° + 1.5 × the capture wobble (90th pct), capped at 40° (55° let a squat
  captured mid-motion match standing). Palms start at 45°. Fingers: out in >75% of frames = must be
  out, <25% = must be curled. 1 mismatch allowed per hand. Hold 0.3 s to fire, 0.25 s lost to end.
- **Check (mp-full, recording 11-30 23:52):** a "still" template matches still 94%, still-end 100%,
  step 100%; fast arms 14%, slow arms 0%, reach 1%. It also matches squat 70%, because MediaPipe
  squashes thighs pointing at the camera. Squat-like poses need the torso/shins, or a side view, to
  be told apart from standing.
- **Effects:** `poseEffects[id] = { start(ctx), hold(ctx, dt), end(ctx) }` in main.js. A pose without
  one shows "POSE · NAME" and a sparkle; the list marks it with "·". The Poses card shows a live
  match bar per pose and the joint that is furthest off (e.g. "L forearm 48°/30°") for tuning.

## Pose effects (2026-12-01): flying-ironman, shooter, the-warudo
- **Captures:** Ironman = arms down and slightly out, palms to the floor. Warudo = arms out low,
  palms up, all fingers spread. Shooter = side-on, right-arm finger gun at the camera. Cross-check
  on the capture frames: each pose matches the others' frames 0-2%. Ironman and Warudo arm angles
  are only 18° apart; the palm direction (hand tracker) is what separates them, so palm tolerance
  stays at 40° (45° let them overlap).
- **Hand grace:** a hand lost < 0.5 s keeps its last palm + fingers (Warudo self-match 72 → 80%;
  the left hand was only seen 72% of the capture). Tried a looser "stay on" threshold (1.3×): Ironman
  self-match only 84 → 87%, and Warudo frames kept Ironman on 27%, so dropped.
- **Effects** (`poseEffects` + `powerState` in main.js):
  - **flying-ironman:** repulsor cones from both palms (`fx.thruster`, aimed down past the hand).
    You rise to 3 m and hover (`lift` in the physics block). Walking moves you 2.2× faster in the air
    with more grip. Drop the pose to fall.
  - **shooter:** tracer bullet (`fx.bullet`, 70 m/s, sparks on the ground) from the right palm along
    shoulder → hand (tilt ≤ 35°), then every 0.45 s while held.
  - **the-warudo:** floats 0.45 m, "ZA WARUDO!" sprite over the head (`fx.text`), then
    src/timestop.js, a ShaderPass after bloom:
    1. a colour-inverting sphere with a bright rim bursts from the player and collapses;
    2. the world goes grey/violet with a vignette and ticks once a second;
    3. resume after release (3 s minimum): colour floods back out from the player.
    While stopped, `fx.timeScale = 0` (bullets, sparks and dust hang in the air) and the world clock
    stops; you still move.

## Multiplayer (2026-12-01, src/multiplayer.js)
- **Transport:** Trystero 0.26.0 (CDN, loaded only when joining). Peer-to-peer WebRTC mesh; the
  default Nostr strategy uses public relays only to introduce peers. No server, works on GitHub
  Pages. appId `fghirz-camera-control-v1`, room id `room-<CODE>` (5 chars, no 0/O/1/I). Invite =
  page URL `?room=CODE` (joins on load). No TURN server: very strict NATs can fail to connect.
- **Each player is the authority over themselves.** State at 15 Hz to everyone: name, position (cm),
  heading, `Character.snapshot()` (all 46 joint quaternions as int16 + hips position; same joint
  order on every avatar copy), flags (laser, flying), hp. About 750 B per message, ~11 KB/s per
  peer. Other avatars glide toward their latest state (`follow` 14/s) instead of stepping at 15 Hz,
  and are tinted with a colour hashed from their peer id, with a name tag.
- **Events:**
  - `shot`: everyone draws the bullet; only the shooter checks hits, sweeping 6 sub-steps per frame
    against a 0.38 m × 1.9 m body capsule.
  - `hit`: sent to the victim, who lowers their own hp (bullet 0.12; laser 0.5/s, sent in 0.2 s chunks).
  - `ko`: announced at zero hp; the victim respawns on a 4 m ring with full hp. Regeneration is 0.03/s.
  - `warudo`: on at the start, off when the stopper's own time-stop enters its resume phase.
    Everyone else runs the time-stop effect centred on the stopper, and while it is frozen their
    movement, powers, pose book and avatar update are all skipped. Only the stopper moves, as in JoJo.
- **Tested** with two tabs on localhost: both see each other at the right positions, a bullet hit
  (shooter "HIT BOB", victim -0.12 hp), laser 0.5 s ≈ -0.2 hp, and time stop freezes and releases
  the other player.

## Hands without a palm detector: RTMPose-m hand (2026-12-01, research/server/handrtm.py)
Question: MediaPipe Hands drops hands; is that its palm detector (a training issue)? Test: RTMPose-m
hand (OpenMMLab, ONNX, top-down: always returns 21 points + scores for a crop) on the same body-wrist
crops as the browser, session 2026-11-30T15-31, 4378 wrist-visible side-frames.
| | MediaPipe | RTMPose-m hand |
|---|---|---|
| hand found | 85.7% | 28-31% (mean score >= 0.5) |
| arms-fast phase | 49% | 9-10% |
| MediaPipe misses rescued | | 1-2% (>= 0.5) |
| agreement with MediaPipe when both see it | | PCK@0.2 57-65% |
| time, both hands | 34 ms | 13 ms (CUDA) |
MediaPipe or RTMPose ("either") only reaches ~86%. Looking at 40 missed crops: most show no hand
(the body wrist lags in fast swings, so the crop is in the wrong place) or a motion-blur smear;
only a few are clear side-on hands that RTMPose sometimes gets. Verdict: keep MediaPipe Hands; the
drops are blur + crop placement, not training. Next levers: shorter webcam exposure (less blur),
the existing held-hand fallback; RTMW (body + hands in one model) would fix crop placement only.


## Latency and reliability review (2026-12-01, research/LATENCY_REVIEW.md)
Reported: > 1 s latency, some jumps and losses. Code reading (no live measurement): model time is
~23-60 ms, so the second is local. Candidates: action-layer delays by design (locomotion
`minSteps` 3 / `hold` 0.4 s, pose book `holdStart` 0.3 s, hand re-acquire + `Stable(4)` + shape
easing) or GPU contention (5 MediaPipe WebGL contexts + point-light cube shadows). Check, comparison
of alternatives and prioritised next steps in `research/LATENCY_REVIEW.md`.
