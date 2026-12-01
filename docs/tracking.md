# Tracking: from webcam to skeleton

Design history and every measured choice: APPROACH.md sections "Pose estimation: which AI",
"Detailed skeleton & hands", "Avatar body solver & replay bench", "Body proportions locked + arm
IK", "Head tracking", "Guided calibration", "2026-12-01: tuning against the consensus teacher",
"Making gappy input look natural", "Hand flips and finger noise", "Frame rate", "Default back to
MediaPipe", "Knees caving in / crossed legs", "Hands without a palm detector".

## Camera

`startCamera(video)` (`pose.js`) asks for 1280×720, front-facing, no audio. With
`?video=research/recordings/<session>.webm` it plays a recorded video in a loop instead, for
repeatable profiling without standing in front of the camera.

## Body sources (`pose.js`)

`SOURCES` lists every body model. The public site shows only `kind: 'browser'`; localhost or
`?dev` shows them all.

| Id | Kind | Needs |
|---|---|---|
| `mp-lite`, `mp-full` (default), `mp-heavy` | MediaPipe Pose Landmarker in a Web Worker | nothing (models from Google's CDN) |
| `obt-b-small`, `obt-b-base` | open-body-tracker in the page (onnxruntime-web, WebGPU or WASM) | ONNX weights in `research/models/obt/` (not committed) |
| `srv-mp`, `ihmr-*`, `obt-small`, `obt-base` | local Python pose server over WebSocket `ws://127.0.0.1:8765` | `research/server/` set up and running |

- **`BrowserMediaPipe`**: sends an `ImageBitmap` of the frame to its worker, publishes landmarks
  and world landmarks. Moved off the main thread because each call blocked rendering 15-50 ms.
- **`BrowserObt`**: port of open-body-tracker. YOLOX-nano finds the person (once a second or when
  lost), otherwise the box follows the previous pose; a 192×256 crop gives 23 points (2D + metric
  3D), remapped to MediaPipe's 33 (`OBT_FOR_MP`). About twice as accurate as MediaPipe against the
  teacher, but needs the weights, so it is research-only.
- **`ServerSource`**: keeps exactly one frame in flight, sends raw RGB (≤ 640 px wide, 4-byte
  size header), the server answers with persons (image, world, optional root, InstantHMR extras
  and hands).
- If a source fails to start, `selectSource(id, fallback)` in `main.js` falls back to `mp-full`.
  Switching source resets the gesture baseline, applies the solver tuning for that model family
  (`SOLVER_TUNING.mediapipe` or `.obt`) and restarts calibration.

### MediaPipe in workers (`mpworker.js`, `mpclient.js`)

- One worker per model: MediaPipe's ES-module WASM build (the only one that loads in a module
  worker) can create only one model per worker. Separate workers also run in parallel.
- GPU delegate first (with its own `OffscreenCanvas`), CPU if that fails; `?mpdelegate=CPU` forces
  CPU. Results are cloned through JSON before `postMessage`.
- `cropBitmap(video, crop, size)` cuts and resizes a square with `createImageBitmap` (no pixel
  read-back on the page) and rounds the crop in place so points map back exactly.

## Room position (`rootsolve.js`)

MediaPipe gives a hip-centred skeleton but not where it is relative to the camera. Since the
skeleton is already in camera axes, only the translation `T` is unknown and the pinhole equations
become linear: least squares over confidently seen joints, focal length from an assumed 65°
horizontal field of view. Results outside 0.3-15 m are dropped. `SourceBase.publish` calls it for
any source that doesn't provide `root`. This is what makes "step forward to walk" possible
(standing still: about ±1-2 cm sideways, ±4-7 cm in distance).

## Hands

### Detection (`hands.js`, `BrowserHands`)

MediaPipe Hands' palm detector works on a 192 px copy of the whole frame, where a hand 2-3 m away
is a few pixels. So, when the body pose is known, each hand is tracked on its own crop: a square
around the body wrist, pushed 45% of the forearm past it, sized 2.4× the forearm (at least 16% of
the frame height), upscaled to 256 px. Three hand models run in three workers (`left`, `right`
single-hand trackers on crops, `full` two-hand tracker only for hands that have no crop). The
camera card shows the crop hit rate. The "Hands" selector can also take hands from the body model
(InstantHMR) or turn them off.

### Clean-up (`handstate.js`, `HandState.update`)

Per side, in order:

1. **Near the body wrist**: a detection more than 0.15 (image units) from the unfiltered body
   wrist is dropped.
2. **Physics** (`handphysics.js`): picks the more plausible of the two depth hypotheses (fingers
   only curl toward the palm, hand within about 100° of the forearm), rejects impossible wrist
   angles, ignores a > 90° spin unless it persists 3 frames, clamps finger joints to anatomical
   limits.
3. **Handedness label**: once MediaPipe's left/right label for a side has settled (≥ 15 samples,
   > 70% one value), detections with the other label are mirrored fits and are dropped.
