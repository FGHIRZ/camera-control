#!/usr/bin/env bash
# Full evaluation of a recorded session (with webcam video):
#   1. teacher (pseudo ground truth)          research/server/teacher.py
#   2. open-body-tracker copies (2 models)    research/server/obt_offline.py
#   3. scores vs the teacher                  research/tools/gt.mjs
#   bash research/tools/evaluate.sh research/recordings/session-....json
set -e
cd "$(dirname "$0")/../.."  # project root
S="$1"; [ -f "$S" ] || { echo "usage: $0 research/recordings/session-....json"; exit 1; }
PY=research/server/.venv/Scripts/python.exe
export HF_HUB_DISABLE_IMPLICIT_TOKEN=1 HF_HUB_OFFLINE=1
T="${S%.json}.teacher.json"
if [ ! -f "$T" ]; then echo "== teacher"; (cd research/server && timeout 900 ./.venv/Scripts/python.exe -u teacher.py "../../$S" 2>&1 | grep -v -i warn); fi
for M in v0.5.0-small v0.4.0; do
  O="${S%.json}.obt-$M.json"
  if [ ! -f "$O" ]; then echo "== obt $M"; (cd research/server && timeout 900 ./.venv/Scripts/python.exe -u obt_offline.py "../../$S" --model $M 2>/dev/null); fi
done
V='{"raw":"raw","solver":{"interp":45}}'
echo; echo "== MediaPipe (live recording)"; VARIANTS="$V" PHASES=1 timeout 300 node research/tools/gt.mjs "$S"
for M in v0.5.0-small v0.4.0; do
  echo; echo "== open-body-tracker $M (same timing)"; VARIANTS="$V" PHASES=1 timeout 300 node research/tools/gt.mjs "${S%.json}.obt-$M.json"
done
