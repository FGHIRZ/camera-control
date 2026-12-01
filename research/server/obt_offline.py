"""Run open-body-tracker (obt) offline on a recorded session's webcam video and write a copy of the
session where every pose frame's body comes from obt instead of MediaPipe, at the same moments
(same timing, so latency is identical and only model quality differs). Score it with research/tools/gt.mjs.

    .venv\\Scripts\\python.exe -u obt_offline.py ..\\recordings\\session-....json --model v0.5.0-small

Writes research/recordings/<session>.obt-<model>.json (recorder format; 23 obt points mapped into MediaPipe's
33-point layout; visibility = obt's per-joint score).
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
sys.path.insert(0, str(HERE / "vendor" / "open-body-tracker" / "src"))
MODELS = HERE.parent / "models" / "obt"

# obt 23 (COCO-17 + feet) -> MediaPipe 33. Points obt doesn't have reuse the nearest one.
OBT_FOR_MP = [0, 1, 1, 1, 2, 2, 2, 3, 4, 0, 0, 5, 6, 7, 8, 9, 10, 9, 10, 9, 10, 9, 10,
              11, 12, 13, 14, 15, 16, 19, 22, 17, 20]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("session")
    ap.add_argument("--model", default="v0.5.0-small", help="v0.5.0-small | v0.4.0")
    ap.add_argument("--max-seconds", type=float, default=600)
    args = ap.parse_args()

    import torch  # noqa: F401  (loads the CUDA/cuBLAS DLLs that onnxruntime's CUDA provider needs)
    import onnxruntime as ort  # noqa: F401
    from open_body_tracker.detector import PersonDetector
    from open_body_tracker.pipeline import PosePipeline

    sess_path = Path(args.session)
    sess = json.loads(sess_path.read_text())
    video = sess_path.with_name(sess["video"])
    providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
    det = PersonDetector(MODELS / "yolox_nano.onnx", providers=["CPUExecutionProvider"])
    pipe = PosePipeline(MODELS / f"obt-body-{args.model}-fp16.onnx", det, providers=providers, smoothing=False)
    print("providers:", pipe.session.get_providers(), flush=True)

    cap = cv2.VideoCapture(str(video))
    W, H = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    vts, poses = [], []
    t0 = time.time(); i = 0; ms = []
    while True:
        ok, bgr = cap.read()
        if not ok:
            break
        vt = cap.get(cv2.CAP_PROP_POS_MSEC) / 1000
        a = time.perf_counter()
        p = pipe(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB), vt)
        ms.append((time.perf_counter() - a) * 1000)
        vts.append(vt); poses.append(p)
        i += 1
        if i % 200 == 0:
            print(f"  frame {i}  {np.median(ms):.1f} ms/frame  {time.time() - t0:.0f}s", flush=True)
        if time.time() - t0 > args.max_seconds:
            print("time cap reached", flush=True); break
    vts = np.array(vts)

    vt0 = sess.get("vt0") or 0
    replaced = 0
    for f in sess["frames"]:
        if not f.get("pose") or f["pose"].get("vt") is None:
            continue
        k = int(np.argmin(np.abs(vts - (f["pose"]["vt"] - vt0))))
        p = poses[k]
        if p is None:
            for q in f["pose"]["world"]:
                q[3] = 0.0  # obt saw nobody: everything hidden
            for q in f["pose"]["image"]:
                q[3] = 0.0
            continue
        # obt scores are max logits (~7-12 when clearly visible); map to a 0-1 visibility.
        xyz, xy, sc = p["xyz"], p["xy"], np.clip((p["score"] - 3.0) / 5.0, 0, 1)
        f["pose"]["world"] = [[round(float(xyz[j, 0]), 4), round(float(xyz[j, 1]), 4), round(float(xyz[j, 2]), 4), round(float(sc[j]), 3)] for j in OBT_FOR_MP]
        f["pose"]["image"] = [[round(float(xy[j, 0] / W), 4), round(float(xy[j, 1] / H), 4), 0.0, round(float(sc[j]), 3)] for j in OBT_FOR_MP]
        replaced += 1
    sess["source"] = f"obt-{args.model} (offline)"
    dst = sess_path.with_name(sess_path.stem + f".obt-{args.model}.json")
    dst.write_text(json.dumps(sess))
    print(f"done: {i} video frames, {replaced} pose frames replaced, median {np.median(ms):.1f} ms -> {dst}", flush=True)


if __name__ == "__main__":
    main()
