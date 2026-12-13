#!/usr/bin/env bash
# Creates a shortcut that starts the Wingman desktop app from this source folder
# with Node.js (`node src/main.js desktop`). Nothing is copied or compiled and
# no installer or .exe is produced: the shortcut runs the code in place.
# On Windows x64 the first desktop launch downloads and verifies the pinned
# Electron runtime (see vendor/electron/README.md); elsewhere set
# WINGMAN_ELECTRON_PATH to an approved Electron executable. Every WINGMAN_X
# setting may still be given by the EDITH_X name it had before; WINGMAN_X
# wins when both are set.
#
# Windows (Git Bash): Desktop and Start Menu shortcuts (.lnk).
# Linux:              an applications-menu entry (~/.local/share/applications).
set -euo pipefail

# What this prints: a heading, one line per finished step, closing lines (the
# shape scripts/install-wingman.ps1 and the website's installers use). Colours
# and a redrawn line only on a terminal, symbols only where the locale is UTF-8.
ok='+' bad='x' rule='-------------' frames=('|' '/' '-' '\')
green='' red='' cyan='' dim='' bold='' reset='' live=0
if [[ -t 1 && ${TERM:-} != dumb ]]; then
  live=1
  if [[ -z ${NO_COLOR:-} ]]; then green=$'\033[92m' red=$'\033[91m' cyan=$'\033[96m' dim=$'\033[90m' bold=$'\033[1m' reset=$'\033[0m'; fi
  case ${LC_ALL:-${LC_CTYPE:-${LANG:-}}} in
    *[Uu][Tt][Ff]-8*|*[Uu][Tt][Ff]8*)
      # Octal UTF-8 (a check mark, a ballot x, a line, braille spinner frames):
      # older bash has no \u escapes.
      ok=$'\342\234\223' bad=$'\342\234\227' rule=$(printf '\342\224\200%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13)
      frames=($'\342\240\213' $'\342\240\231' $'\342\240\271' $'\342\240\270' $'\342\240\274' $'\342\240\264' $'\342\240\246' $'\342\240\247' $'\342\240\207' $'\342\240\217') ;;
  esac
fi
# A setting from the environment: WINGMAN_<name>, else EDITH_<name>, the name
# it had before (src/env-names.js reads them the same way).
setting() { local current="WINGMAN_$1" legacy="EDITH_$1"; printf '%s' "${!current:-${!legacy:-}}"; }
# install.sh sets this: it prints the heading and the closing lines itself.
nested=$(setting SETUP_NESTED)

heading() { printf '\n  %sW I N G M A N%s\n  %s%s%s\n  %s\n  %s%s%s\n\n' "$bold" "$reset" "$dim" "$rule" "$reset" "$1" "$dim" "$2" "$reset"; }
step() { printf '  %s%s%s %s%s\n' "$green" "$ok" "$reset" "$1" "${2:+  $dim$2$reset}"; }
# The reason, then any further lines under it (a failed command's own words).
fail() {
  printf '  %s%s%s %s\n' "$red" "$bad" "$reset" "$1" >&2
  if [[ -n ${2:-} ]]; then printf '%s\n' "$2" | sed 's/^/    /' >&2; fi
  exit 1
}

# Runs a command with its output captured, redrawing one line while it works
# (on a terminal). A failure leaves the end of that output in $step_output.
step_output=''
run_step() {
  local label=$1 detail=$2 log pid frame=0 started=$SECONDS status=0
  shift 2
  log=$(mktemp "${TMPDIR:-/tmp}/wingman-setup.XXXXXX")
  "$@" > "$log" 2>&1 &
  pid=$!
  if (( live )); then
    while kill -0 "$pid" 2>/dev/null; do
      printf '\r\033[2K  %s%s%s %s  %s%s  %ss%s' "$cyan" "${frames[frame % ${#frames[@]}]}" "$reset" "$label" "$dim" "$detail" "$((SECONDS - started))" "$reset"
      frame=$((frame + 1))
      sleep 0.1
    done
    printf '\r\033[2K'
  fi
  wait "$pid" || status=$?
  step_output=$(tail -n 12 "$log")
  rm -f -- "$log"
  return "$status"
}

usage() {
  cat <<'EOF'
Usage: bash scripts/install-wingman.sh [--remove [--data]] [--no-deps]

Creates shortcuts that run Wingman's desktop app with Node.js from this folder.
  --remove   Delete the shortcuts this script created. In an installed copy
             (release.json, no .git) this runs "node src/main.js uninstall",
             which also removes the wingman and edith commands and the
             install folder.
  --data     With --remove in an installed copy: also delete ~/.wingman (and the ~/.edith link to it).
  --no-deps  Don't run "npm ci" when node_modules is missing.
Environment overrides (mainly for tests; the EDITH_ names they had before still work):
  WINGMAN_NODE            Path to node (default: node on PATH, then the standard install folder)
  WINGMAN_SHORTCUT_DIRS   Folders for the shortcut, separated by ";" (default: Desktop and Start Menu / applications)
  WINGMAN_ELECTRON_PATH   The Electron the Linux menu entry starts Wingman with
EOF
}

remove=0
data=0
install_deps=1
for arg in "$@"; do
  case $arg in
    -h|--help) usage; exit 0 ;;
    --remove) remove=1 ;;
    --data) data=1 ;;
    --no-deps) install_deps=0 ;;
    *) fail "Unknown option: $arg (use --help)" ;;
  esac
