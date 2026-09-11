#!/usr/bin/env bash
# Launch the SSOT web app on http://localhost:8000
set -e
cd "$(dirname "$0")"

if [ ! -d .venv ]; then
  echo "Creating virtual environment..."
  python3 -m venv .venv
  .venv/bin/pip install --quiet --upgrade pip
  .venv/bin/pip install --quiet fastapi "uvicorn[standard]" python-multipart PyPDF2
fi

echo "SSOT running at http://localhost:8000"
exec .venv/bin/uvicorn web.server:app --host 127.0.0.1 --port 8000 "$@"
