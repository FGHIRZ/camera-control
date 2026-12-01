# Tracking latency and reliability review (2026-12-01)

Request (Erwan): research the state of the art to make body and hand tracking faster and more
reliable. Symptoms reported: **more than one second of latency**, and some loss of coherence
(jumps, tracking lost). Scope: research and diagnosis only; **no code was changed**. Nothing here
was measured live (no webcam in the review environment): the diagnosis comes from reading the code
and the numbers already in [`APPROACH.md`](APPROACH.md). Section 1 says how to confirm it in five
minutes.

Short version:

- One second is far above what the models cost here (pose ~23 ms off-thread, hands ~10-34 ms,
  APPROACH.md "Frame rate", "Default back to MediaPipe"). The delay is almost certainly **local**:
  either it is built into the action layer on purpose (step counting, hold times, debouncing), or
  the GPU is oversubscribed (five MediaPipe WebGL graphs plus a shadowed 3D scene).
- The two cases are told apart by one look: does the **2D skeleton drawn on the camera preview**
  lag your arm by about a second, or only the avatar / the powers / walking?
- No model swap fixes either cause. Model swaps are worth it later for accuracy (open-body-tracker
  is already ~2x better than MediaPipe on the body) and for hand crop placement (a whole-body model).

## 1. Where the second probably comes from

The latency chain, from light hitting the sensor to something happening in the game:

```
camera exposure + driver ──► <video> frame ──► rAF picks it up ──► worker: model ──► result
   (A: 30-200 ms)                               (B: 0-17 ms)      (C: 20-60 ms,     (lands one
                                                                   unbounded under    frame later)
                                                                   GPU contention)
 ──► body solver glide (D: outTau 0.12 s) ──► hand state (E) ──► action logic (F) ──► avatar / power
```

### Hypothesis 1 (most likely if "latency" means actions): delays built into the action layer

Each of these was a deliberate choice against false triggers, but they add up:

| Stage | Code | Built-in delay |
|---|---|---|
| Walking by jogging in place | `locomotion.js` `minSteps: 3` in `window: 1.2` s, `hold: 0.4` | Needs 3 alternating knee lifts before moving: about **0.6-1.0 s** at a normal cadence, and keeps going 0.4 s after the last step |
| Walking by stepping (room joystick) | `padDeadZ: 0.22` m, root One-Euro (1 Hz, `pose.js` `rootFilter`) | The body has to travel 22 cm and the filtered root has to follow: a few hundred ms for a normal step |
| Pose book powers (flight, finger gun, time stop) | `posebook.js` `holdStart: 0.3` | 0.3 s after the pose is *recognised* |
| Hand shape for powers | `handmotion.js` `shapeSlow: 0.25`, tip cap 0.6 m/s; `handstate.js` re-acquire 3 frames, `Stable(4)` | Fist → open hand: ~0.1-0.3 s before the eased shape crosses the threshold, plus 3 detections if the hand was lost |
| Palm flips | `flipConfirm: 0.4`, turn cap 480 °/s | A real 180° turn shows after 0.4 s, then takes ~0.375 s to rotate |
| Body | `SOLVER_TUNING.mediapipe.outTau: 0.12` + One-Euro | ~0.1-0.15 s behind the measured pose |

For a typical power (arms up, hands open, hold): ~0.1 s tracking + 0.12 s glide + ~0.2 s hand shape
+ 0.3 s hold ≈ **0.7-0.9 s**, more if a hand had dropped and must be re-acquired. For walking by
jogging in place it is about a second by design. That matches the symptom without anything being
broken.

### Hypothesis 2 (most likely if the 2D overlay itself lags): GPU oversubscription

With the defaults (MediaPipe Full, hands on, head on), the page runs **five MediaPipe graphs, each
in its own worker with its own WebGL context and its own copy of the WASM runtime**: `pose`, `face`,
`left`, `right` and `full` hands (`hands.js` initialises `full` even though it only runs when a
crop is missing). On top of that, Three.js renders with MSAA at up to 2x pixel ratio, and the
campfire is a **shadow-casting `PointLight`** (`world.js`): a point-light shadow is a cube map, so
the scene is drawn 6 extra times per frame.

