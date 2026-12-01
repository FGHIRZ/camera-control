#!/usr/bin/env bash
# Sets up server/.venv with InstantHMR (GPU). Run from the project root with Git Bash.
set -e
cd "$(dirname "$0")"
[ -d vendor/InstantHMR ] || git clone --depth 1 https://github.com/Naturalpad-studio/InstantHMR.git vendor/InstantHMR
[ -d .venv ] || python -m venv .venv
PY=.venv/Scripts/python.exe
$PY -m pip install --upgrade pip
$PY -m pip install torch torchvision --index-url https://download.pytorch.org/whl/cu126
$PY -m pip install -r vendor/InstantHMR/requirements.txt
$PY -m pip install "websockets>=12" mediapipe==0.10.14
echo INSTALL_OK
