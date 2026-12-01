# Gameplay

Design history: APPROACH.md sections "Play mode: third person + movement", "Play mode moves with the
body, not the keyboard", "Movement test results -> the room is the joystick", "Powers: laser",
"Pose book: define a pose by doing it", "Pose effects".

## Avatar modes

The selector in the camera card (`#avatarMode`):

| Mode | Avatar | Movement | Camera |
|---|---|---|---|
| **Play** (default) | copies your body (body solver) | your body: `locomotion.js` | close, behind |
| **Mirror** | copies your body, moves with you in the room (offset from where you calibrated, ±3 m) | keyboard / gamepad | in front, image flipped like a selfie: for judging tracking |
| **Game** | procedural animation | gesture layer (`gestures.js`) + keyboard / gamepad | further behind |

*Keyboard only* on the intro screen starts without a camera.

## Play-mode locomotion (`locomotion.js`)

"The room is the joystick". Nothing may fire while you stand on your spot and use your arms.

- **Your spot** = the first place you stand still for 1 s after calibration (position spread under
  2 cm sideways and 5 cm in depth). It follows slow drift while you stand on it (30 s time
  constant), and is forgotten after 2 s out of frame.
- **Forward** (toward the camera): dead zone 0.22 m, full speed at 0.55 m; beyond 0.9 of the stick =
  run. **Back**: dead zone 0.32 m, full at 0.65 m (walking in place drifts the estimate backward).
- **Sideways**: dead zone 0.18 m, full turn rate at 0.45 m (80% of the keyboard turn rate).
- **Hips steer** while moving (dead zone 10°, full 30°, ignored beyond 110° = facing away). Not when
  standing: looking around turns the hips up to 39°.
- **Jog in place** with clear knee lifts: alternating knee heights (or hip bob when the knees are out
  of frame), at least 3 steps in 1.2 s, knees moving in opposite directions (not together like a
  squat). Walks at 0.6, runs at 2.5 steps/s.
- **Hop**: hips and shoulders both move up faster than ~1.5 torso lengths/s; 0.8 s cooldown.
- Output: `{ moveY 0..1 (at least 0.35 when moving), turn -1..1, sprint, jump }`.

Tuning values: `LOCO_TUNING`. Bench: `research/tools/locobench.mjs` on "Record movement" sessions.

## Gesture layer (`gestures.js`, Game mode)

The original Skyrim-oriented "action bus" (`emptyActions()`: `moveX, moveY, turn, sprint, jump,
crouch, attack, block, cast, castRelease, shout`). It still runs every frame for the meters in the
*Action bus* card, but its actions are zeroed in Play and Mirror modes.

- Lean forward/back = walk, lean sideways = strafe, twist shoulders = turn, march = run, hop = jump,
  squat = sneak, fast right-hand swing = attack, left arm pointed at the camera then dropped =
  charge and release a spell, forearms in front of the face = block, both hands above the head =
  shout.
- Baselines adapt (fast inside the dead zone, slow outside) because MediaPipe depth drifts as you
  move; image distances are normalised by torso length; hop and attack use velocities.
- The *Tuning* card toggles lean / march / twist, inverts axes and sets the sensitivity.
- Thresholds: `TUNING`. Bench: `research/tools/gesturebench.mjs`.

`KeyboardInput.merge()` adds keys and a standard gamepad: WASD / arrows move, Q/E turn, Shift
sprint, Space jump, C sneak, J attack, K block, L cast (release = spell), F shout; gamepad left
stick moves, right stick turns, A jumps, RT or left-stick click sprints. Mouse drag on the view
turns (not in Play mode, where your hips steer) and tilts the camera; the wheel zooms.

## Powers

### Laser (`powers.js`)

Both arms straight out in front (wrist at least 0.26 m in front of its shoulder, between 0.15 m
above and 0.3 m below shoulder height, arm pointing mostly forward) **and** both hands open and
freshly tracked. Starts after 0.35 s, stops 0.3 s after the pose is lost. Beams leave each palm
along shoulder → palm (`Character.palmRay`, tilted 25° at most). Needs hand tracking on. Values:
`POWER_TUNING`; bench: `research/tools/powerbench.mjs`.

### Pose book (`posebook.js`)

Define a pose by doing it: *◎ Capture pose* → name + description → 5 s to get in position → 2 s
hold. The pose is saved as `poses/<id>.json` (template + raw capture frames) and `poses/<id>.jpg`
(photo, not committed). Saving needs `serve.py`; on another host the pose works until reload.

