"""Hands without a palm detector: RTMPose-m hand (OpenMMLab, ONNX) on the body-wrist crop vs MediaPipe Hands.

MediaPipe Hands only returns a hand once its palm detector fires. RTMPose is "top-down": given a crop it
always returns 21 points plus a confidence per point, so the question is whether those points are right
on the frames where MediaPipe returns nothing.

    research/server/.venv/Scripts/python.exe -u research/server/handrtm.py research/recordings/<session>.json [--dump 40]

Per frame and side where the body sees the wrist (as handroi.py):
  mp%      MediaPipe (live variant: same crop as the browser, tracking on) returned a hand near the wrist
  rtm@T%   RTMPose mean point score >= T
  agree    when both have a hand: median point distance / hand size (wrist -> middle knuckle), and
           the share of points within 0.2 hand sizes of MediaPipe's (PCK@0.2)
  rescue%  frames MediaPipe missed where RTMPose is confident (>= the chosen threshold)
--dump N saves N crops of MediaPipe misses with RTMPose's points drawn (scratch dir), to eyeball them.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

import torch  # noqa: F401  (loads the CUDA DLLs onnxruntime-gpu needs)
import onnxruntime as ort
import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
from handroi import crop_box, cut, Variant, L_WR, R_WR  # noqa: E402

MODEL = Path(__file__).resolve().parents[1] / "models" / "rtmpose-hand" / "rtmpose-m-hand.onnx"
MEAN = np.array([123.675, 116.28, 103.53], np.float32)
STD = np.array([58.395, 57.12, 57.375], np.float32)
EDGES = [(0, 1), (1, 2), (2, 3), (3, 4), (0, 5), (5, 6), (6, 7), (7, 8), (0, 9), (9, 10), (10, 11), (11, 12),
         (0, 13), (13, 14), (14, 15), (15, 16), (0, 17), (17, 18), (18, 19), (19, 20)]


class RTMHand:
    def __init__(self, scale=2.4, push=0.45):
        self.s = ort.InferenceSession(str(MODEL), providers=["CUDAExecutionProvider", "CPUExecutionProvider"])
        self.scale, self.push, self.ms = scale, push, 0.0

    def run(self, crops):
        """crops: list of 256x256 RGB uint8 -> (pts [n,21,2] in 0..1 crop units, score [n,21])"""
        x = ((np.stack(crops).astype(np.float32) - MEAN) / STD).transpose(0, 3, 1, 2)
        t0 = time.perf_counter()
        sx, sy = self.s.run(None, {"input": np.ascontiguousarray(x)})
        self.ms += (time.perf_counter() - t0) * 1000
        px, py = sx.argmax(-1) / 2.0, sy.argmax(-1) / 2.0  # simcc_split_ratio 2 -> input pixels
        score = np.minimum(sx.max(-1), sy.max(-1))
        return np.stack([px, py], -1) / 256.0, score


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("session")
    ap.add_argument("--max-seconds", type=float, default=900)
    ap.add_argument("--scales", default="2.4,1.8", help="RTMPose crop sizes (x forearm length) to try")
    ap.add_argument("--thr", type=float, default=0.5)
    ap.add_argument("--dump", type=int, default=0)
    ap.add_argument("--dump-dir", default=os.environ.get("DUMP_DIR", "handrtm_dump"))
    args = ap.parse_args()

    S = json.loads(Path(args.session).read_text())
    vt0 = S.get("vt0") or 0
    poses = [((f["pose"].get("vt") or 0) - vt0, f["phase"], np.array(f["pose"]["image"], float))
             for f in S["frames"] if f.get("pose") and f["pose"].get("vt") is not None]
    mp_live = Variant("live", track=True)
    scales = [float(s) for s in args.scales.split(",")]
    rtm = RTMHand()
    cap = cv2.VideoCapture(str(Path(args.session).with_suffix(".webm")))
    W, H = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    THR = [0.3, 0.4, 0.5, 0.6, 0.7]
    # per scale: rows of (phase, mp_hit, score_mean, med_err or nan, pck or nan)
    rows = {s: [] for s in scales}
    dumped, dump_dir = 0, Path(args.dump_dir)
    if args.dump:
        dump_dir.mkdir(parents=True, exist_ok=True)
    k, n, t_start = 0, 0, time.time()
    while True:
        ok, frame = cap.read()
        if not ok or time.time() - t_start > args.max_seconds:
            break
        vt = cap.get(cv2.CAP_PROP_POS_MSEC) / 1000
        while k + 1 < len(poses) and abs(poses[k + 1][0] - vt) <= abs(poses[k][0] - vt):
            k += 1
        pvt, phase, im = poses[k]
        if abs(pvt - vt) > 0.1:
            continue
        n += 1
        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        got = mp_live.detect(rgb, im, W, H)  # runs every frame so MediaPipe's tracking state stays realistic
        for side, wi in (("left", L_WR), ("right", R_WR)):
            wr = im[wi]
            if wr[3] < 0.5 or not (0 < wr[0] < 1 and 0 < wr[1] < 1):
                continue
            mp_pts = got.get(side)
            mp_hit = mp_pts is not None and np.hypot(*(mp_pts[0] - wr[:2])) < 0.15
            boxes, crops = [], []
            for sc in scales:
                b = crop_box(im, side, W, H, sc, 0.45)
                if b is None:
                    break
                boxes.append(b); crops.append(cut(rgb, b))
            if len(boxes) < len(scales):
                continue
            pts, score = rtm.run(crops)
            for i, (sc, b) in enumerate(zip(scales, boxes)):
                x0, y0, s = b
                p_img = (pts[i] * s + [x0, y0]) / [W, H]
                err = pck = np.nan
                if mp_hit:
                    size = np.hypot(*((mp_pts[9] - mp_pts[0]) * [W, H])) + 1e-6
                    d = np.hypot(*((p_img - mp_pts) * [W, H]).T) / size
                    err, pck = float(np.median(d)), float((d < 0.2).mean())
                rows[sc].append((phase, mp_hit, float(score[i].mean()), err, pck))
                if i == 0 and args.dump and not mp_hit and dumped < args.dump and n % 3 == 0:
                    img = cv2.cvtColor(crops[0], cv2.COLOR_RGB2BGR).copy()
                    q = (pts[0] * 256).astype(int)
                    for a, c in EDGES:
                        cv2.line(img, tuple(q[a]), tuple(q[c]), (0, 255, 255), 1)
                    for j, pnt in enumerate(q):
                        cv2.circle(img, tuple(pnt), 2, (0, 255, 0) if score[0][j] >= args.thr else (0, 0, 255), -1)
                    cv2.putText(img, f"{phase} {side} s={score[0].mean():.2f}", (4, 14), cv2.FONT_HERSHEY_SIMPLEX, 0.4, (255, 255, 255), 1)
                    cv2.imwrite(str(dump_dir / f"{dumped:03d}_{phase}_{side}.jpg"), img)
                    dumped += 1
        if n % 300 == 0:
            print(f"  {n} frames, video {vt:.0f}s, {time.time() - t_start:.0f}s elapsed", flush=True)

    print(f"\n{n} frames ({W}x{H}) of {Path(args.session).name}; MediaPipe {mp_live.ms / max(n, 1):.1f} ms/frame, "
          f"RTMPose {rtm.ms / max(n, 1):.1f} ms/frame (both sides, {len(scales)} crops each)")
    for sc in scales:
        R = rows[sc]
        if not R:
            continue
        mp_hit = np.array([r[1] for r in R]); sc_ = np.array([r[2] for r in R])
        err = np.array([r[3] for r in R]); pck = np.array([r[4] for r in R])
        print(f"\ncrop {sc}x forearm: {len(R)} wrist-visible side-frames")
        print(f"  MediaPipe hit {100 * mp_hit.mean():.1f}%   RTMPose score >= " +
              "  ".join(f"{t}: {100 * (sc_ >= t).mean():.0f}%" for t in THR))
        print(f"  agreement when MediaPipe has the hand: median err {np.nanmedian(err):.2f} hand sizes, "
              f"PCK@0.2 {100 * np.nanmean(pck):.0f}%  (score there: median {np.median(sc_[mp_hit]):.2f})")
        miss = ~mp_hit
        print(f"  MediaPipe misses: {miss.sum()}; RTMPose confident on " +
              "  ".join(f">={t}: {100 * (sc_[miss] >= t).mean():.0f}%" for t in THR) +
              f"  (score there: median {np.median(sc_[miss]) if miss.any() else float('nan'):.2f})")
        phases = list(dict.fromkeys(r[0] for r in R))
        print("  per phase   " + "".join(f"{p[:10]:>11}" for p in phases))
        for name, f in (("mp hit%", lambda m, s: m.mean()), (f"rtm>={args.thr}%", lambda m, s: (s >= args.thr).mean()),
                        ("either%", lambda m, s: (m | (s >= args.thr)).mean())):
            line = f"  {name:<12}"
            for p in phases:
                sel = np.array([r[0] == p for r in R])
                line += f"{100 * f(mp_hit[sel], sc_[sel]):>11.0f}"
            print(line)
    if args.dump:
        print(f"\ndumped {dumped} MediaPipe-miss crops to {dump_dir.resolve()}")


if __name__ == "__main__":
    main()
