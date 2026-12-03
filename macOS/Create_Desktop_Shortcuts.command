#!/usr/bin/env bash

pause_before_exit() {
  echo ""
  read -r -p "Press Enter to close this window..." _
}

apply_icon() {
  local icon_path="$1"
  local target_path="$2"
  osascript -l JavaScript - "$icon_path" "$target_path" >/dev/null 2>&1 <<'JXA'
ObjC.import("AppKit");
function run(argv) {
  var img = $.NSImage.alloc.initWithContentsOfFile(argv[0]);
  if (!img || img.isNil()) { return "no_image"; }
  var ok = $.NSWorkspace.sharedWorkspace.setIconForFileOptions(img, argv[1], 0);
  return ok ? "ok" : "failed";
}
JXA
}

main() {
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  ONERA_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
  ICON_PATH="$ONERA_ROOT/assets/onera_icon.ico"
  DESKTOP_DIR="$HOME/Desktop"

  echo "Creating macOS Desktop shortcuts and applying Onera icon..."
  echo "Folder: $ONERA_ROOT"
  echo ""

  if [ ! -d "$DESKTOP_DIR" ]; then
    echo "[ERROR] Desktop folder not found: $DESKTOP_DIR"
    pause_before_exit
    return 1
  fi

  local launchers=(
    "Onera SleepScorer|Start_SleepScorer.command"
    "Onera PreAwakening|Start_PreAwakening.command"
    "Onera Demo Data|Generate_Demo_Data.command"
    "Update Onera|Update_Onera.command"
  )

  for entry in "${launchers[@]}"; do
    local label="${entry%%|*}"
    local script_name="${entry##*|}"
    local target="$SCRIPT_DIR/$script_name"
    local link_path="$DESKTOP_DIR/$label.command"

    if [ ! -f "$target" ]; then
      echo "[ERROR] Missing launcher: $target"
      pause_before_exit
      return 1
    fi

    chmod +x "$target" 2>/dev/null || true
    if [ -f "$ICON_PATH" ]; then
      apply_icon "$ICON_PATH" "$target" || true
    fi

    ln -sfn "$target" "$link_path"
    if [ -f "$ICON_PATH" ]; then
      apply_icon "$ICON_PATH" "$link_path" || true
    fi
    echo "  [OK] $link_path"
  done

  echo ""
  echo "Done! You can now launch, generate demo data, or update Onera directly from your Desktop."
  pause_before_exit
  return 0
}

main "$@"
