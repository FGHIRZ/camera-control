# Architecture

## Constraints that shape everything

- **Static site, no build.** `index.html` loads plain ES modules from `src/`. Three.js
  (`three@0.170.0`), MediaPipe Tasks Vision (`@mediapipe/tasks-vision@1.2.3`) and, on demand,
  Trystero (`trystero@0.26.0`), onnxruntime-web and transformers.js come from jsDelivr. The import
  map in `index.html` pins `three` and `@mediapipe/tasks-vision`; the other libraries are imported
  by full URL in the module that needs them.
- **Everything runs in the player's tab.** No game server, no pose server for players. The public
  site must work with only the in-browser MediaPipe sources (see `DEV` in `main.js`).
- **Ordinary hardware.** One webcam, a recent Chrome or Edge, any laptop. MediaPipe already uses the
  GPU, so frame rate matters for every change (see APPROACH.md, "Frame rate").
- **Pure-math modules where possible.** The body solver, hand state, locomotion, powers and pose
  book have no DOM or Three.js dependency, so the Node benchmarks in `research/tools/` replay
  recorded sessions through exactly the code the page runs.

## Data flow

```
webcam <video>
   │  createImageBitmap / cropBitmap (no pixel read-back on the page)
   ▼
MediaPipe in Web Workers (mpworker.js, one worker per model, via mpclient.js)
   ├─ PoseLandmarker ──► pose.js  BrowserMediaPipe ──► pose {image, world, root, raw, dt}
   │                       └─ rootsolve.js: where you stand in the room (root)
   ├─ HandLandmarker ×3 ► hands.js BrowserHands (crops around the body wrists)
   │                       └─ handstate.js HandState (+ handphysics.js, handmotion.js) ──► hands
   └─ FaceLandmarker ──► face.js  BrowserFace (crop around the head) ──► head orientation
   │
   ▼  main.js frame()  (requestAnimationFrame, ~60 Hz; camera results arrive at ~20-30 Hz)
calibration.js ── guided calibration, sets body proportions in the solver
gestures.js ───── old "action bus" (lean, march, swing…); zeroed in Play/Mirror modes
locomotion.js ─── Play mode: room joystick, jog in place, hop ──► moveY, turn, sprint, jump
   │
   ▼  game rules in main.js (velocity, gravity, stamina, lift for flight)
bodysolver.js ─── stable skeleton for the avatar ──► character.js applyMirror / applyHand
powers.js ─────── laser pose (arms forward + open hands)
posebook.js ───── captured poses ──► poseEffects in main.js (flight, shooter, time stop)
multiplayer.js ── other players' avatars, hit checks, state at 15 Hz
effects.js, timestop.js, world.js ── visuals
   │
   ▼
EffectComposer: RenderPass → UnrealBloomPass → TimeStop ShaderPass → OutputPass
```

Every model call is asynchronous: each tracker's `detect()` starts a new job when its worker is
idle and the video has a new frame, and returns the latest *finished* result. The render loop never
waits for a model.

## Module map (`src/`)

| Module | Role |
|---|---|
| `main.js` | Wiring and game loop: renderer, scene, UI bindings, player state and physics, mode switching, pose effects (`poseEffects`, `powerState`), multiplayer callbacks, camera, HUD, overlay, compass, profiling |
| **Tracking** | |
| `pose.js` | Body sources registry (`SOURCES`), `startCamera`, `createSource`. Classes `BrowserMediaPipe`, `BrowserObt`, `ServerSource` share `SourceBase.publish()` which builds the common pose object |
| `mpworker.js` | Web Worker that hosts one MediaPipe task (pose, hand or face), GPU delegate with CPU fallback |
| `mpclient.js` | Page side of the worker: `MPWorker` (one worker per model, promise-based calls), `cropBitmap`, `?mpdelegate=` switch |
| `landmarks.js` | MediaPipe 33-landmark indices (`LM`) and the skeleton edges (`BONES`) |
| `filters.js` | One-Euro filter (`OneEuro`) and per-landmark wrapper (`LandmarkFilter`) |
| `rootsolve.js` | `solveRoot()`: hip centre position in camera space from 2D + 3D joints (linear least squares, 65° FOV assumed) |
| `hands.js` | `BrowserHands`: MediaPipe Hands on crops around each body wrist (full frame only as fallback); `handsFromBody` for InstantHMR |
| `handstate.js` | `HandState`: gating, label check, roll veto, re-acquire, then `HandMotion`; `classifyHand` (open, fist, point, victory, pinch, thumbs_up) |
| `handphysics.js` | Anatomical checks: depth-mirror fix, wrist range, spin rejection, finger joint limits |
| `handmotion.js` | Hand motion model: palm rotation and finger shape eased separately, turn cap, back/palm swap rejection, relaxed fallback when lost |
| `face.js` | `BrowserFace`: Face Landmarker on a head crop, returns the head's axes |
| `bodysolver.js` | `BodySolver`: L/R swap fix, outlier gate, One-Euro + prediction, locked bone lengths, held hidden limbs, hip inset, knee hinge, leg IK; `SOLVER_TUNING` per model family |
| `calibration.js` | `Calibrator`: guided frame → neutral → T-pose steps with on-screen prompts; feeds proportions to the solver and the baseline to `GestureEngine` |
| `depth.js` | Experimental Depth Anything V2 probe (dev only), compared with MediaPipe's z |
| `recorder.js` | Guided test-session recorder (`SESSION`, `MOVE_SESSION`), posts to `serve.py` |
| **Game** | |
| `locomotion.js` | Play-mode movement from the body (`LOCO_TUNING`) |
| `gestures.js` | `GestureEngine` (Game mode action bus: lean, twist, march, hop, squat, swing, cast, block, shout) and `KeyboardInput` (keys + gamepad) |
| `powers.js` | `Powers`: laser pose detector (`POWER_TUNING`) |
| `posebook.js` | `PoseBook`: capture a pose by holding it, body-relative features, tolerance per feature, live matching (`POSE_TUNING`) |
| `character.js` | `Character`: articulated capsule mannequin, procedural animation, `applyMirror` retarget, hands, `palmRay`, `snapshot` / `applySnapshot` for multiplayer, `tint` |
| `world.js` | `createWorld(scene)`: procedural night forest, campfire, collisions (`collide`), camera clipping (`clipCamera`), animation (`update`) |
| `effects.js` | `Effects`: beams, thrusters, bullets, sparks, spell orbs, shockwave, dust, text sprites; `timeScale` for the time stop |
| `timestop.js` | `TimeStop`: "ZA WARUDO" post-processing pass and its phases |
| `multiplayer.js` | `Multiplayer`: Trystero rooms, remote avatars, events, hit detection |