4. **Forearm roll veto**: a palm the forearm can't roll to is a back/palm swap: dropped.
5. **Re-acquire**: after a loss, 3 consecutive frames whose palms agree within 60° are needed.
6. **Motion model** (`handmotion.js`, default `mode = 'motion'`): palm rotation and finger shape are
   eased separately with error-dependent time constants (small wobble smoothed hard, real moves
   followed fast), turn speed capped at 480°/s, fingertip speed capped, suspected back/palm swaps
   (> 100° jump) ignored until they hold for 0.4 s. When the hand is lost it is carried by the
   forearm for 0.25 s, then drifts over 1 s to a relaxed pose (the hand's own average shape)
   instead of freezing.
7. **Gesture**: `classifyHand()` on the result, debounced over 4 frames.

Output per side: `{ world (21 points), image, gesture, ext (5 fingers out?), stale, relax, forearm }`.
`stale` means "held or guessed, not measured now"; powers and the pose book ignore stale hands.

Hand layout everywhere is MediaPipe's 21 points: 0 wrist, thumb 1-4, index 5-8, middle 9-12,
ring 13-16, pinky 17-20 (`HAND_EDGES`).

## Head (`face.js`, `BrowserFace`)

Face Landmarker on a crop around the nose sized from the shoulder width (the face detector is built
for selfie distance), with `outputFacialTransformationMatrixes`. The matrix columns give the head's
left / up / forward axes, already in the avatar's root space. `main.js` uses the head only when the
result is under 300 ms old; otherwise the avatar falls back to the body's ear / shoulder estimate.
The "head" checkbox turns it off.

## Body solver (`bodysolver.js`, `BodySolver`)

Pure math, run by the page and by `research/tools/bench.mjs`, `gt.mjs`, `tune.mjs` and the replay
viewer. `update(raw)` once per camera frame, `sample(now)` once per render frame.

Pipeline:

1. **Left/right swap fix**: if the swapped labelling continues the previous output much better, use
   it (common when turning away).
2. **Visibility with hysteresis** (`visOn` 0.55, `visOff` 0.4) and an **outlier gate** (joint
   faster than 9 m/s, 15 m/s for hands, is skipped for up to 2 frames).
3. **One-Euro filter per joint** with velocity, then **render-time prediction** only for clearly
   fast motion (`vMin`..`vFull`), or optional interpolation in the past (`interp`, the "Motion
   blending" slider, 0 by default).
4. **Locked bone lengths**: median of 45 confident, facing-the-camera samples, or set directly by
   the guided calibration (`setProportions`).
5. **Rebuild from the torso outward** with those lengths. A hidden bone keeps its torso-relative
   direction, then eases to a rest pose after `holdDecay` (2.4 s).
6. **Hip inset** (0.5): leg roots moved halfway toward the pelvis centre, because the models put
   hip points on the outside of the hips (fixed knock-knees).
7. **Knee hinge**: a shin can't bend forward; the forward part is mirrored.
8. **Legs**: per-leg visibility judged on the knee (webcams cut at the shins). Hidden legs get IK
   to a planted foot that re-plants (a small step) when the body moves away, with crouch estimated
   from how far the shoulders dropped in the image.
9. **Output glide** (`outTau`): rendered joints ease toward the solved pose so a new camera frame
   never shows as a step.

Options that exist but are off by default (measured worse or not needed): `fixTorso`, `armIK`,
`footLock`, `lead`. `SOLVER_TUNING` gives MediaPipe a slower glide (`outTau` 0.12, `beta` 0.7) than
open-body-tracker. The "Avatar smoothing" slider maps to `minCutoff` (`setSmoothing` in `main.js`,
0.7 = the benchmark pick).

The solver output goes to `Character.applyMirror`, which aims each avatar segment at the next joint
(low-confidence joints barely move the limb), orients hips and chest, plants the lowest foot on the
ground, and applies the head (face tracker or ear/shoulder estimate). Hands go to
`Character.applyHand`; lost hands relax.

## Guided calibration (`calibration.js`, `Calibrator`)

Runs when a source starts and on *Recalibrate*. Big text and stick figures on the game view, so you
can start the camera at the desk and walk back.

| Step | Pose | Hold | Measures |
|---|---|---|---|
| `frame` | head, shoulders and hips in view | 0.6 s | |
| `neutral` | facing the camera, still, arms down | 1.5 s | gesture baseline, torso and leg lengths |
| `tpose` | arms straight out at shoulder height | 1.5 s | arm lengths, shoulder width |
| `done` | | 1.8 s message | |

Stillness is judged on 150 ms averages over the last 0.75 s, so tracker jitter doesn't fail it.
Leaving the pose for more than 400 ms restarts the step's timer. When done, the locomotion "spot"
is forgotten so the next place you stand still becomes your spot.

## Experimental depth (`depth.js`, dev only)

Depth Anything V2 Small through transformers.js (≈ 50 MB download, asks first via the checkbox),
used to check whether a depth map knows better than MediaPipe's z if a hand is in front of the
chest. Verdict and numbers: APPROACH.md, "Depth map experiment" and "Verdict on depth".