done

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
[[ -f $repo/src/main.js && -f $repo/package.json ]] || fail "Run this script from inside the Wingman folder ($repo has no src/main.js)."

case $(uname -s) in
  MINGW*|MSYS*|CYGWIN*) platform=windows ;;
  Linux) platform=linux ;;
  *) fail 'Supported on Windows (Git Bash) and Linux.' ;;
esac

to_native() { if [[ $platform == windows ]]; then cygpath -w "$1"; else printf '%s' "$1"; fi; }

# Windows: PowerShell 7 where its installer puts it, else Windows PowerShell
# 5.1 from System32 (as src/windows-system.js finds it). Some organizations
# block 5.1, and a bare name could find a copy planted in the current folder.
windows_powershell() {
  local program_files=${ProgramW6432:-${PROGRAMW6432:-${ProgramFiles:-${PROGRAMFILES:-'C:\Program Files'}}}}
  local pwsh
  pwsh="$(cygpath -u "$program_files")/PowerShell/7/pwsh.exe"
  if [[ -f $pwsh ]]; then printf '%s' "$pwsh"; return; fi
  printf '%s/System32/WindowsPowerShell/v1.0/powershell.exe' "$(cygpath -u "${SYSTEMROOT:-${SystemRoot:-C:\Windows}}")"
}

# Runs PowerShell commands ($1), their output in UTF-8 so folder names with
# other characters arrive intact.
run_powershell() {
  "$(windows_powershell)" -NoProfile -NonInteractive -Command \
    'try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }; '"$1"
}

default_dirs() {
  if [[ $platform == windows ]]; then
    local desktop start_menu
    desktop=$(run_powershell "[Environment]::GetFolderPath('Desktop')" | tr -d '\r')
    start_menu=$(run_powershell "[Environment]::GetFolderPath('Programs')" | tr -d '\r')
    printf '%s;%s' "$desktop" "$start_menu"
  else
    printf '%s' "${XDG_DATA_HOME:-${HOME:?HOME must be set}/.local/share}/applications"
  fi
}

shortcut_name() { if [[ $platform == windows ]]; then printf 'Wingman.lnk'; else printf 'edith.desktop'; fi; }
# What versions before the rename to Wingman called the Windows shortcut.
old_shortcut_name='EDITH.lnk'

