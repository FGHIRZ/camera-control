# Project progress

Coordination file for the people on this project and their Claude sessions.
Each person works with their own Claude subscription: this file is the only shared memory.
Read it at the start of a session, and update it in the same commit as your work.

Technical detail (measurements, tuning choices, benchmark results) stays in
[`research/APPROACH.md`](research/APPROACH.md). This file only records **who is doing what, what
changed and what is left to do**, with a pointer to the APPROACH.md section when there is one.

## Who

| Person | GitHub | Role |
|---|---|---|
| Paul Courau | `fghirz` | Co-developer (wrote the first prototype) |
| Erwan | `everzat` | Co-developer |

## In progress

One row per open piece of work. Add yours before you start, remove it when done (and log the
result in the journal). This keeps two Claude sessions from working on the same thing.

| Work | Who | Branch | Since | Notes |
|---|---|---|---|---|

## Next steps

Ideas and tasks nobody has taken yet. To take one, move it to "In progress".

- Hands drop in fast swings (motion blur): try a shorter webcam exposure via the camera's
  `exposureMode` / `exposureTime` constraints (APPROACH.md, "Hands without a palm detector").
- Multiplayer: no TURN server, so very strict networks cannot connect (APPROACH.md, "Multiplayer").
- Pose book: squat-like poses get confused with standing when facing the camera
  (APPROACH.md, "Pose book").
- Latency (> 1 s reported) and tracking drops: first run the five-minute check in
  [`research/LATENCY_REVIEW.md`](research/LATENCY_REVIEW.md) (does the 2D overlay lag, or only the
  avatar / powers / walking?), then follow its prioritised list.
- Original goal, not started: the Skyrim bridge (virtual ViGEm gamepad, APPROACH.md section 3).

## Journal

Newest first. One entry per work session or notable commit: date, who, what was done, and what
the other person needs to know (files touched, gotchas, anything broken).

### 2026-12-01 · Erwan (latency review)
- `research/LATENCY_REVIEW.md`: research and diagnosis only, no code changed. The > 1 s latency is
  most likely local: either delays built into the action layer (3 steps to start walking,
  0.3 s pose hold, hand re-acquire and debouncing add up to ~0.7-1 s), or GPU oversubscription
  (five MediaPipe WebGL graphs, one per worker, plus a shadow-casting point light). It includes a
  five-minute check to tell them apart, a comparison of browser models / runtimes / filters
  (RTMW, open-body-tracker, LiteRT.js, onnxruntime-web, MediaStreamTrackProcessor) and a
  prioritised list. Nothing was measured live: whoever has the webcam, please run the check.

### 2026-12-01 · Erwan (diagrams)
- `docs/diagrams.md`: Mermaid diagrams (rendered by GitHub): system context, module import graph,
  per-frame data flow, sequence diagrams (camera start, one camera frame, hand pipeline, pose
  capture, a pose triggering a power, multiplayer join / state / hit, shared time stop), state
  machines (calibration, time stop, hand status, Play-mode movement) and the research loop. All 15
  checked with mermaid 11.4.1. Linked from `docs/README.md`. Update them when you change the flow.

### 2026-12-01 · Erwan (docs)
- New `docs/` folder: technical documentation of the whole project (`docs/README.md` index,
  `architecture.md`, `tracking.md`, `gameplay.md`, `multiplayer.md`, `development.md`). Describes the
  code as it is; links to APPROACH.md for the measured reasons instead of copying them. No code changed.
- `README.md` layout and `CLAUDE.md` "Layout" now point to `docs/`. When you change how something
  works, update the matching page.
- `docs/development.md`, "Known stale references", lists a few outdated mentions found while reading (`pose_server.py` docstring, the
  Gestures help card).
- APPROACH.md: "Phone in hand" marked as removed (`src/objects.js` no longer exists), "Replay
  viewer" now points to `research/replay.html` / `research/replay.js`.

### 2026-12-01 · Paul (later)
- `CLAUDE.md`: we now commit and push **directly to `main`**, no branches or pull requests.
  `git pull --rebase` before starting and before pushing, never force-push.
- RTMPose hand bench concluded: it doesn't fix the hand drops (they come from motion blur and the
  crop missing the hand in fast swings), so MediaPipe Hands stays. Details in APPROACH.md,
  "Hands without a palm detector".

### 2026-12-01 · Erwan
- Added this `PROGRESS.md`, and a "Coordination" section in `CLAUDE.md` asking every Claude
  session to read it first and update it in each commit.

### 2026-12-01 · Paul
- `e69688c` `CLAUDE.md` (project notes and rules for every Claude) and the `@claude` GitHub
  workflow (`.github/workflows/claude.yml`, needs an `ANTHROPIC_API_KEY` or
  `CLAUDE_CODE_OAUTH_TOKEN` repo secret).
- `f0bffa2` Research: RTMPose-m hand vs MediaPipe Hands bench (`research/server/handrtm.py`).
- `ea72f72` World: night forest with a campfire in the centre (`src/world.js`). Players spawn
  around the fire, the compass points to it.
- `7bfd563` Room-based multiplayer, peer-to-peer with no server (Trystero / WebRTC,
  `src/multiplayer.js`). Bullets and lasers deal damage, ZA WARUDO freezes the whole room.
- `6644197` README: link to the live site (https://fghirz.github.io/camera-control/).
- `d262731` First commit: webcam-driven sandbox (MediaPipe tracking, avatar, "the room is the
  joystick" movement, laser / flight / shooting / time-stop powers, pose book, `research/`
  folder). The full design history is in APPROACH.md.