All these contexts share one GPU and, in Chrome, one GPU process command stream. MediaPipe's GPU
delegate ends every inference with a read-back that waits for the GPU to finish everything queued
before it, including the 3D frame. On an integrated GPU this does not slow down gracefully; it
stalls. The project has already seen it: `pose.js` notes that the browser's JPEG encoder "stalls
~1 s while MediaPipe uses the GPU". The same queue can hold a pose result for hundreds of ms.

What protects us: every source keeps only one frame in flight (`busy` flags), so frames never
queue up in our code. What does not: the queue inside the GPU process, and `createImageBitmap`
calls that go through it.

Also worth ruling out: a GPU request that **silently runs on CPU**. MediaPipe has shipped versions
where the GPU delegate fell back to XNNPACK without an error
([mediapipe#6216](https://github.com/google-ai-edge/mediapipe/issues/6216), Python, fixed in
0.10.32). Our worker falls back to CPU itself on any error (`mpworker.js`); the camera card shows
which delegate each model got.

### Hypothesis 3: the camera itself

`startCamera` asks for 1280×720 with no frame rate. In a dim room most laptop webcams lengthen the
exposure and drop to 15 fps or less; at 7.5 fps a frame is already 133 ms old when it arrives, and
motion blur is what makes hands drop (APPROACH.md "Hands without a palm detector"). Software camera
effects (Windows Studio Effects, NVIDIA Broadcast, OBS / virtual cameras, background blur) add
whole frames of delay. `track.getSettings()` shows the real frame rate.

### Not the cause, but adds a little

Each stage starts only on a render frame when it is idle, and hands and face cut their crop from the
**last finished body pose**, so they run one body cycle behind. That costs ~50-100 ms in total, not
a second, but it is the main cause of hand drops in fast swings (the crop is where the wrist *was*).

### Five-minute check (for whoever has the webcam)

1. Open the camera card and note: body `ms` and `fps`, `hands ms`, `head ms`, the delegate shown
   (GPU or CPU). In the console: `__prof` (ms per frame per stage) and
   `document.querySelector('video').srcObject.getVideoTracks()[0].getSettings()` (real resolution
   and `frameRate`).
2. Wave one arm fast. Does the **2D skeleton on the camera preview** lag by about a second?
   - **Yes** → hypothesis 2 or 3. Untick *head*, set hands to *off*: if the lag drops, it is the GPU.
     If the preview video itself lags your real arm (film the screen and yourself with a phone, or
     show a phone stopwatch to the webcam and screenshot), it is the camera.
   - **No, only the avatar / powers / walking** → hypothesis 1. The delay is in the logic, and the
     fix is tuning, not models.
3. Note the result in PROGRESS.md so the next session starts from it.

## 2. Loss of coherence (jumps, tracking lost)

Known causes, mostly already measured in APPROACH.md:

- **Hands: crop in the wrong place during fast swings** (body wrist one cycle late) and **motion
  blur**. Fast-arm hand detection is ~50-60% whatever the crop strategy or model (RTMPose hand did
  worse). Levers: place the crop better, and shorten the exposure.
- **Hands: back/palm mirrored fits** (flips), already gated (`flipConfirm`, handedness label,
  forearm-roll veto).
- **Possible interaction (untested hypothesis)**: the left/right hand trackers run in `VIDEO` mode,
  where MediaPipe skips the palm detector and places the next region from the previous landmarks,
  *in the input image's coordinates*. Our input is a crop that moves every frame, so that remembered
  region is offset by the crop's own motion. It would show as drops or jumps exactly in fast moves.
  APPROACH.md found static detection "ties or loses" offline; a cheap extra test is to keep the crop
  still while the hand stays inside its central part.
- **Body**: MediaPipe Full is ~16° limb error against the teacher, open-body-tracker ~10°; left/right
  swaps when turning are already repaired by the solver.

## 3. State of the art usable in a browser (late 2026)

### Body and whole-body models

| Model | Output | Browser runtime | Cost / speed | For us |
|---|---|---|---|---|
| **MediaPipe Pose Landmarker** lite/full/heavy (current) | 33 pts, 2D + metric 3D | tasks-vision, WebGL or WASM | ~23 ms here (Full, off-thread) | Baseline. Tracking mode built in. Weakest accuracy of the options below |
| **open-body-tracker** (already ported: `BrowserObt`) | 23 pts, 2D + metric 3D | onnxruntime-web, WebGPU | ~15 ms on the server; detector once a second | ~2x more accurate (10° vs 16°). Blocked only by hosting the weights: check its licence with Paul before publishing them |
| **RTMW** (OpenMMLab, [arXiv 2407.08634](https://arxiv.org/abs/2407.08634)) | 133 pts whole body (body, feet, face, **hands**), 2D; RTMW3D adds 3D | ONNX (onnxruntime-web, [rtmlib-ts](https://dev.to/gohdev_1/rtmlib-ts-real-time-pose-estimation-object-detection-in-browser-with-typescript-yolo12-48ep)) or LiteRT ([RTMW-m LiteRT](https://huggingface.co/litert-community/RTMW-m-WholeBody-LiteRT)) | RTMW-m fp16 = **66 MB**; 13.3 ms on an M4 Max with LiteRT.js WebGPU (model card, self-reported); detector + pose ~60 ms on an M1 with rtmlib-ts WebGPU | One model gives body *and* hand positions, so hand crops follow the real hand. Fingers at 2-3 m are only a few pixels in a 256×192 body crop: keep MediaPipe Hands for finger shape |
| YOLO-pose (v11 / YOLO26) | 17 pts, 2D | LiteRT.js (official export), ONNX | Fast, multi-person | No 3D, no hands: only useful as a person detector |
| MoveNet | 17 pts, 2D | TF.js | Very fast | No 3D: ruled out in APPROACH.md section 1 |

### Hand models

| Model | Notes | For us |
|---|---|---|
| **MediaPipe Hand Landmarker** (current) | 21 pts + 3D, tracking mode, 85.7% found on visible wrists, ~50% in fast swings | Keep |
| RTMPose-m hand | Benched here: 28-31% found, rescues 1-2% of MediaPipe misses | Rejected (APPROACH.md) |
| WiLoR (CVPR 2025), HaMeR | Best accuracy in the wild, MANO mesh, robust to blur and occlusion, but ViT backbones that need a desktop GPU | Server / teacher only, not for players |

The common finding: **finger detail at 2-3 m is limited by pixels and blur, not by the model.**
More pixels on the hand (better crop placement, 720p or more) and less blur (shorter exposure) beat
a model change.

### Runtimes

| Runtime | Backends | Notes |
|---|---|---|
| **MediaPipe tasks-vision** (current) | WebGL GPU delegate, WASM CPU | Simple; one model per worker in the module build, so one WebGL context and one WASM heap per model |
| **onnxruntime-web** (used by `BrowserObt`) | WebGPU, WASM, WebNN (experimental) | Several models can share one WebGPU device in one worker |
| **LiteRT.js** (Google, July 2026, [blog](https://developers.googleblog.com/en/litertjs-googles-high-performance-web-ai-inference/)) | WebGPU (ML Drift), WASM (XNNPACK), WebNN (experimental) | Runs `.tflite` directly, claims up to 3x vs other web runtimes on an M4. MediaPipe `.task` files are bundles of `.tflite` models, so the landmark models could in principle run here with our own pre/post-processing. That is real work (anchors, ROI logic) and not proven: an experiment, not a plan |
| WebNN | NPU / GPU via the OS | Still experimental in Chrome/Edge; not for players yet |

### Getting frames to the models

- **`MediaStreamTrackProcessor`** ([spec](https://www.w3.org/TR/mediacapture-transform/), Chrome/Edge)
  gives a worker the webcam's `VideoFrame`s directly, each with a timestamp, without going through
  the `<video>` element or the render loop. One worker can then run body, then hands on crops taken
  from the *same* frame and the *fresh* body result, at camera rate rather than render rate.
- **`requestVideoFrameCallback`** ([web.dev](https://web.dev/articles/requestvideoframecallback-rvfc))
  fires once per new video frame with `mediaTime` and `presentedFrames` (missed frames show as
  gaps); `captureTime` is only promised for WebRTC sources, so don't rely on it for the webcam.
- Camera constraints: `frameRate: { ideal: 30 }` (or 60 when the camera has it) and, where the
  camera exposes it, `exposureMode: 'manual'` with a short `exposureTime` (already in Next steps).

### Temporal filtering

| Approach | Latency | Notes |
|---|---|---|
| **One-Euro** (current, per joint, plus glide and hand motion model) | Low, adaptive | Standard for interactive tracking; already tuned against the teacher |
| Constant-velocity Kalman / prediction | Can be negative (extrapolates) | Tried as look-ahead: overshoots at the end of fast swings (APPROACH.md). Only worth it again for the *hand crop position*, where overshoot costs nothing visible |
| Filtering in bone-angle space with fixed lengths | Same as now | The solver already locks lengths; this is where coherence comes from |
| Learned smoothers (SmoothNet and similar) | Needs a window of future frames | Offline only; adds the latency we are trying to remove |

The filters are not where the second goes (the glide is 0.12 s); the hold times and step counting
are.

## 4. Recommendations, in order

Each is small and can be measured with the existing benches before it ships.

1. **Measure first (an hour).** Run the five-minute check above, then add a latency read-out to the
   camera card: video frame time → body result → hand result → avatar → action, per stage. Without
   it every later change is a guess.
2. **If the GPU is the problem (cheap, reversible):**
   - Don't create the `full` hand worker until a crop is missing; let *head* default to off on weak
     GPUs (the avatar already falls back to the ear/shoulder estimate).
   - Cap the renderer pixel ratio at 1 while tracking, and give the campfire shadow to a
     `SpotLight` / `DirectionalLight` pointing down, or turn it off (1 shadow pass instead of 6).
   - Compare `?mpdelegate=CPU`: with five graphs, CPU (WASM SIMD, multi-thread) can beat a contended
     GPU on some laptops.
3. **If it is the action layer (tuning, measured on recordings):** lower `minSteps` to 2 and `hold`,
   lower `holdStart` (0.3 → 0.15 s), use `Stable(2)` for hand gestures, and fire powers on the raw
   hand shape while the eased shape is only for display. Score false triggers on the existing
   recordings (`research/tools/`) before and after: that trade-off is the whole decision.
4. **Camera:** request a frame rate, check `getSettings()`, try a shorter exposure, and warn the player
   in the camera card when the real frame rate is under 20 fps.
5. **Hand crop placement:** extrapolate the body wrist to the current frame's time using the solver's
   velocity, or centre the crop on the hand's own last result while it is tracked (fall back to the
   body wrist when lost). Bench with `research/server/handroi.py` on fast-arm phases (currently ~50%).
6. **One inference worker fed by `MediaStreamTrackProcessor`** (bigger change): one frame, body then
   hands then head in sequence, one GPU context. Removes the one-cycle lag of the crops and the
   five-way GPU contention. Needs a runtime that can host several models in one worker
   (onnxruntime-web or LiteRT.js) or a test of whether MediaPipe's classic (non-module) build can.
7. **Model upgrades, later:** open-body-tracker in the browser if its weights can be hosted (2x body
   accuracy, already ported); RTMW whole-body if hand crop placement remains the main cause of drops
   (66 MB download: ask before downloading or shipping it).

## Sources

- [LiteRT.js announcement, Google Developers Blog (July 2026)](https://developers.googleblog.com/en/litertjs-googles-high-performance-web-ai-inference/)
- [RTMW: Real-Time Multi-Person 2D and 3D Whole-body Pose Estimation (arXiv 2407.08634)](https://arxiv.org/abs/2407.08634)
- [RTMW-m WholeBody LiteRT model card](https://huggingface.co/litert-community/RTMW-m-WholeBody-LiteRT)
- [rtmlib-ts: RTMPose in the browser](https://dev.to/gohdev_1/rtmlib-ts-real-time-pose-estimation-object-detection-in-browser-with-typescript-yolo12-48ep)
- [WiLoR, CVPR 2025](https://arxiv.org/html/2409.12259)
- [MediaPipe issue #6216: GPU delegate silently on CPU](https://github.com/google-ai-edge/mediapipe/issues/6216)
- [MediaStreamTrack Insertable Media Processing (W3C)](https://www.w3.org/TR/mediacapture-transform/)
- [requestVideoFrameCallback (web.dev)](https://web.dev/articles/requestvideoframecallback-rvfc)
- [One-Euro filter](https://gery.casiez.net/1euro/)
