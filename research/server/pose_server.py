"""Local pose server: the browser streams webcam JPEG frames, we run a pose model, return a skeleton.

Run:  research/server/.venv/Scripts/python.exe research/server/pose_server.py   (listens on ws://127.0.0.1:8765)

Protocol
  client -> server  text   {"type": "config", "backend": "instanthmr"|"mediapipe", ...options}
  client -> server  binary one frame: uint16 LE width, uint16 LE height, then RGB bytes
                           (a JPEG is also accepted); the client keeps one frame in flight
  server -> client  text   {"type": "status", "state": "loading"|"ready"|"error", ...}
                           {"type": "pose", "ms": {...}, "w": W, "h": H, "persons": [...]}

Every backend returns persons in ONE format so the game never cares which model ran:
  world : 33 x [x, y, z]   MediaPipe-33 joint order, metres, origin between the hips,
                           x = image right (the person's left), y = down, z = away from camera
  image : 33 x [u, v, vis] normalised image coordinates + visibility
  root  : [x, y, z] | null hip centre in camera space (metres), lets the avatar move around the room
  hands : optional {left|right: {world: 21 x [x,y,z] (same axes/origin as world), image: 21 x [u,v]}}
  extra : optional backend-specific data (InstantHMR: img70 = all 70 joints in 2D)
"""
from __future__ import annotations

import asyncio
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import numpy as np
import websockets

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "vendor" / "InstantHMR"))

# MHR70 index for each of the 33 MediaPipe joints (closest anatomical match).
MHR_TO_MP33 = [
    0,          # 0 nose
    1, 1, 1,    # 1-3 left eye inner/centre/outer
    2, 2, 2,    # 4-6 right eye
    3, 4,       # 7 left ear, 8 right ear
    0, 0,       # 9-10 mouth (no mouth joints: use nose)
    5, 6,       # 11-12 shoulders
    7, 8,       # 13-14 elbows
    62, 41,     # 15-16 wrists (left, right)
    58, 37,     # 17-18 pinky tips
    46, 25,     # 19-20 index tips
    42, 21,     # 21-22 thumb tips
    9, 10,      # 23-24 hips
    11, 12,     # 25-26 knees
    13, 14,     # 27-28 ankles
    17, 20,     # 29-30 heels
    15, 18,     # 31-32 big toes
]


# MHR70 -> MediaPipe 21-point hand layout (wrist, then each finger base -> tip).
# MHR lists fingers tip-first: [tip, first(DIP), second(PIP), third(MCP/CMC)] (verified on a sample).
def _hand(wrist, start):
    out = [wrist]
    for f in range(5):
        tip = start + f * 4
        out += [tip + 3, tip + 2, tip + 1, tip]
    return out


MHR_HAND = {"right": _hand(41, 21), "left": _hand(62, 42)}


class MediaPipeBackend:
    """Same model family as the browser version, run in Python: a baseline for the pipeline."""

    name = "mediapipe"

    def __init__(self, complexity: int = 1, **_):
        import mediapipe as mp
        self.pose = mp.solutions.pose.Pose(model_complexity=int(complexity), smooth_landmarks=True)
        self.info = {"model": f"complexity {complexity}"}

    def __call__(self, rgb: np.ndarray):
        t0 = time.perf_counter()
        res = self.pose.process(rgb)
        ms = {"model": (time.perf_counter() - t0) * 1000}
        if not res.pose_world_landmarks:
            return [], ms
        world = [[p.x, p.y, p.z] for p in res.pose_world_landmarks.landmark]
        image = [[p.x, p.y, p.visibility] for p in res.pose_landmarks.landmark]
        return [{"world": world, "image": image, "root": None, "conf": 1.0}], ms


class InstantHMRBackend:
    """InstantHMR (Nov 2026): RF-DETR person detector + MHR body mesh regressor."""

    name = "instanthmr"

    def __init__(self, model: str = "small", fit: int = 1, detector: str = "nano",
                 device: str = "cuda", max_persons: int = 4, detector_stride: int = 1, **_):
        from instanthmr import PosePipeline
        self.pipe = PosePipeline(model, fit=int(fit), device=device, detector=detector,
                                 max_persons=int(max_persons), detector_stride=int(detector_stride))
        self.info = {"model": model, "fit": fit, "detector": detector, "device": device}

    def __call__(self, rgb: np.ndarray):
        h, w = rgb.shape[:2]
        t0 = time.perf_counter()
        res = self.pipe(rgb, time.perf_counter())
        ms = {"det": res.detector_ms, "hmr": res.hmr_ms, "model": (time.perf_counter() - t0) * 1000}
        persons = []
        for p in sorted(res.persons, key=lambda p: -p.confidence):
            j3 = np.asarray(p.joints_3d_local, dtype=np.float64)
            hip = (j3[9] + j3[10]) / 2
            local = j3 - hip                      # hip-centred, camera axes (x right, y down, z forward)
            j2 = np.asarray(p.joints_2d, dtype=np.float64) / [w, h]
            idx = MHR_TO_MP33
            persons.append({
                "world": np.round(local[idx], 4).tolist(),
                "image": [[round(float(j2[i, 0]), 4), round(float(j2[i, 1]), 4), 1.0] for i in idx],
                "root": np.round(np.asarray(p.cam_trans) + hip, 4).tolist(),
                "conf": round(float(p.confidence), 3),
                # Full detail: every finger joint (21 per hand, MediaPipe hand layout) + all 70 2D points.
                "hands": {side: {"world": np.round(local[ids], 4).tolist(),
                                 "image": np.round(j2[ids], 4).tolist()} for side, ids in MHR_HAND.items()},
                "extra": {"img70": np.round(j2, 4).tolist()},
            })
        return persons, ms


