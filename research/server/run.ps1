# Starts the local pose server (ws://127.0.0.1:8765). Run from anywhere:  powershell -File server\run.ps1
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here
# Download public model weights anonymously (an expired cached Hugging Face login breaks downloads).
$env:HF_HUB_DISABLE_IMPLICIT_TOKEN = '1'
& "$here\.venv\Scripts\python.exe" "$here\pose_server.py" @args
