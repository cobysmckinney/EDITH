#!/usr/bin/env bash
# Installs EDITH on macOS and Linux:
#   curl -fsSL https://agent.ascii.computer/install.sh | bash
# Options (environment variables):
#   EDITH_CHANNEL=beta          stable (default) or beta
#   EDITH_INSTALL_DIR=<folder>  default ~/Library/Application Support/EDITH (macOS)
#                               or ${XDG_DATA_HOME:-~/.local/share}/edith (Linux)
#   EDITH_BIN_DIR=<folder>      where the `edith` command goes (default ~/.local/bin)
#
# It needs Node.js 22.13 or newer, then downloads install.mjs from this site
# and runs it: it checks the release's Ed25519 signature and every file's
# SHA-256 before anything is installed (read it at
# https://agent.ascii.computer/install.mjs). On Windows use PowerShell:
#   irm https://agent.ascii.computer/install.ps1 | iex
#
# The desktop app's pinned runtime is built for Windows x64. Here EDITH runs
# in the terminal (`edith`), or as the desktop app with an Electron you
# provide: set EDITH_ELECTRON_PATH and run `edith desktop`.
set -euo pipefail

# Everything runs from main, after the whole script has arrived: a cut-off
# download cannot run half of it.
main() {
  local site='https://agent.ascii.computer'
  local channel=${EDITH_CHANNEL:-stable}
  local bin_dir=${EDITH_BIN_DIR:-$HOME/.local/bin}
  local os directory node installer code

  say() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
  fail() { printf '\033[1;31mEDITH install:\033[0m %s\n' "$*" >&2; exit 1; }

  case $channel in stable|beta) ;; *) fail "EDITH_CHANNEL must be stable or beta, not '$channel'." ;; esac
  case $(uname -s) in
    Darwin) os=macos; directory=${EDITH_INSTALL_DIR:-$HOME/Library/Application Support/EDITH} ;;
    Linux) os=linux; directory=${EDITH_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/edith} ;;
    MINGW*|MSYS*|CYGWIN*) fail 'On Windows, run this in PowerShell instead: irm https://agent.ascii.computer/install.ps1 | iex' ;;
    *) fail "$(uname -s) is not supported. EDITH runs on Windows, macOS and Linux." ;;
  esac

  say 'Looking for Node.js 22.13 or newer'
  node=$(command -v node || true)
  local version='' major=0 minor=0
  if [[ -n $node ]]; then
    version=$("$node" -p 'process.versions.node' 2>/dev/null || true)
    IFS=. read -r major minor _ <<< "${version:-0.0.0}"
  fi
  if [[ -z $node ]] || (( major < 22 || (major == 22 && minor < 13) )); then
    local hint='install the LTS release from https://nodejs.org'
    [[ $os == macos ]] && command -v brew >/dev/null 2>&1 && hint='brew install node'
    fail "Node.js 22.13 or newer is needed${version:+ (found $version)}: $hint, then run this again."
  fi
  printf '    Node.js %s at %s\n' "$version" "$node"
  command -v curl >/dev/null 2>&1 || fail 'curl is needed.'

  say "Installing EDITH ($channel) into $directory"
  local work
  work=$(mktemp -d "${TMPDIR:-/tmp}/edith-install.XXXXXX")
  trap 'rm -rf "$work"' EXIT
  installer="$work/install.mjs"
  curl -fsSL --proto '=https' --tlsv1.2 "$site/install.mjs" -o "$installer"
  code=0
  "$node" "$installer" --dir "$directory" --channel "$channel" || code=$?
  [[ $code == 0 || $code == 3 ]] || fail 'the download or its verification failed (see above). Nothing was installed.'

  say "Adding the edith command to $bin_dir"
  mkdir -p "$bin_dir"
  local launcher="$bin_dir/edith"
  {
    printf '#!/usr/bin/env bash\n'
    printf '# Starts EDITH (installed by https://agent.ascii.computer/install.sh).\n'
    printf 'exec %q %q "$@"\n' "$node" "$directory/src/main.js"
  } > "$launcher.tmp"
  chmod 755 "$launcher.tmp"
  mv -f "$launcher.tmp" "$launcher"

  if [[ $os == linux && -n ${EDITH_ELECTRON_PATH:-} ]]; then
    say 'Adding EDITH to the applications menu'
    EDITH_NODE=$node bash "$directory/scripts/install-edith.sh" --no-deps || printf 'The menu entry could not be created; `edith desktop` still works.\n'
  fi

  printf '\n\033[1;32mEDITH is installed.\033[0m Start it with: edith\n'
  case ":$PATH:" in *":$bin_dir:"*) ;; *) printf 'Add %s to your PATH first, for example:\n  echo '\''export PATH="%s:$PATH"'\'' >> ~/.profile\n' "$bin_dir" "$bin_dir" ;; esac
  printf 'The desktop app needs an Electron you provide on %s: set EDITH_ELECTRON_PATH, then run: edith desktop\n' "$os"
}

main "$@"