class ObtBackend:
    """open-body-tracker (Apache-2.0): DINOv2 student of SAM 3D Body, 23 points, metric 3D.
    YOLOX-nano finds the person (about once a second); the previous pose tracks the box in between."""

    name = "obt"
    # obt 23 (COCO-17 + feet) -> MediaPipe 33 (same table as obt_offline.py).
    OBT_FOR_MP = [0, 1, 1, 1, 2, 2, 2, 3, 4, 0, 0, 5, 6, 7, 8, 9, 10, 9, 10, 9, 10, 9, 10,
                  11, 12, 13, 14, 15, 16, 19, 22, 17, 20]

    def __init__(self, model: str = "v0.5.0-small", flip: bool = False, **_):
        import torch  # noqa: F401  (loads the CUDA DLLs onnxruntime's CUDA provider needs)
        sys.path.insert(0, str(HERE / "vendor" / "open-body-tracker" / "src"))
        from open_body_tracker.detector import PersonDetector
        from open_body_tracker.pipeline import PosePipeline
        models = HERE.parent / "models" / "obt"
        det = PersonDetector(models / "yolox_nano.onnx")
        self.pipe = PosePipeline(models / f"obt-body-{model}-fp16.onnx", det, smoothing=False, flip=bool(flip),
                                 providers=["CUDAExecutionProvider", "CPUExecutionProvider"])
        self.info = {"model": model, "flip": bool(flip), "provider": self.pipe.session.get_providers()[0]}

    def __call__(self, rgb: np.ndarray):
        h, w = rgb.shape[:2]
        t0 = time.perf_counter()
        p = self.pipe(rgb, time.monotonic())
        ms = {"model": (time.perf_counter() - t0) * 1000}
        if p is None:
            return [], ms
        idx = self.OBT_FOR_MP
        vis = np.clip((p["score"] - 3.0) / 5.0, 0, 1)  # scores are max logits (~7-12 when clearly visible)
        xyz, xy = p["xyz"], p["xy"]
        return [{
            "world": np.round(xyz[idx], 4).tolist(),
            "image": [[round(float(xy[j, 0] / w), 4), round(float(xy[j, 1] / h), 4), round(float(vis[j]), 3)] for j in idx],
            "root": None, "conf": round(float(vis.mean()), 3),
        }], ms


BACKENDS = {"mediapipe": MediaPipeBackend, "instanthmr": InstantHMRBackend, "obt": ObtBackend}


async def handler(ws):
    loop = asyncio.get_running_loop()
    pool = ThreadPoolExecutor(max_workers=1)  # models aren't thread-safe; one at a time
    backend = None
    print("client connected")
    try:
        async for msg in ws:
            if isinstance(msg, str):
                cfg = json.loads(msg)
                if cfg.get("type") != "config":
                    continue
                name = cfg.get("backend", "mediapipe")
                await ws.send(json.dumps({"type": "status", "state": "loading", "backend": name}))
                t0 = time.perf_counter()
                try:
                    backend = await loop.run_in_executor(pool, lambda: BACKENDS[name](**cfg))
                    await ws.send(json.dumps({"type": "status", "state": "ready", "backend": name,
                                              "info": backend.info, "load_s": round(time.perf_counter() - t0, 1)}))
                    print(f"loaded {name} {backend.info} in {time.perf_counter() - t0:.1f}s")
                except Exception as e:  # report to the page instead of dying
                    backend = None
                    print("load failed:", repr(e))
                    await ws.send(json.dumps({"type": "status", "state": "error", "backend": name, "error": repr(e)}))
                continue
            if backend is None:
                continue
            t0 = time.perf_counter()
            fw, fh = int.from_bytes(msg[0:2], "little"), int.from_bytes(msg[2:4], "little")
            if len(msg) == 4 + fw * fh * 3:   # raw RGB frame (what the page sends)
                rgb = np.frombuffer(msg, np.uint8, offset=4).reshape(fh, fw, 3).copy()
            else:                              # JPEG fallback
                rgb = cv2.cvtColor(cv2.imdecode(np.frombuffer(msg, np.uint8), cv2.IMREAD_COLOR), cv2.COLOR_BGR2RGB)
            t1 = time.perf_counter()
            b = backend
            persons, ms = await loop.run_in_executor(pool, lambda: b(rgb))
            ms["decode"] = (t1 - t0) * 1000
            ms["total"] = (time.perf_counter() - t0) * 1000
            await ws.send(json.dumps({"type": "pose", "backend": b.name, "ms": {k: round(v, 2) for k, v in ms.items()},
                                      "w": rgb.shape[1], "h": rgb.shape[0], "persons": persons}))
    except websockets.ConnectionClosed:
        pass
    finally:
        pool.shutdown(wait=False)
        print("client disconnected")


async def main(port: int = 8765):
    async with websockets.serve(handler, "127.0.0.1", port, max_size=8 * 1024 * 1024):
        print(f"pose server on ws://127.0.0.1:{port}")
        await asyncio.Future()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    try:
        asyncio.run(main(port))
    except OSError as e:
        if getattr(e, "errno", None) in (98, 10048):  # address already in use (Linux / Windows)
            sys.exit(f"Port {port} is already in use: the pose server is probably already running "
                     f"(another window or a background task). Close it first, or just use the one running.")
        raise
