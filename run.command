#!/usr/bin/env bash
# Double-clickable macOS launcher for the Stem Practice app. Opens the native
# window and starts the backend on 127.0.0.1:8000; closing the window stops it.
# (First time only, run: bash setup.sh)
cd "$(dirname "$0")"

if [ ! -x ".venv/bin/python" ]; then
  echo "Virtual environment not found. Run setup first:"
  echo "    bash setup.sh"
  echo ""
  read -n 1 -s -r -p "Press any key to close..."
  exit 1
fi

exec .venv/bin/python app.py