# ";" separates folders because ":" appears in Windows drive paths (C:\...).
shortcut_setting=$(setting SHORTCUT_DIRS)
IFS=';' read -r -a shortcut_dirs <<< "${shortcut_setting:-$(default_dirs)}"
if [[ $platform == windows ]]; then
  for i in "${!shortcut_dirs[@]}"; do
    [[ -n ${shortcut_dirs[$i]} ]] && shortcut_dirs[$i]=$(cygpath -u "${shortcut_dirs[$i]}")
  done
fi

find_node() {
  local chosen
  chosen=$(setting NODE)
  if [[ -n $chosen ]]; then printf '%s' "$chosen"; return; fi
  if command -v node >/dev/null 2>&1; then command -v node; return; fi
  local candidate
  for candidate in "/c/Program Files/nodejs/node.exe" "${LOCALAPPDATA:-}/Programs/nodejs/node.exe"; do
    [[ -n $candidate && -x $candidate ]] && { printf '%s' "$candidate"; return; }
  done
  return 1
}

if (( remove )); then
  # An installed copy is removed whole; it asks first and keeps ~/.wingman.
  if [[ -f $repo/release.json && ! -e $repo/.git && -z $shortcut_setting ]]; then
    node=$(find_node) || fail 'Node.js was not found. Set WINGMAN_NODE to node, or run: node src/main.js uninstall'
    cd -- "${HOME:?HOME must be set}"
    if (( data )); then exec "$node" "$repo/src/main.js" uninstall --data; fi
    exec "$node" "$repo/src/main.js" uninstall
  fi
  removed=0
  for dir in "${shortcut_dirs[@]}"; do
    for target in "$dir/$(shortcut_name)" "$dir/$old_shortcut_name"; do
      [[ $platform == windows || $target == "$dir/$(shortcut_name)" ]] || continue
      if [[ -f $target ]]; then rm -f -- "$target"; step 'Removed' "$target"; removed=1; fi
    done
  done
  (( removed )) || printf '  %sNo Wingman shortcuts were found.%s\n' "$dim" "$reset"
  exit 0
fi

# Node.js is never installed for you: install it yourself, then run this again.
node=$(find_node) || fail 'Wingman needs Node.js 24 or newer, which was not found.' 'Install the LTS release from https://nodejs.org (or set WINGMAN_NODE to node), then run this again.'
[[ -x $node ]] || fail "Node.js is not executable: $node"
version=$("$node" -p 'process.versions.node') || fail "Could not run $node"
IFS=. read -r major _ <<< "$version"
(( major >= 24 )) || fail "Wingman needs Node.js 24 or newer; found $version." 'Install the LTS release from https://nodejs.org, then run this again.'
if [[ -z $nested ]]; then
  heading 'Creating shortcuts that run Wingman from this folder with Node.js' "$repo"
  step "Node.js $version" "$node"
fi

if [[ ! -d $repo/node_modules ]] && (( install_deps )); then
  # Windows keeps npm beside node.exe; Linux and macOS keep it under ../lib.
  npm_cli=$(dirname -- "$node")/node_modules/npm/bin/npm-cli.js
  [[ -f $npm_cli ]] || npm_cli=$(dirname -- "$node")/../lib/node_modules/npm/bin/npm-cli.js
  [[ -f $npm_cli ]] || fail 'npm was not found next to node. Run "npm ci" in the Wingman folder, then rerun this script.'
  npm_ci() { cd -- "$repo" && "$node" "$npm_cli" ci --no-audit --no-fund; }
  run_step 'Dependencies' 'installing with npm ci (this can take a few minutes)' npm_ci || fail 'npm ci failed.' "$step_output"
  step 'Dependencies' 'installed with npm ci'
fi

node_native=$(to_native "$node")
main_native=$(to_native "$repo/src/main.js")
# Wingman's own icon, not node's: the .ico for a Windows shortcut, the PNG for
# a Linux menu entry.
icon_ico_native=$(to_native "$repo/src/desktop/icons/wingman.ico")
icon_png=$repo/src/desktop/icons/wingman.png
# Start in the home folder so shell commands and scratch files don't land in
# the source tree.
home_native=$(to_native "${HOME:?HOME must be set}")

