"""Do palm/back swaps line up with MediaPipe's handedness label? Replays the session video through the
same per-wrist crops as the live app (research/server/handroi.py) and, for each side, compares the palm
orientation jump between consecutive detections with whether the handedness label changed.

    research/server/.venv/Scripts/python.exe -u research/server/flipcause.py research/recordings/<session>.json [--max-seconds 600]
"""
import argparse, json, time
from pathlib import Path
import cv2, numpy as np, mediapipe as mp
from handroi import crop_box, cut, L_WR, R_WR


def palm(w, side):
    a, b = w[5] - w[0], w[17] - w[0]
    n = np.cross(a, b) if side == "right" else np.cross(b, a)
    n /= np.linalg.norm(n) + 1e-9
    f = w[9] - w[0]; f -= n * f.dot(n); f /= np.linalg.norm(f) + 1e-9
    return np.stack([f, np.cross(n, f), n], 1)


def ang(A, B):
    return np.degrees(np.arccos(np.clip((np.trace(A.T @ B) - 1) / 2, -1, 1)))


ap = argparse.ArgumentParser(); ap.add_argument("session"); ap.add_argument("--max-seconds", type=float, default=600)
args = ap.parse_args()
S = json.loads(Path(args.session).read_text()); vt0 = S.get("vt0") or 0
poses = [((f["pose"].get("vt") or 0) - vt0, np.array(f["pose"]["image"], float)) for f in S["frames"] if f.get("pose") and f["pose"].get("vt") is not None]
mk = lambda: mp.solutions.hands.Hands(static_image_mode=False, max_num_hands=1, model_complexity=1, min_detection_confidence=0.35, min_tracking_confidence=0.3)
H = {"left": mk(), "right": mk()}
cap = cv2.VideoCapture(str(Path(args.session).with_suffix(".webm")))
W, Hh = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
prev = {"left": None, "right": None}
labels = {"left": {}, "right": {}}
rows = {"left": [], "right": []}  # (jump°, label changed, label, score)
EXPECT = {"left": "right", "right": "left"}  # MediaPipe assumes a mirrored image
kept = {"left": None, "right": None}; kstat = {s: [0, 0, 0] for s in ("left", "right")}  # n, jumps>100, dropped
k, t0 = 0, time.time()
while time.time() - t0 < args.max_seconds:
    ok, frame = cap.read()
    if not ok: break
    vt = cap.get(cv2.CAP_PROP_POS_MSEC) / 1000
    while k + 1 < len(poses) and abs(poses[k + 1][0] - vt) <= abs(poses[k][0] - vt): k += 1
    if abs(poses[k][0] - vt) > 0.1: continue
    im = poses[k][1]; rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
    for side in ("left", "right"):
        box = crop_box(im, side, W, Hh)
        if box is None: prev[side] = None; kept[side] = None; continue
        r = H[side].process(cut(rgb, box))
        if not r.multi_hand_landmarks: prev[side] = None; kept[side] = None; continue
        w = np.array([[p.x, p.y, p.z] for p in r.multi_hand_world_landmarks[0].landmark])
        c = r.multi_handedness[0].classification[0]; lab = c.label.lower()
        labels[side][lab] = labels[side].get(lab, 0) + 1
        P = palm(w, side)
        if prev[side] is not None:
            rows[side].append((ang(prev[side][0], P), lab != prev[side][1], lab, c.score))
        prev[side] = (P, lab)
        # stream with wrong-handedness detections dropped
        ks = kstat[side]
        if lab != EXPECT[side]: ks[2] += 1; continue
        if kept[side] is not None and ang(kept[side], P) > 100: ks[1] += 1
        kept[side] = P; ks[0] += 1
    if k % 300 == 0:
        print(f"  video {vt:.0f}s, {time.time() - t0:.0f}s elapsed", flush=True)
for side in ("left", "right"):
    R = rows[side]
    print(f"\n{side}: labels {labels[side]}")
    for lo, hi in ((0, 30), (30, 100), (100, 181)):
        sel = [x for x in R if lo <= x[0] < hi]
        print(f"  jump {lo:>3}-{hi:<3}: {len(sel):5d}  label changed {100 * sum(x[1] for x in sel) / max(len(sel), 1):5.1f}%")
    n, j, d = kstat[side]
    print(f"  wrong-label dropped: kept {n}, dropped {d}, jumps>100 among kept {j} (vs {sum(1 for x in R if x[0] >= 100)} all)")
    # orientation flip state vs label: does the minority label line up with the swapped palm?