`research/replay.js` (the replay viewer) also imports the live `src/` modules.

## Coordinate systems

Getting axes wrong is the most common bug source here; each module states its axes in its header
comment. The main ones:

| Space | Axes | Used by |
|---|---|---|
| Image landmarks | `x, y` in 0..1 of the raw (unmirrored) camera frame, `y` down | overlay, crops, locomotion knee / hip signals, gestures |
| MediaPipe world (body) | metres, origin between the hips, `x` = the person's left (= image right), `y` down, `z` away from the camera | pose sources, solver input/output, powers, pose book |
| Root (room position) | metres, camera space: `x` = image right, `y` down, `z` away; hip centre | `rootsolve.js`, locomotion's room joystick, Mirror mode offset |
| Solver body space | `x` = person's left, `y` up, `z` toward the camera (`toBody` flips y and z) | inside `bodysolver.js` only |
| Hand world | metres, hand-local origin, camera axes (x image right, y down, z away) | `hands.js`, `handstate.js`, `handphysics.js`, `handmotion.js` |
| Character root | `+X` = character's left, `+Y` up, `+Z` forward. `Character.mp(p)` converts MediaPipe world → root space | `character.js` |
| Game world | Three.js, `y` up; the campfire is at the origin; heading 0 faces `+Z` ("north" on the compass) | `main.js`, `world.js`, `multiplayer.js` |

## The pose object

Every body source publishes the same shape (`SourceBase.publish` in `pose.js`), so the rest of the
game never cares which model ran:

```js
{
  image: 33 × {x, y, z, visibility},   // normalised, One-Euro filtered (1.5 Hz min cutoff)
  world: 33 × {x, y, z, visibility},   // metres, hip-centred, filtered
  root:  {x, y, z} | null,             // hip centre in camera space, filtered
  extra, hands,                        // source-specific (InstantHMR: 70 joints, hands)
  dt,                                  // seconds since the previous published frame
  raw: { image, world, root, t, vt },  // unfiltered copy: for the solver, locomotion, recordings
}
```

The same object is returned until a new camera frame has been processed, so modules detect "new
frame" by identity (`pose === this.lastPose`). Most consumers use `pose.raw`: the solver does its
own filtering, and locomotion needs the unfiltered signal (the 1.5 Hz filter flattens 1.5-3 steps/s).

## The frame loop (`main.js`, `frame()`)

1. **Perception.** `tracker.detect()` (body), calibrator and depth probe, `gestures.update()`,
   then in Play/Mirror modes the gesture actions are zeroed (your body is the avatar; leaning must
   not also walk it). Hands: `browserHands.detect(pose)` → `handState.update()`. Head:
   `browserFace.detect(pose)`, used only if the result is under 300 ms old. In Play mode
   `locomotion.update()` produces the movement actions; outside it `keyboard.merge()` does.
   If another player stopped time, all actions are emptied.
2. **Game rules.** Heading and velocity from the actions (walk 3.6 m/s, run 7.5, crouch 1.8,
   ×2.2 when flying), `world.collide()`, jump (6.2 m/s, costs stamina), gravity 18 m/s², lift to
   3 m (flight) or 0.45 m (time stop), stamina / mana regeneration, cast / attack / shout.
3. **Character and effects.** The last pose is kept when tracking drops (`lastAvatarPose`), the
   body solver samples a skeleton for this render time, `hero.update()` applies it. Then the laser
   (`powers.update`), the pose book and its effects, thrusters, the ZA WARUDO text, `mp.update()`
   (other players, hits, sending state), slow hp regeneration, `fx.update()` (frozen while time is
   stopped) and `world.update()` (its own clock, also frozen).
4. **Camera.** Third-person follow, damped. Play: close behind (≤ 4.2 m). Mirror: in front and
   flipped like a selfie (canvas `scaleX(-1)`). Game: further back. Mouse drag tilts it, the wheel
   changes the distance, `world.clipCamera()` keeps it out of trees, `P.shake` adds screen shake.
   Then the time-stop pass is updated and `composer.render()` draws the frame.
5. **HUD.** Webcam overlay (skeleton, hand joints, head direction, depth rings), compass, action
   bus axes / pills / meters, HP / MP / SP bars, status text. Every 0.5 s: FPS, per-stage timings in
   `window.__prof` (ms per frame for `body`, `depth`, `handsAI`, `head`, `logic`, `render`, `hud`),
   and model timings in the camera card.

## Player state

`player` in `main.js`: `pos`, `vel`, `velY`, `heading`, `grounded`, `hp` / `mp` / `sp` (0..1),
`castCharge`, `camDist`, `camPitch`, `shake`. The player starts at `(0, 0, -4)` facing the campfire;
in a room, `respawn()` puts them on a 4 m ring around it.
