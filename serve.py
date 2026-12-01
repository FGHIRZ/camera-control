"""Dev web server for the sandbox: like `python -m http.server`, but tells the browser never to cache,
so a plain reload always runs the latest JS modules (Chrome otherwise caches ES modules heuristically).
Also accepts POST /research/recordings/<name>.json|.webm (test sessions + their webcam video) and
POST /poses/<name>.json|.jpg (captured poses + a photo); GET /poses/index.json lists saved poses."""
import functools
import json
import http.server
import mimetypes
import shutil
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parent
# Upload folders and the file types each accepts.
UPLOADS = {"research/recordings": (".json", ".webm"), "poses": (".json", ".jpg")}
mimetypes.add_type("video/webm", ".webm")
# ffmpeg (optional): remuxes MediaRecorder webm so it has a duration and seek index.
FFMPEG = shutil.which("ffmpeg") or next((str(p) for p in [Path("K:/Projets_info/pocketTTS/ffmpeg/bin/ffmpeg.exe")] if p.exists()), None)


def remux(path: Path):
    if not FFMPEG:
        return
    tmp = path.with_suffix(".tmp.webm")
    r = subprocess.run([FFMPEG, "-v", "error", "-y", "-i", str(path), "-c", "copy", str(tmp)], timeout=120)
    if r.returncode == 0 and tmp.exists():
        tmp.replace(path)


def pose_names():
    d = ROOT / "poses"
    return sorted(p.name for p in d.glob("*.json") if p.name != "index.json") if d.exists() else []


def write_pose_index():
    """poses/index.json as a real file too, so a static host (GitHub Pages) can list the poses."""
    (ROOT / "poses" / "index.json").write_text(json.dumps(pose_names()))


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?")[0] == "/poses/index.json":
            body = json.dumps(pose_names()).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def do_POST(self):
        parts = self.path.split("?")[0].strip("/").split("/")
        folder, name = "/".join(parts[:-1]), parts[-1]
        ok_ext = UPLOADS.get(folder)
        if not ok_ext or not name.endswith(ok_ext) or name.startswith(".") or name == "index.json":
            self.send_error(404)
            return
        dest = ROOT / folder
        dest.mkdir(exist_ok=True)
        body = self.rfile.read(int(self.headers["Content-Length"]))
        (dest / name).write_bytes(body)
        if folder == "poses" and name.endswith(".json"):
            write_pose_index()
        if name.endswith(".webm"):
            try:
                remux(dest / name)
            except Exception as e:  # keep the raw file if remuxing fails
                print("remux failed:", e, file=sys.stderr)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"saved")

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, must-revalidate")
        super().end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 5173
    handler = functools.partial(NoCacheHandler, directory=str(ROOT))
    http.server.ThreadingHTTPServer(("127.0.0.1", port), handler).serve_forever()
