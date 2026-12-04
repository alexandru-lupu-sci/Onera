#!/usr/bin/env bash

pause_before_exit() {
  echo ""
  read -r -p "Press Enter to close this window..." _
}

find_uv() {
  if command -v uv >/dev/null 2>&1; then
    command -v uv
    return 0
  fi
  for candidate in \
    "$HOME/.local/bin/uv" \
    "$HOME/.cargo/bin/uv" \
    "/opt/homebrew/bin/uv" \
    "/usr/local/bin/uv"
  do
    if [ -x "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

main() {
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  ONERA_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
  cd "$ONERA_ROOT" || {
    echo "[ERROR] Could not switch to the Onera folder: $ONERA_ROOT"
    pause_before_exit
    return 1
  }

  export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

  UV_BIN="$(find_uv || true)"
  if [ -z "$UV_BIN" ]; then
    echo "First-time setup: installing uv and Python environment... this takes 1-2 minutes and only happens once."
    echo ""
    if ! curl -LsSf https://astral.sh/uv/install.sh | sh; then
      echo ""
      echo "[ERROR] Automatic installation of uv failed."
      echo "Please check your internet connection and try again, or install uv from https://docs.astral.sh/uv/"
      pause_before_exit
      return 1
    fi
    export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
    UV_BIN="$(find_uv || true)"
    if [ -z "$UV_BIN" ]; then
      echo ""
      echo "[ERROR] uv was installed, but the uv executable could not be found yet."
      echo "Please close this window and double-click macOS/Start_PreAwakening.command again."
      pause_before_exit
      return 1
    fi
  fi

  if [ ! -x ".venv/bin/python" ]; then
    echo ""
    echo "First-time setup: installing Python environment and Onera dependencies..."
    echo "This takes 1-2 minutes and only happens once."
    echo ""
    if ! "$UV_BIN" sync; then
      echo ""
      echo "[ERROR] Failed to set up the Python environment with uv sync."
      pause_before_exit
      return 1
    fi
  fi

  echo ""
  echo "Starting Onera PreAwakening..."
  echo "Please wait - the first launch can take 20-30 seconds while libraries initialize."
  echo "Your browser will open automatically. Please keep this window open while loading."
  echo ""

  "$UV_BIN" run python scripts/run_preawakening.py "$@"
  STATUS=$?
  if [ "$STATUS" -ne 0 ] && [ "$STATUS" -ne 130 ]; then
    echo ""
    echo "[ERROR] Onera PreAwakening exited with an error (code $STATUS)."
    echo "Please read or screenshot the message above if you need help."
    pause_before_exit
    return "$STATUS"
  fi
  return 0
}

main "$@"
