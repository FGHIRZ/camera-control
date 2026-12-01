# Diagrams

Architecture graphs, module dependencies, sequence diagrams and state machines, in
[Mermaid](https://mermaid.js.org/) (GitHub renders them). The text pages explain the details:
[architecture](architecture.md), [tracking](tracking.md), [gameplay](gameplay.md),
[multiplayer](multiplayer.md), [development](development.md).

Contents:

1. [System context](#1-system-context)
2. [Module dependencies](#2-module-dependencies)
3. [Per-frame data flow](#3-per-frame-data-flow)
4. [Sequence: starting the camera](#4-sequence-starting-the-camera)
5. [Sequence: one camera frame, from webcam to screen](#5-sequence-one-camera-frame-from-webcam-to-screen)
6. [Sequence: hand pipeline](#6-sequence-hand-pipeline)
7. [Sequence: capturing a pose](#7-sequence-capturing-a-pose)
8. [Sequence: a pose triggers a power](#8-sequence-a-pose-triggers-a-power)
9. [Sequence: multiplayer join, state and a bullet hit](#9-sequence-multiplayer-join-state-and-a-bullet-hit)
10. [Sequence: shared time stop](#10-sequence-shared-time-stop)
11. [State machines](#11-state-machines)
12. [Research loop](#12-research-loop)

## 1. System context

What runs where. Everything the player needs is in the browser tab; the dashed parts are
research-only (localhost or `?dev`).

```mermaid
flowchart LR
  subgraph Player["Player's machine"]
    cam["Webcam"]
    subgraph Tab["Browser tab (Chrome / Edge)"]
      page["Page: main.js and game modules<br/>Three.js rendering"]
      w1["Worker: Pose Landmarker"]
      w2["Workers: Hand Landmarker x3"]
      w3["Worker: Face Landmarker"]
    end
    srv["serve.py<br/>(dev: saves poses, recordings)"]
    ps["research/server pose_server.py<br/>ws://127.0.0.1:8765"]
  end
  pages["GitHub Pages<br/>static files from main"]
  cdn["jsDelivr CDN<br/>three, tasks-vision, trystero"]
  gcs["Google storage<br/>MediaPipe .task models"]
  nostr["Public Nostr relays<br/>(peer discovery only)"]
  peer["Other players' tabs"]

  cam --> page
  pages -->|"index.html, src/, poses/"| page
  cdn --> page
  gcs --> w1 & w2 & w3
  page <-->|"ImageBitmap / landmarks"| w1 & w2 & w3
  page <-.->|"signalling"| nostr
  page <-->|"WebRTC data channels"| peer
  page -.->|"POST poses, recordings"| srv
  page -.->|"raw RGB frames / skeleton"| ps
```

## 2. Module dependencies

Static imports between the modules in `src/` (`main.js` imports almost everything; arrows point
from the importer to the imported module). External libraries in hexagons; `pose.js` re-exports
`LM` and `BONES` from `landmarks.js`.

```mermaid
flowchart TD
  main["main.js"]

  subgraph Tracking
    pose["pose.js"]
    mpclient["mpclient.js"]
    mpworker["mpworker.js (Worker)"]
    rootsolve["rootsolve.js"]
    filters["filters.js"]
    hands["hands.js"]
    handstate["handstate.js"]
    handphysics["handphysics.js"]
    handmotion["handmotion.js"]
    face["face.js"]
    bodysolver["bodysolver.js"]
    calibration["calibration.js"]
    depth["depth.js"]
    recorder["recorder.js"]
  end

  subgraph Game
    gestures["gestures.js"]
    locomotion["locomotion.js"]
    powers["powers.js"]
    posebook["posebook.js"]
    character["character.js"]
    world["world.js"]
    effects["effects.js"]
    timestop["timestop.js"]
    multiplayer["multiplayer.js"]
  end

  landmarks["landmarks.js"]
  three{{"three"}}
  tasks{{"@mediapipe/tasks-vision"}}
  trystero{{"trystero (lazy)"}}
  ort{{"onnxruntime-web (lazy)"}}
  tfjs{{"transformers.js (lazy)"}}

  main --> pose & hands & bodysolver & recorder & depth & face & calibration
  main --> gestures & locomotion & powers & posebook & timestop & multiplayer & character & world & effects
  main --> three

  pose --> mpclient & filters & rootsolve & landmarks
  pose -.-> ort
  hands --> mpclient & handstate & landmarks
  face --> mpclient & landmarks
  mpclient -.->|"new Worker"| mpworker
  mpworker --> tasks
  handstate --> filters & handphysics & handmotion & landmarks
  bodysolver --> landmarks
  calibration --> landmarks
  depth -.-> tfjs

  gestures --> landmarks
  locomotion --> landmarks
  powers --> landmarks
  posebook --> landmarks
  character --> landmarks & three
  multiplayer --> character & three
  multiplayer -.-> trystero
  world --> three
  effects --> three
  timestop --> three
```

Modules with no DOM or Three.js dependency (so the Node benches can run them):
`bodysolver`, `filters`, `handstate`, `handphysics`, `handmotion`, `locomotion`, `powers`,
`posebook`, `gestures` (except `KeyboardInput`), `rootsolve`, `landmarks`.

## 3. Per-frame data flow

What `frame()` in `main.js` pulls from where, and who consumes each result. Rounded boxes are data.

```mermaid
flowchart LR
  video["webcam video"]

  subgraph Perception
    src["body source<br/>pose.js detect()"]
    bh["BrowserHands<br/>detect(pose)"]
    hs["HandState<br/>update(raw, dt, pose)"]
    bf["BrowserFace<br/>detect(pose)"]
  end

  pose(["pose<br/>image, world, root, raw"])
  handsOut(["hands<br/>world, gesture, ext, stale"])
  head(["head axes"])

  video --> src --> pose
  video --> bh
  pose -->|"wrist crops"| bh --> hs --> handsOut
  pose -->|"head crop"| bf --> head
  video --> bf

  subgraph Decide["Actions"]
    cal["Calibrator"]
    ge["GestureEngine"]
    lo["Locomotion<br/>(Play mode)"]
    kb["KeyboardInput<br/>(other modes)"]
  end
  pose --> cal & ge & lo
  cal -->|"proportions"| solver
  cal -->|"baseline"| ge
  actions(["actions<br/>moveY, turn, sprint, jump…"])
  lo --> actions
  ge --> kb --> actions

  rules["game rules in main.js<br/>velocity, gravity, lift, stamina"]
  actions --> rules --> player(["player state"])

  solver["BodySolver<br/>update / sample"]
  pose -->|"raw"| solver --> skel(["avatar skeleton"])

  hero["Character<br/>update / applyMirror / applyHand"]
  skel & handsOut & head & player --> hero

  pw["Powers (laser)"]
  pb["PoseBook"]
  pe["poseEffects + powerState"]
  pose & handsOut --> pw & pb
  pb --> pe
  pe -->|"flying, shooting, warudo"| rules
  pw & pe --> fx["Effects"]
  pe --> ts["TimeStop"]

  mp["Multiplayer"]
  player & hero --> mp
  pe -->|"shot, warudo"| mp

  render["EffectComposer<br/>Render, Bloom, TimeStop, Output"]
  hero & fx & ts & mp --> render
  world["World"] --> render
```

## 4. Sequence: starting the camera

Clicking *Enable camera* on the intro card.

```mermaid
sequenceDiagram
  actor U as Player
  participant M as main.js
  participant P as pose.js
  participant C as MPWorker (mpclient.js)
  participant W as mpworker.js
  participant H as BrowserHands / BrowserFace
  participant K as Calibrator
  participant L as Locomotion

  U->>M: click "Enable camera"
  M->>P: startCamera(video)
  P->>U: getUserMedia permission prompt
  U-->>P: allow
  P-->>M: video playing
  par hands and head load in the background
    M->>H: ensureBrowserHands(), ensureBrowserFace()
    H->>C: init({left, right, full}) / init({face})
    C->>W: one Worker per model, "init"
    W-->>C: "ready" (GPU or CPU delegate)
  and body source
    M->>P: selectSource("mp-full") → createSource()
    P->>C: init({pose})
    C->>W: "init"
    W-->>C: "ready"
    C-->>P: delegates
    P-->>M: source ready
  end
  M->>M: bodySolver tuning for the model family, reset()
  M->>K: start() → step "frame"
  M->>L: reset()
  Note over M: if the source fails: retry with the fallback (mp-full) or show the error
```

## 5. Sequence: one camera frame, from webcam to screen

The render loop runs at ~60 Hz; camera results land at ~20-30 Hz. `detect()` never waits: it starts
a job when the worker is idle and returns the latest finished result.

```mermaid
sequenceDiagram
  participant R as requestAnimationFrame
  participant M as main.js frame()
  participant S as BrowserMediaPipe
  participant W as pose worker
  participant RS as rootsolve.js
  participant B as BodySolver
  participant G as Gesture / Locomotion
  participant Ch as Character
  participant X as EffectComposer

  R->>M: frame()
  M->>S: detect()
  alt worker idle and new video frame
    S->>S: createImageBitmap(video)
    S-)W: run pose job (async)
  end
  S-->>M: latest pose (same object until a new one is published)
  W--)S: landmarks + world landmarks (a few ms later)
  S->>RS: solveRoot(world, image)
  RS-->>S: hip position in the room
  S->>S: publish(): filtered image/world/root + raw copy
  Note over S,M: the next frame() picks up the new pose

  M->>G: gestures.update(pose), locomotion.update(pose)
  G-->>M: actions
  M->>M: game rules (velocity, jump, lift, collisions)
  M->>B: update(pose.raw) only when it is a new frame
  M->>B: sample(now)
  B-->>M: skeleton at render time (predicted, glided)
  M->>Ch: update(dt, {pose, hands, head, …})
  M->>M: powers, pose book, effects, multiplayer, camera
  M->>X: composer.render()
  M->>M: HUD, overlay, compass, __prof timings
```

## 6. Sequence: hand pipeline

Per side, every time `BrowserHands` delivers a new result. Any "drop" ends that side's
measurement for this frame; the motion model then holds or relaxes the hand.

```mermaid
sequenceDiagram
  participant M as main.js
  participant BH as BrowserHands
  participant WL as hand workers (left, right, full)
  participant HS as HandState
  participant PH as HandPhysics
  participant HM as HandMotion

  M->>BH: detect(pose)
  BH->>BH: crop square around each body wrist (256 px)
  BH-)WL: crops (+ full frame only for a hand without crop)
  WL--)BH: 21 points per hand, handedness label
  BH-->>M: raw {left, right}
  M->>HS: update(raw, dt, pose)
  loop each side
    HS->>HS: near the body wrist? else drop
    HS->>PH: check(side, world, forearm)
    PH-->>HS: depth-mirror fixed / rejected / clamped
    HS->>HS: handedness label consistent? forearm roll possible? else drop
    HS->>HS: after a loss: 3 agreeing frames needed
    HS->>HM: step(side, measurement or null, forearm)
    HM-->>HS: eased palm + fingers (live, held or relaxing)
    HS->>HS: classifyHand() + 4-frame debounce
  end
  HS-->>M: hands {world, gesture, ext, stale}
```

## 7. Sequence: capturing a pose

*◎ Capture pose* on localhost.

```mermaid
sequenceDiagram
  actor U as Player
  participant M as main.js
  participant PB as PoseBook
  participant SV as serve.py

  U->>M: Capture pose, name + description, Start
  loop 5 s countdown
    M->>U: "GET INTO YOUR POSE · n"
  end
  M->>PB: startCapture()
  loop 2 s, every render frame
    M->>PB: update(pose, hands) → poseFeatures() stored
  end
  M->>M: photo (video + skeleton overlay) at 1 s
  M->>PB: finishCapture({name, description, source, photo})
  PB->>PB: buildTemplate(): mean direction + tolerance per feature, finger rules
  PB->>SV: POST poses/<id>.jpg
  PB->>SV: POST poses/<id>.json
  SV->>SV: write files, rewrite poses/index.json
  SV-->>PB: saved
  PB-->>M: {pose, saved, wobbly}
  M->>U: "Saved pose" (or "you moved, retake")
  Note over PB: the pose is matched live right away, even if saving failed
```

## 8. Sequence: a pose triggers a power

Example: holding the `shooter` pose with another player in the room.

```mermaid
sequenceDiagram
  actor U as Player
  participant M as main.js frame()
  participant PB as PoseBook
  participant E as poseEffects.shooter
  participant Ch as Character (hero)
  participant FX as Effects
  participant MP as Multiplayer

  U->>M: holds the finger-gun pose
  loop every frame
    M->>PB: update(pose, hands, dt)
    PB->>PB: matchTemplate(): every feature within tolerance?
  end
  PB-->>M: {id: shooter, started: true} after 0.3 s
  M->>E: start(ctx)
  E->>Ch: palmRay("right", 35)
  E->>FX: bullet(from, dir)
  E->>MP: shot(from, dir, bullet)
  MP-)MP: send "shot" event to the room
  loop while held
    M->>E: hold(ctx, dt): a bullet every 0.45 s
  end
  U->>M: drops the pose
  PB-->>M: {ended: true} after 0.25 s
  M->>E: end(ctx)
```

The laser is the same idea without the pose book: `Powers.update()` checks arms forward + open
hands each frame, and `main.js` draws `fx.beam()` from both `palmRay()`s while it is on.

## 9. Sequence: multiplayer join, state and a bullet hit

```mermaid
sequenceDiagram
  participant A as Alice's tab
  participant N as Nostr relays
  participant B as Bob's tab

  A->>A: Create room → code K7QXR, URL ?room=K7QXR
  A->>N: joinRoom(appId, "room-K7QXR") via Trystero
  B->>N: opens the invite link, joinRoom(same room)
  N-->>A: peer offer (signalling)
  N-->>B: peer answer
  A<<->>B: WebRTC data channel established
  A->>A: onPeerJoin → ensure(Bob), send state now
  B->>B: onPeerJoin → ensure(Alice), send state now

  loop 15 times per second each way
    A-)B: "st" {name, pos, heading, snapshot, flags, hp}
    B-)A: "st" {…}
    Note over A,B: remote avatars glide toward the latest snapshot
  end

  A->>A: shooter pose fires a bullet
  A-)B: "ev" shot {from, dir}
  B->>B: draws the bullet (no hit check)
  A->>A: sweeps its own bullet against Bob's capsule
  A-)B: "ev" hit {dmg 0.12, kind bullet} (to Bob only)
  B->>B: onHit: hp -= 0.12, screen shake
  opt hp reaches 0
    B-)A: "ev" ko {victim: Bob, by: Alice}
    B->>B: respawn on the 4 m ring, full hp
  end
```

## 10. Sequence: shared time stop

```mermaid
sequenceDiagram
  actor U as Alice
  participant A as Alice's main.js
  participant TA as Alice's TimeStop
  participant B as Bob's main.js
  participant TB as Bob's TimeStop

  U->>A: holds the-warudo pose
  A->>TA: begin("me")
  A-)B: "ev" warudo {on: true}
  B->>TB: begin(Alice's peer id)
  Note over TA,TB: burst: inverting sphere centred on Alice, world turns grey
  loop while stopped
    A->>A: Alice still moves, effects and world clock frozen
    B->>B: frozenByOther: no actions, powers, pose book or avatar update
  end
  U->>A: drops the pose
  A->>TA: release() (honoured after 3 s minimum)
  TA->>TA: phase "resume"
  A-)B: "ev" warudo {on: false}
  B->>TB: release(true): resume now
  Note over TA,TB: colour floods back out from Alice
```

## 11. State machines

### Guided calibration (`calibration.js`)

```mermaid
stateDiagram-v2
  [*] --> frame: start() (source ready or Recalibrate)
  frame --> neutral: head, shoulders, hips in view for 0.6 s
  neutral --> tpose: facing the camera, still, arms down for 1.5 s
  tpose --> done: arms straight out at shoulder height for 1.5 s
  done --> [*]: after 1.8 s
  frame --> frame: out of pose > 400 ms (timer restarts)
  neutral --> neutral: out of pose > 400 ms
  tpose --> tpose: out of pose > 400 ms
  note right of done
    setProportions() locks bone lengths
    locomotion forgets your spot
  end note
```

### Time stop (`timestop.js`)

```mermaid
stateDiagram-v2
  [*] --> off
  off --> burst: begin(owner)
  burst --> stopped: after 1.15 s (wind-up, expand, collapse)
  stopped --> resume: release() and minimum time reached
  resume --> burst: begin() again
  resume --> off: after 0.7 s
  note right of stopped
    frozen = true:
    fx.timeScale = 0, world clock stops
  end note
```

### One hand's status (`handstate.js` + `handmotion.js`)

```mermaid
stateDiagram-v2
  [*] --> live: first accepted measurement
  live --> held: no accepted measurement
  held --> live: measurement within 0.25 s
  held --> relaxing: lost for more than 0.25 s
  relaxing --> reacquiring: hand detected again
  reacquiring --> live: 3 consecutive frames agree (palm within 60°)
  reacquiring --> relaxing: frame rejected
  note right of held
    carried along by the forearm
  end note
  note right of relaxing
    drifts over 1 s to the hand's
    average relaxed shape
  end note
```

### Play-mode movement (`locomotion.js`)

```mermaid
stateDiagram-v2
  [*] --> learning: after calibration
  learning --> onSpot: stood still for 1 s (spot saved)
  onSpot --> walking: step toward the camera > 0.22 m
  onSpot --> backing: step back > 0.32 m
  onSpot --> turning: step sideways > 0.18 m
  walking --> running: stick > 0.9
  walking --> onSpot: back on the spot
  running --> walking: stick < 0.9
  backing --> onSpot: back on the spot
  turning --> onSpot: back on the spot
  onSpot --> jogging: knees alternate, 3+ steps in 1.2 s
  jogging --> onSpot: no step for 0.4 s
  onSpot --> learning: out of frame for 2 s
  note right of walking
    hips steer while moving;
    a hop = jump in any state
  end note
```

## 12. Research loop

How tuning decisions are made (see [development.md](development.md)).

```mermaid
flowchart LR
  rec["Record test / movement<br/>(localhost)"] --> json[("research/recordings/<br/>session.json + .webm")]
  json --> teach["teacher.py, rgbmocap_teacher.py,<br/>teachers.mjs (consensus)"]
  teach --> ref[("session.teacher*.json")]
  json --> bench["research/tools/*.mjs<br/>replay through live src/"]
  ref --> bench
  bench --> num["numbers: limb°, jitter, pops,<br/>% of phase firing…"]
  num --> change["change a tuning constant<br/>in src/"]
  change --> bench
  num --> log["new section in<br/>research/APPROACH.md"]
  json --> replay["research/replay.html<br/>see it side by side"]
```
