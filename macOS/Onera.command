#!/usr/bin/env bash
# Onera macOS/POSIX launcher: bootstraps uv and .venv on first run, then starts Onera Hub.

# Pause before closing the Terminal window so users can read error output.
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

# Clear macOS Gatekeeper quarantine from the Onera folder so subsequent Finder double-clicks open cleanly.
clear_macos_quarantine() {
  local root="$1"
  local launcher="$2"
  [ "$(uname -s)" = "Darwin" ] || return 0
  [ -x "$launcher" ] || chmod +x "$launcher" 2>/dev/null || true
  command -v xattr >/dev/null 2>&1 || return 0

  # Fast path on subsequent launches when quarantine is already gone.
  if ! xattr -p com.apple.quarantine "$launcher" >/dev/null 2>&1 \
    && ! xattr -p com.apple.quarantine "$root" >/dev/null 2>&1 \
    && ! xattr -p com.apple.quarantine "$root/apps/Onera_Hub.py" >/dev/null 2>&1
  then
    return 0
  fi

  # Remove only com.apple.quarantine (not -c) so custom Finder icons/metadata are preserved,
  # and skip large/user-managed directories plus symlinks.
  xattr -d com.apple.quarantine "$root" 2>/dev/null || true
  xattr -d com.apple.quarantine "$launcher" 2>/dev/null || true
  local item base
  for item in "$root"/* "$root"/.[!.]* "$root"/..?*; do
    [ -e "$item" ] || continue
    [ -L "$item" ] && continue
    base="${item##*/}"
    case "$base" in
      .venv|.git|.onera_sessions|.onera_backups|Downloads)
        continue
        ;;
    esac
    xattr -dr com.apple.quarantine "$item" 2>/dev/null || true
  done
}

main() {
  SOURCE="${BASH_SOURCE[0]}"
  while [ -L "$SOURCE" ]; do
    DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
    SOURCE="$(readlink "$SOURCE")"
    if [ "${SOURCE#/}" = "$SOURCE" ]; then
      SOURCE="$DIR/$SOURCE"
    fi
  done
  SCRIPT_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
  LAUNCHER_PATH="$SCRIPT_DIR/$(basename "$SOURCE")"
  ONERA_ROOT="$(cd -P "$SCRIPT_DIR/.." && pwd)"
  cd "$ONERA_ROOT" || {
    echo "[ERROR] Could not switch to the Onera folder: $ONERA_ROOT"
    pause_before_exit
    return 1
  }
  clear_macos_quarantine "$ONERA_ROOT" "$LAUNCHER_PATH"

  export PYTHONUTF8=1
  export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

  if [ ! -x ".venv/bin/python" ]; then
    echo "============================================================"
    echo "  Welcome to Onera!"
    echo "============================================================"
    echo "First-time setup is preparing your environment (this takes"
    echo "1-2 minutes and only happens once)."
    echo ""

    UV_BIN="$(find_uv || true)"
    if [ -z "$UV_BIN" ]; then
      echo "[1/2] Installing uv package manager..."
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
        echo "Please close this window and double-click macOS/Onera.command again."
        pause_before_exit
        return 1
      fi
    else
      echo "[1/2] uv package manager found."
    fi

    echo ""
    echo "[2/2] Downloading Python & scientific libraries..."
    if ! "$UV_BIN" sync; then
      echo ""
      echo "[ERROR] Failed to set up the Python environment with uv sync."
      pause_before_exit
      return 1
    fi

    echo ""
    echo "Setup complete! Opening Onera..."
  fi

  ".venv/bin/python" apps/Onera_Hub.py "$@"
  STATUS=$?
  # Treat exit code 130 (SIGINT / Ctrl-C) as a normal user-requested exit.
  if [ "$STATUS" -ne 0 ] && [ "$STATUS" -ne 130 ]; then
    echo ""
    echo "[ERROR] Onera exited with an error (code $STATUS)."
    echo "Please read or screenshot the message above if you need help."
    pause_before_exit
    return "$STATUS"
  fi
  return 0
}

main "$@"
