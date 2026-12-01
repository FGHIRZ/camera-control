"""Offline hand-detection bench: how often do we get a hand, per crop strategy, on a recorded session.

Replays the session's webcam video through MediaPipe Hands (the same palm detector + landmark network
as the browser's HandLandmarker) and crops around the body wrists that were recorded live, exactly
like src/hands.js BrowserHands does. Variants change one thing at a time.

    research/server/.venv/Scripts/python.exe -u research/server/handroi.py research/recordings/<session>.json [--body obt-v0.4.0] [--only reach,hands]

Scored on video frames where the body model sees the wrist (visibility > 0.5, inside the image):
  hit%   a hand was returned for that side and its wrist lies within 0.15 (image units) of the body wrist
  bad%   a hand was returned but far from the body wrist (wrong hand / false positive)
  ms     detection time per frame (both sides)
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import mediapipe as mp

L_EL, R_EL, L_WR, R_WR = 13, 14, 15, 16
ROI = 256


def crop_box(im, side, W, H, scale=2.4, push=0.45, min_frac=0.16):
    e, w = (L_EL, L_WR) if side == "left" else (R_EL, R_WR)
    wr, el = im[w], im[e]
    if wr[3] < 0.3 or not (-0.05 < wr[0] < 1.05 and -0.05 < wr[1] < 1.05):
        return None
    fx, fy = (wr[0] - el[0]) * W, (wr[1] - el[1]) * H
    L = float(np.hypot(fx, fy))
    size = min(max(L * scale, H * min_frac), H)
    cx, cy = wr[0] * W + fx * push, wr[1] * H + fy * push
    return cx - size / 2, cy - size / 2, size


def cut(frame, box, out=ROI):
    x0, y0, s = box
    k = out / s
    M = np.float32([[k, 0, -x0 * k], [0, k, -y0 * k]])
    return cv2.warpAffine(frame, M, (out, out), flags=cv2.INTER_LINEAR, borderValue=(0, 0, 0))


def enhance(img, mode):
    """Brighten/contrast a hand crop before detection. 'auto': stretch the crop's own levels (what a
    canvas can do cheaply: per-crop min/max -> 0..255 with a gamma toward the mid-tones)."""
    if not mode:
        return img
    if mode == "clahe":
        lab = cv2.cvtColor(img, cv2.COLOR_RGB2LAB)
        lab[..., 0] = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(4, 4)).apply(lab[..., 0])
        return cv2.cvtColor(lab, cv2.COLOR_LAB2RGB)
    if mode == "auto":
        g = img.mean(2)
        lo, hi = np.percentile(g, 2), np.percentile(g, 98)
        x = np.clip((img.astype(np.float32) - lo) / max(hi - lo, 1), 0, 1)
        m = float(np.clip((g.mean() - lo) / max(hi - lo, 1), 0.05, 0.95))
        gamma = np.log(0.5) / np.log(m)  # move the crop's mean to mid-grey
        return (255 * x ** gamma).astype(np.uint8)
    raise ValueError(mode)


class Variant:
    """One crop strategy. track=True keeps MediaPipe's own frame-to-frame tracking (like VIDEO mode)."""

    def __init__(self, name, track=True, scale=2.4, push=0.45, follow=False, roi=ROI, min_det=0.35, min_trk=0.3, enh=None):
        self.enh = enh
        self.name, self.scale, self.push, self.follow, self.roi = name, scale, push, follow, roi
        mk = lambda: mp.solutions.hands.Hands(static_image_mode=not track, max_num_hands=1, model_complexity=1,
                                             min_detection_confidence=min_det, min_tracking_confidence=min_trk)
        self.h = {"left": mk(), "right": mk()}
        self.prev = {"left": None, "right": None}  # last detected hand box (image units) for follow mode
        self.ms = 0.0

    def detect(self, rgb, im, W, H):
        out = {}
        t0 = time.perf_counter()
        for side in ("left", "right"):
            box = crop_box(im, side, W, H, self.scale, self.push)
            if self.follow and self.prev[side] is not None and box is not None:
                # Centre on where the hand was last frame (landmarks), sized by the body crop: the body
                # wrist lags/jitters in fast motion, the hand's own last position is a better guess.
                px, py, ps = self.prev[side]
                bx, by, bs = box
                s = max(bs, ps * 1.6)
                box = (px - s / 2, py - s / 2, s)
            if box is None:
                self.prev[side] = None
                continue
            res = self.h[side].process(enhance(cut(rgb, box, self.roi), self.enh))
            if res.multi_hand_landmarks:
                x0, y0, s = box
                pts = np.array([[x0 + p.x * s, y0 + p.y * s] for p in res.multi_hand_landmarks[0].landmark])
                out[side] = pts / [W, H]
                lo, hi = pts.min(0), pts.max(0)
                c = (lo + hi) / 2
                self.prev[side] = (c[0], c[1], float(max(hi - lo)))
            else:
                self.prev[side] = None
        self.ms += (time.perf_counter() - t0) * 1000
        return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("session")
    ap.add_argument("--body", default=None, help="take body wrists from <session>.<body>.json (e.g. obt-v0.4.0)")
    ap.add_argument("--only", default=None, help="comma-separated phases to score")
    ap.add_argument("--variants", default="live,static,static-big,follow,static-follow")
    ap.add_argument("--max-seconds", type=float, default=900)
    ap.add_argument("--side", default="left,right", help="score only these sides")
    args = ap.parse_args()
    S = json.loads(Path(args.session).read_text())
    vt0 = S.get("vt0") or 0
    body_file = Path(args.session).with_name(Path(args.session).stem + f".{args.body}.json") if args.body else Path(args.session)
    B = json.loads(body_file.read_text()) if args.body else S
    # (video time, phase, image landmarks) per pose frame, from the session (phases) + body file (landmarks).
    sf = [f for f in S["frames"] if f.get("pose")]
    bf = [f for f in B["frames"] if f.get("pose")]
    poses = [((f["pose"].get("vt") or 0) - vt0, f["phase"], np.array(g["pose"]["image"], float)) for f, g in zip(sf, bf)
             if f["pose"].get("vt") is not None]
    if not poses[0][2].shape[1] >= 4:
        sys.exit("image landmarks need visibility")
    only = set(args.only.split(",")) if args.only else None

    all_v = {
        "live": dict(track=True),
        "static": dict(track=False),
        "static-big": dict(track=False, scale=3.2),
        "follow": dict(track=True, follow=True),
        "static-follow": dict(track=False, follow=True),
        "static-big-follow": dict(track=False, scale=3.2, follow=True),
        "static-lowconf": dict(track=False, min_det=0.2),
        "static-roi192": dict(track=False, roi=192),
        "static-push0.6": dict(track=False, push=0.6),
        "live-auto": dict(track=True, enh="auto"),
        "live-clahe": dict(track=True, enh="clahe"),
    }
    V = [Variant(n, **all_v[n]) for n in args.variants.split(",")]
    cap = cv2.VideoCapture(str(Path(args.session).with_suffix(".webm")))
    W, H = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    stats = {v.name: {} for v in V}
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
        for v in V:
            got = v.detect(rgb, im, W, H)
            if only and phase not in only:
                continue
            for side, wi in (("left", L_WR), ("right", R_WR)):
                if side not in args.side:
                    continue
                wr = im[wi]
                if wr[3] < 0.5 or not (0 < wr[0] < 1 and 0 < wr[1] < 1):
                    continue
                d = stats[v.name].setdefault(phase, [0, 0, 0])
                d[0] += 1
                if side in got:
                    near = np.hypot(*(got[side][0] - wr[:2])) < 0.15
                    d[1 if near else 2] += 1
        if n % 300 == 0:
            print(f"  {n} frames, video {vt:.0f}s, {time.time() - t_start:.0f}s elapsed", flush=True)
    print(f"\n{n} frames ({W}x{H}); body wrists from {body_file.name}")
    phases = list(dict.fromkeys(p for p in (x[1] for x in poses) if not only or p in only))
    print("variant".ljust(18) + "".join(f"{'hit% ALL':>10}{'bad%':>6}{'ms':>6}") + "".join(f"{p[:9]:>10}" for p in phases))
    for v in V:
        st = stats[v.name]
        tot = np.sum([x for x in st.values()], axis=0) if st else np.zeros(3)
        row = f"{v.name:<18}{100 * tot[1] / max(tot[0], 1):>10.1f}{100 * tot[2] / max(tot[0], 1):>6.1f}{v.ms / max(n, 1):>6.1f}"
        row += "".join(f"{100 * st[p][1] / st[p][0]:>10.0f}" if p in st and st[p][0] else f"{'—':>10}" for p in phases)
        print(row)


if __name__ == "__main__":
    main()
