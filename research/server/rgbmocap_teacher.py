"""Convert an RGB MoCap reconstruction (GVHMR, ExMR, ...) into our teacher format.

RGB MoCap saves each model's result as SMPL-X parameters in camera space
(<project>/hmr4d_results.pt -> smpl_params_incam: global_orient, body_pose, transl, betas, hands),
in OpenCV camera axes (x right, y down, z forward) = the same axes as MediaPipe's world landmarks.
We run SMPL-X to get joints, map them onto MediaPipe's 33-point layout, centre them on the hips
and write research/recordings/<session>.teacher-<name>.json for research/tools/gt.mjs (TEACHER=... to select it).

Run with RGB MoCap's own Python (it has torch + smplx):
    K:\\RGBMoCap\\runtime\\python.exe -I server\\rgbmocap_teacher.py <project dir> recordings\\<session>.json --name gvhmr
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import torch

SMPLX_PATH = Path("K:/RGBMoCap/models/body_models/smplx/SMPLX_NEUTRAL.npz")

# SMPL-X joint index for each MediaPipe-33 point (closest anatomical match).
# SMPL-X: 0 pelvis 1 L_hip 2 R_hip 4 L_knee 5 R_knee 7 L_ankle 8 R_ankle 10 L_foot 11 R_foot
# 15 head 16 L_shoulder 17 R_shoulder 18 L_elbow 19 R_elbow 20 L_wrist 21 R_wrist
# 55 nose 56 R_eye 57 L_eye 58 R_ear 59 L_ear 60 L_bigtoe 63 R_bigtoe 62 L_heel 65 R_heel
# hand tips: 66 L_thumb 67 L_index 70 L_pinky 71 R_thumb 72 R_index 75 R_pinky
SMPLX_FOR_MP = [55, 57, 57, 57, 56, 56, 56, 59, 58, 55, 55, 16, 17, 18, 19, 20, 21,
                70, 75, 67, 72, 66, 71, 1, 2, 4, 5, 7, 8, 62, 65, 60, 63]
# SMPL-X hands -> MediaPipe 21-point hand (wrist; thumb CMC MCP IP tip; index/middle/ring/pinky MCP PIP DIP tip).
# SMPL-X hand joints per side: index 1-3, middle 1-3, pinky 1-3, ring 1-3, thumb 1-3 (25-39 left, 40-54 right);
# fingertips 66-70 left (thumb index middle ring pinky), 71-75 right.
HAND_FOR_MP = {
    "left": [20, 37, 38, 39, 66, 25, 26, 27, 67, 28, 29, 30, 68, 34, 35, 36, 69, 31, 32, 33, 70],
    "right": [21, 52, 53, 54, 71, 40, 41, 42, 72, 43, 44, 45, 73, 49, 50, 51, 74, 46, 47, 48, 75],
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("project", help="RGB MoCap project folder of this video")
    ap.add_argument("session", help="our research/recordings/<session>.json (for the output name)")
    ap.add_argument("--name", required=True, help="teacher name, e.g. gvhmr or exmr")
    ap.add_argument("--result", default="hmr4d_results.pt")
    ap.add_argument("--offset", type=float, default=0.0, help="seconds into the session video where this clip starts")
    ap.add_argument("--pose-from", default=None, help="take finger poses from this result file (e.g. GVHMR's "
                    "handflow_footmr_refined.pt, which stores them in world space only); the camera-space root stays")
    args = ap.parse_args()

    import smplx
    rec = torch.load(Path(args.project) / args.result, map_location="cpu", weights_only=False)
    p = dict(rec["smpl_params_incam"])
    n = p["body_pose"].shape[0]
    if args.pose_from:
        # Joint rotations are relative to their parent, so they're the same in world and camera space:
        # only the root (global_orient, transl) differs, and that we keep from smpl_params_incam.
        ref = torch.load(Path(args.project) / args.pose_from, map_location="cpu", weights_only=False)["smpl_params_global"]
        for k in ("left_hand_pose", "right_hand_pose"):  # fingers only: its body differs from the camera-space one
            if k in ref and ref[k].shape[0] == n:
                p[k] = ref[k]
    fps = float(rec.get("fps", 30.0)) if isinstance(rec, dict) else 30.0
    body = smplx.SMPLX(str(SMPLX_PATH), flat_hand_mean=False, use_pca=False, batch_size=n).eval()
    with torch.no_grad():
        kw = dict(global_orient=p["global_orient"].float(), body_pose=p["body_pose"].float(),
                  transl=p["transl"].float(), betas=p["betas"].float()[:, :10])
        for side in ("left", "right"):
            if side + "_hand_pose" in p:
                kw[side + "_hand_pose"] = p[side + "_hand_pose"].float()
        j = body(**kw).joints.numpy()  # (n, 127, 3), camera axes, metres
    body_mp = j[:, SMPLX_FOR_MP]
    hip = (body_mp[:, 23] + body_mp[:, 24]) / 2
    local = body_mp - hip[:, None]
    has_hands = "left_hand_pose" in p
    hands = {side: j[:, ids] - j[:, ids[:1]] for side, ids in HAND_FOR_MP.items()}  # relative to the wrist
    out = {"model": f"rgbmocap-{args.name}", "fps": fps, "source": str(args.project),
           "frames": [{"vt": round(args.offset + i / fps, 4), "world": np.round(local[i], 4).tolist(),
                       "hands": {side: np.round(h[i], 4).tolist() for side, h in hands.items()} if has_hands else {}}
                      for i in range(n)]}
    dst = Path(args.session).with_name(Path(args.session).stem + f".teacher-{args.name}.json")
    dst.write_text(json.dumps(out))
    print(f"{n} frames at {fps:.1f} fps -> {dst}")


if __name__ == "__main__":
    main()
