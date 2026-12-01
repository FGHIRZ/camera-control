# Research

Tools and notes used to design and tune the game. None of this is needed to play; the public site
only uses the files at the repository root.

- `APPROACH.md`: design log. Every tuning decision with the measurement behind it.
- `tools/*.mjs`: offline benchmarks (Node). They replay recorded sessions through the live `src/`
  code. Examples:
  - `node research/tools/gt.mjs research/recordings/<session>.json`: body accuracy vs a teacher model
  - `node research/tools/handgt.mjs …`: hands
  - `node research/tools/locobench.mjs …`: room-joystick movement
  - `node research/tools/powerbench.mjs …`: laser pose
- `tools/evaluate.sh`: full evaluation of a session (teacher + open-body-tracker copies + scores).
- `server/`: local Python pose server (MediaPipe / InstantHMR / open-body-tracker over WebSocket,
  `ws://127.0.0.1:8765`) and teacher scripts. Set up with `server/install.sh` (Git Bash), start with
  `powershell -File research/server/run.ps1`.
- `replay.html`: replay viewer for recorded sessions. Open `/research/replay.html` on the dev server.

Not in the repository (see `.gitignore`):
- `recordings/`: test sessions with webcam video. Record them from the game page on localhost.
- `models/obt/`: open-body-tracker ONNX weights.
- `server/.venv/` and `server/vendor/`.
- The MANO / SMPL-X archives: licensed, not redistributable.