- **Features** are body-relative (left / up / chest-forward frame), so a pose matches wherever you
  stand and whatever your size: directions of the upper arms, forearms, thighs, shins and head, the
  torso lean in camera space, each palm's facing direction and which fingers are out.
- **Tolerance per feature** from how steady you held it: 22° + 1.5 × the 90th-percentile spread,
  capped at 40°; palms at least 40°. Features seen in under 70% of capture frames are left out
  (legs out of frame don't count). Fingers: out in > 75% of frames = must be out, < 25% = must be
  curled; one mismatch per hand allowed.
- **Matching**: active after 0.3 s within tolerance, ends 0.25 s after. A hand lost for under 0.5 s
  keeps its last palm and fingers. The *Poses* card shows a bar per pose and the worst feature.
- Values: `POSE_TUNING`.

### Pose effects (`main.js`, `poseEffects` and `powerState`)

A captured pose only says *when*; what it does is code keyed by the pose id, with `start(ctx)`,
`hold(ctx, dt)` and `end(ctx)` hooks. Poses without an entry show "POSE · NAME" and a sparkle.
Three poses are committed in `poses/`:

| Pose id | Pose | Effect |
|---|---|---|
| `flying-ironman` | arms down and slightly out, palms to the floor | repulsor flames from both palms; rise to 3 m and hover; moving is 2.2× faster in the air; drop the pose to fall |
| `shooter` | right-arm finger gun | a tracer bullet from the right palm, then one every 0.45 s while held (70 m/s) |
| `the-warudo` | arms out low, palms up, fingers spread | float 0.45 m, "ZA WARUDO!" over the head, then time stops (at least 3 s, as long as you hold it) |

### Time stop (`timestop.js`)

A `ShaderPass` after bloom with phases `off → burst → stopped → resume → off`:
a colour-inverting sphere bursts from the player and collapses (0.25 + 0.55 + 0.35 s), the world
turns grey-violet with a vignette and a tick every second, and on release colour floods back from
the player (0.7 s). While `frozen`, `fx.timeScale = 0` (bullets, sparks, dust hang in the air) and
the world's animation clock stops; the stopper still moves. In multiplayer, everyone else is frozen
(see [multiplayer.md](multiplayer.md)).

## Avatar (`character.js`)

An articulated mannequin built from capsules, every segment a pivot whose rest direction points
down. Big hands (×2.5, with jointed fingers) so finger poses read from behind; arms slightly short
to match. `update(dt, state)` blends procedural animation (walk cycle, crouch, block, cast, sword
attack curve, shout) with the tracked pose (`trackWeight` eases in when a pose is present).
`palmRay(side, maxTilt)` gives where beams and bullets leave a hand. `snapshot()` /
`applySnapshot()` serialise every joint for multiplayer; `tint(color)` recolours other players.

## World (`world.js`)

`createWorld(scene)` builds everything procedurally (no textures to download): gradient sky with
twinkling stars, exponential fog, a canvas-textured forest floor, instanced conifers out to 420 m
with a 9 m clearing, and a campfire at the origin (flickering light that casts soft shadows,
flames, embers, smoke, logs, backpacks). It returns `collide(pos, r)` (pushes the player out of tree trunks and the campfire props),
`clipCamera(target, cam)`, `update(t, playerPos)` and `fire`. The compass shows the fire as a beacon.

## Effects (`effects.js`)

`Effects` owns short-lived items updated in `update(dt)`: `beam` (laser), `thruster` (repulsor
flame), `bullet`, `sparks`, `spell`, `shockwave`, `dust`, `text` (sprite, e.g. ZA WARUDO and name
tags) and `removeText`. Beams and thrusters are keyed (`'left'`, `'<peerId>:L'`…): call them every
frame with a ray, or with `null` to hide.

## HUD

- Top: brand, compass (fire beacon), FPS, pose model timing, position, heading.
- Bottom: HP, MP, SP bars. HP regenerates 0.03/s; SP drains while sprinting and on jumps.
- Feed: short log lines (`log(text, kind)` in `main.js`), and `#guide` for calibration / capture
  prompts.
- Side panel: webcam with overlay, source / mode / hands selectors, Recalibrate, recorders (dev),
  Capture pose, Action bus, Multiplayer, Poses, Tuning, Gestures help.
