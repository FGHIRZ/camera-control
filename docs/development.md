# Development

Rules (commit to `main`, update `PROGRESS.md` in every commit, never commit private or licensed
data, ask before downloading big files) are in [`CLAUDE.md`](../CLAUDE.md). This page is the how-to.

## Run locally

```
python serve.py            # http://localhost:5173  (optional: python serve.py <port>)
```

Any static server can serve the game, but `serve.py` adds what the dev tools need:

- `Cache-Control: no-store` on everything, so a reload always runs the latest modules.
- `POST /poses/<name>.json|.jpg` saves captured poses and rewrites `poses/index.json`;
  `GET /poses/index.json` lists them live.
- `POST /research/recordings/<name>.json|.webm` saves test sessions (webm remuxed with ffmpeg when
  available, so the video has a duration and can be seeked).
- It listens on 127.0.0.1 only.

The webcam needs `localhost` or HTTPS.

## Dev mode and URL switches

| Switch | Effect |
|---|---|
| localhost / `127.0.0.1` / `?dev` | research options: server and open-body-tracker sources, *Record test*, *Record movement*, depth checkbox |
| `?room=CODE` | join that multiplayer room on load |
| `?video=<path.webm>` | use a recorded video instead of the webcam (looped) |
| `?mpdelegate=CPU` | run the MediaPipe models on the CPU |

## Console handles

- `window.__cc`: `gestures, player, hero, selectSource, handState, bodySolver, powers, locomotion,
  poseBook, poseEffects, timeStop, powerState, mp, fx, tracker`, and `last` (latest actions and pose).
  Examples: `__cc.locomotion.meters`, `__cc.powers.meters`, `__cc.bodySolver.stats`,
  `__cc.handState.stats`, `__cc.locomotion.T.padDeadZ = 0.3` (live tuning).
- `window.__prof`: ms per frame per stage, refreshed every 0.5 s.
- `window.__depth()`: the depth probe.

## Checking a change

There are no unit tests. Before pushing (CLAUDE.md): load the page, check the console has no
errors and the 3D view renders; *Keyboard only* is enough for anything that doesn't need tracking.
For tracking, locomotion, powers or solver changes, run the relevant bench on recorded sessions
(below) and write the numbers in a new APPROACH.md section.

## Recording sessions

On localhost, with the camera on:

- **● Record test**: 70 s guided session (`SESSION` in `recorder.js`: still, fast and slow arms,
  reach, turning, squats, legs hidden, stepping, hands).
- **● Record movement**: 60 s movement test (`MOVE_SESSION`: arms on the spot, steps in each
  direction, looking around, jogging, squats, hops).

Each saves every raw body / hand (and depth) frame, labelled with the phase, to
`research/recordings/<name>.json`, plus the webcam video as `.webm`. Recordings show real people and
are git-ignored: never commit them.

## Benchmarks (`research/tools/*.mjs`, Node)

They import the live `src/` modules and replay recordings at 60 Hz render ticks. Usage is in each
file's header comment. Most take `VARIANTS='{"name":{params}}'` or a similar env var to compare
settings.

| Tool | Measures |
|---|---|
| `bench.mjs` | avatar jitter, lag, glitches, foot slide (no teacher needed) |
| `gt.mjs` | body accuracy vs a teacher (limb angle, MPJPE) |
| `tune.mjs`, `pareto.mjs` | parameter search / accuracy-vs-smoothness grid for the solver |
| `teachers.mjs` | agreement between teachers; writes the GVHMR + ExMR consensus teacher |
| `handgt.mjs` | hand pipeline: tracking, finger curl vs teacher, pops, shake |
| `trackdiag.mjs`, `rawspikes.mjs`, `diag.mjs` | smoothness, stepping, hand loss, raw spikes, per-bone diagnostics |
| `flipcheck.mjs`, `rollcheck.mjs`, `palmcheck.mjs` | palm flips and forearm roll in raw hands |
| `kneecheck.mjs` | knees caving in / crossed legs vs the teacher |
| `locobench.mjs`, `kneephase.mjs`, `stepsig.mjs`, `swaysig.mjs` | Play-mode locomotion and the signals behind it |
| `powerbench.mjs` | laser pose per phase |
| `gesturebench.mjs` | gesture layer per phase |
| `depthcheck.mjs` | depth map vs MediaPipe z |
| `evaluate.sh` | full pipeline for one session: teacher, open-body-tracker copies, scores |

## Python pose server and teachers (`research/server/`)

Research only, Windows + NVIDIA oriented. `install.sh` (Git Bash) builds `.venv` and clones
third-party code into `vendor/`; `run.ps1` starts `pose_server.py` on `ws://127.0.0.1:8765`
(MediaPipe, InstantHMR or open-body-tracker backends). `teacher.py`, `rgbmocap_teacher.py`
(GVHMR, ExMR) and `obt_offline.py` produce offline references for a recorded session; `handroi.py`,
`handrtm.py` and `flipcause.py` are hand experiments. Model weights and the MANO / SMPL-X archives
are not in the repository and must not be (licences).

## Replay viewer

`/research/replay.html?rec=<file>&p=solver,raw&t=42.5` on the dev server plays a recording through
several pipelines side by side (precomputed at 60 Hz, instant scrubbing). Uses `research/replay.js`.

## Common tasks

### Add a pose-triggered power

1. Capture the pose on localhost (*◎ Capture pose*), with a clear name; it is saved to
   `poses/<id>.json` and recognised at once.
2. Add an entry keyed by `<id>` to `poseEffects` in `main.js` (`start`, `hold`, `end`). Put
   continuous state in `powerState` and draw continuous visuals in the frame loop.
3. If other players should see it, add a bit to the state `flags` or an event in `multiplayer.js`.
4. Commit `poses/<id>.json` (not the `.jpg`), then check the pose doesn't match the other poses'
   capture frames (APPROACH.md, "Pose effects", cross-check).

### Change tracking or solver tuning

Read the matching APPROACH.md section first, change the constant (`DEFAULTS` / `SOLVER_TUNING`,
`MOTION_DEFAULTS`, `LOCO_TUNING`, `POWER_TUNING`, `POSE_TUNING`…), measure with the bench on
several sessions, and add a short APPROACH.md section with the numbers.

### Add a body source

Add an entry to `SOURCES` in `pose.js` and a class extending `SourceBase` whose `detect()` returns
`this.last` and calls `this.publish(image, world, root, extra, hands)` with MediaPipe-33 layout.
Only `kind: 'browser'` sources appear on the public site.

## Deployment

GitHub Pages serves `main` as is (Settings → Pages → Deploy from a branch → `main`, root). A push to
`main` is a release: check it runs first. `poses/index.json` must list the committed poses (the
static host can't list a folder); `serve.py` rewrites it whenever a pose is saved.

## GitHub automation

`.github/workflows/claude.yml` runs Claude when someone with write access mentions `@claude` in an
issue, pull request or review. It needs an `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` secret.

## Known stale references

- APPROACH.md mentions `src/objects.js` ("Phone in hand") and `src/replay.js`: neither exists now
  (the replay viewer is `research/replay.js`). Older APPROACH.md entries also use pre-reorganisation
  paths, as its header note says.
- The first line of the `pose_server.py` docstring says the browser sends JPEG frames; the protocol
  below it (and `ServerSource`) uses raw RGB, JPEG is still accepted.
- The *Gestures* help card in `index.html` describes Game mode, not the default Play mode (the
  hint line under the view describes Play mode).
