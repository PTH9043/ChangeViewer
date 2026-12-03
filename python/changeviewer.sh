#!/usr/bin/env sh
# ChangeViewer (macOS/Linux): ./changeviewer.sh [저장소 경로 ...]
# Electron이 있으면 전용 창, 없으면 기본 브라우저로 엽니다. Ctrl+C로 끕니다.
DIR=$(cd "$(dirname "$0")" && pwd)
PY="$DIR/.venv/bin/python"
[ -x "$PY" ] || PY=python3
n=$#
while [ "$n" -gt 0 ]; do
  set -- "$@" --repo "$1"
  shift
  n=$((n - 1))
done
exec "$PY" -I "$DIR/server.py" --open "$@"
