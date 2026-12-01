"""Offline "teacher": pseudo ground truth for a recorded test session.

Runs InstantHMR medium with the 2-crop kinematic fit (EMDB-1 PA-MPJPE 44.4 mm, about half
MediaPipe's error) on every frame of the session's webcam video, then smooths each joint over
time with a zero-phase filter (it may look at future frames: we're offline). The result is the
reference the real-time pipelines are scored and tuned against (research/tools/bench.mjs, research/tools/gt.mjs).

    .venv\\Scripts\\python.exe -u teacher.py ..\\recordings\\session-....json [--max-seconds 300]

Writes research/recordings/<session>.teacher.json:
    { model, fps, video, frames: [ { vt, world: 33x[x,y,z] | null, hands: {left,right}: 21x[x,y,z] } ] }
vt = seconds in the webm (pose frames store vt; webm time = vt - vt0). Axes: camera (x right,
y down, z away), metres, hip-centred: same as MediaPipe's world landmarks.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "vendor" / "InstantHMR"))
from pose_server import MHR_HAND, MHR_TO_MP33  # noqa: E402


def smooth(x: np.ndarray, fps: float, cutoff_hz: float = 6.0) -> np.ndarray:
    """Zero-phase low-pass along time (axis 0); NaN gaps up to 0.3 s are interpolated first."""
    from scipy.signal import butter, filtfilt
    x = x.copy()
    t = np.arange(len(x))
    flat = x.reshape(len(x), -1)
    ok = ~np.isnan(flat[:, 0])
    if ok.sum() < 10:
        return x
    for c in range(flat.shape[1]):
        flat[:, c] = np.interp(t, t[ok], flat[ok, c])
    b, a = butter(2, cutoff_hz / (fps / 2))
    out = filtfilt(b, a, flat, axis=0).reshape(x.shape)
    # Re-blank long gaps (the teacher didn't see the person there).
    gap = np.zeros(len(x), bool)
    run = 0
    for i in range(len(x)):
        run = 0 if ok[i] else run + 1
        if run > 0.3 * fps:
            gap[i - run + 1:i + 1] = True
    out[gap] = np.nan
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("session")
    ap.add_argument("--video", help="override the video path (default: the session's .webm)")
    ap.add_argument("--model", default="medium")
    ap.add_argument("--fit", type=int, default=2)
    ap.add_argument("--detector", default="nano")
    ap.add_argument("--cutoff", type=float, default=6.0, help="smoothing low-pass cutoff (Hz)")
    ap.add_argument("--max-seconds", type=float, default=600, help="stop after this much wall time")
    args = ap.parse_args()

    sess = Path(args.session)
    meta = json.loads(sess.read_text()) if sess.suffix == ".json" and sess.exists() else {}
    video = Path(args.video) if args.video else sess.with_name(meta.get("video") or sess.stem + ".webm")
    if not video.exists():
        sys.exit(f"no video: {video}")

    from instanthmr import PosePipeline
    print(f"loading InstantHMR {args.model} fit{args.fit} …", flush=True)
    pipe = PosePipeline(args.model, fit=args.fit, device="cuda", detector=args.detector, max_persons=1, detector_stride=1)

    cap = cv2.VideoCapture(str(video))
    fps = 30.0  # replaced by the measured rate below
    n_est = 0
    vts, bodies, hands_l, hands_r = [], [], [], []
    t_start = time.time()
    i = 0
    while True:
        ok, bgr = cap.read()
        if not ok:
            break
        vt = cap.get(cv2.CAP_PROP_POS_MSEC) / 1000
        rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
        res = pipe(rgb, vt)
        body = np.full((33, 3), np.nan); hl = np.full((21, 3), np.nan); hr = np.full((21, 3), np.nan)
        if res.persons:
            p = max(res.persons, key=lambda p: p.confidence)
            j3 = np.asarray(p.joints_3d_local, dtype=np.float64)
            local = j3 - (j3[9] + j3[10]) / 2
            body = local[MHR_TO_MP33]
            hl = local[MHR_HAND["left"]]; hr = local[MHR_HAND["right"]]
        vts.append(vt); bodies.append(body); hands_l.append(hl); hands_r.append(hr)
        i += 1
        if i % 100 == 0:
            el = time.time() - t_start
            print(f"  frame {i}/{n_est or '?'}  {i / el:.1f} fps  {el:.0f}s", flush=True)
        if time.time() - t_start > args.max_seconds:
            print("time cap reached, stopping early", flush=True)
            break

    # MediaRecorder webm is variable-frame-rate (the container says 1000 fps): use the real rate.
    if len(vts) > 10:
        fps = (len(vts) - 1) / max(vts[-1] - vts[0], 1e-3)
    print(f"{len(vts)} frames, {fps:.1f} fps (from timestamps)", flush=True)
    bodies = smooth(np.array(bodies), fps, args.cutoff)
    hands_l = smooth(np.array(hands_l), fps, args.cutoff * 1.5)
    hands_r = smooth(np.array(hands_r), fps, args.cutoff * 1.5)
    r4 = lambda a: None if np.isnan(a).any() else np.round(a, 4).tolist()  # noqa: E731
    out = {"model": f"instanthmr-{args.model}-fit{args.fit}", "fps": fps, "video": video.name, "cutoff": args.cutoff,
           "frames": [{"vt": round(v, 4), "world": r4(b), "hands": {"left": r4(l), "right": r4(r)}}
                      for v, b, l, r in zip(vts, bodies, hands_l, hands_r)]}
    dst = sess.with_name(sess.stem + ".teacher.json") if sess.suffix == ".json" else video.with_suffix(".teacher.json")
    dst.write_text(json.dumps(out))
    seen = sum(f["world"] is not None for f in out["frames"])
    print(f"done: {len(out['frames'])} frames, person in {seen}, {time.time() - t_start:.0f}s -> {dst}", flush=True)


if __name__ == "__main__":
    main()