write_windows_shortcut() {
  local path_native
  path_native=$(cygpath -w "$1")
  # Values travel through environment variables, so paths with quotes or
  # spaces never need PowerShell escaping. WindowStyle 7 keeps the Node
  # launcher's console minimized; with --detach it closes once the desktop
  # has started.
  WINGMAN_LNK=$path_native WINGMAN_TARGET=$node_native WINGMAN_ARGS="\"$main_native\" desktop --detach" \
  WINGMAN_CWD=$home_native WINGMAN_ICON="$icon_ico_native,0" \
    run_powershell '
      $shell = New-Object -ComObject WScript.Shell
      $link = $shell.CreateShortcut($env:WINGMAN_LNK)
      $link.TargetPath = $env:WINGMAN_TARGET
      $link.Arguments = $env:WINGMAN_ARGS
      $link.WorkingDirectory = $env:WINGMAN_CWD
      $link.WindowStyle = 7
      $link.IconLocation = $env:WINGMAN_ICON
      $link.Description = "Wingman desktop (runs from source with Node.js)"
      $link.Save()' || fail "Could not create $1"
}

desktop_quote() {
  # Desktop Entry Exec quoting: wrap in quotes, escape \ " ` $ with a
  # backslash, double %. Exec is also a string value, whose own escapes are
  # undone first, so every backslash of that quoting is written twice: a
  # literal \ becomes \\\\ and " becomes \\". A line break cannot be written
  # (write_linux_entry refuses one).
  local value=$1 bs='\'
  value=${value//"$bs"/"$bs$bs$bs$bs"}; value=${value//'"'/"$bs$bs\""}; value=${value//'`'/"$bs$bs\`"}
  value=${value//'$'/"$bs$bs\$"}; value=${value//%/%%}
  printf '"%s"' "$value"
}

write_linux_entry() {
  local tmp runtime='' value electron
  electron=$(setting ELECTRON_PATH)
  for value in "$node" "$repo" "$electron"; do
    [[ $value != *[$'\n\r']* ]] || fail "A menu entry cannot hold a path with a line break in it: $value"
  done
  tmp=$(mktemp "$(dirname -- "$1")/.wingman-entry.XXXXXX")
  # A menu entry starts without the shell's environment, so the Electron this
  # computer provides is written into the entry itself: under both names, so
  # a release before 27.1 (which reads only EDITH_) starts with it too.
  if [[ -n $electron ]]; then runtime="env $(desktop_quote "WINGMAN_ELECTRON_PATH=$electron") $(desktop_quote "EDITH_ELECTRON_PATH=$electron") "; fi
  cat > "$tmp" <<EOF
[Desktop Entry]
Type=Application
Name=Wingman
Comment=Personal and workflow assistant (runs from source with Node.js)
Exec=$runtime$(desktop_quote "$node") $(desktop_quote "$repo/src/main.js") desktop
Path=$HOME
Icon=$icon_png
Terminal=false
Categories=Utility;
EOF
  chmod 644 "$tmp"
  mv -f -- "$tmp" "$1"
}

for dir in "${shortcut_dirs[@]}"; do
  [[ -n $dir ]] || continue
  mkdir -p -- "$dir"
  target=$dir/$(shortcut_name)
  # A shortcut from before the rename to Wingman is replaced, not kept beside the new one.
  if [[ $platform == windows ]]; then rm -f -- "$dir/$old_shortcut_name"; write_windows_shortcut "$target"; else write_linux_entry "$target"; fi
  step 'Shortcut' "$target"
done
if [[ $platform == linux ]] && command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "${shortcut_dirs[@]}" 2>/dev/null || true
fi
if [[ -z $nested ]]; then
  printf '\n  %sWingman is ready.%s\n  %s\n  %s\n\n' "$green" "$reset" \
    "The shortcut runs: $node_native \"$main_native\" desktop$([[ $platform == windows ]] && printf ' --detach')" \
    'Remove it later with: bash scripts/install-wingman.sh --remove'
fi
