#!/usr/bin/env bash
# Installs Wingman on macOS and Linux:
#   curl -fsSL https://agent.ascii.computer/install.sh | bash
# Options (environment variables):
#   WINGMAN_CHANNEL=beta          stable (default) or beta
#   WINGMAN_INSTALL_DIR=<folder>  default ~/Library/Application Support/Wingman (macOS)
#                               or ${XDG_DATA_HOME:-~/.local/share}/wingman (Linux);
#                               the EDITH / edith folder instead where a copy
#                               installed before the rename to Wingman is
#   WINGMAN_BIN_DIR=<folder>      where the `wingman` command goes (default ~/.local/bin),
#                                 with `edith`, its name before, beside it
# Each one may still be given by the EDITH_ name it had before (EDITH_CHANNEL,
# ...); the WINGMAN_ one wins when both are set.
#
# Run it again to update: a newer release is downloaded beside the installed
# one and starts the next time Wingman does. Without WINGMAN_CHANNEL an installed
# copy keeps the channel it follows. Remove it (it asks first, and keeps your
# data in ~/.edith) with: wingman uninstall
#
# It needs Node.js 24 or newer, then downloads install.mjs from this site
# and runs it: it checks the release's Ed25519 signature and every file's
# SHA-256 before anything is installed (read it at
# https://agent.ascii.computer/install.mjs). On Windows use PowerShell:
#   irm https://agent.ascii.computer/install.ps1 | iex
#
# The desktop app's pinned runtime is built for Windows x64. Here Wingman runs
# in the terminal (`wingman`), or as the desktop app with an Electron you
# provide: set WINGMAN_ELECTRON_PATH and run `wingman desktop`.
set -euo pipefail

# Everything runs from main, after the whole script has arrived: a cut-off
# download cannot run half of it.
main() {
  local site='https://agent.ascii.computer'
  # A setting: WINGMAN_<name>, else EDITH_<name>, the name it had before.
  setting() { local current="WINGMAN_$1" legacy="EDITH_$1"; printf '%s' "${!current:-${!legacy:-}}"; }
  local chosen_channel chosen_directory chosen_bin electron
  chosen_channel=$(setting CHANNEL) chosen_directory=$(setting INSTALL_DIR) chosen_bin=$(setting BIN_DIR) electron=$(setting ELECTRON_PATH)
  local channel=${chosen_channel:-stable}
  local bin_dir=${chosen_bin:-$HOME/.local/bin}
  local os directory node installer code
  # What a failure leaves: nothing installed, or an installed copy as it was.
  local existing='' nothing='Nothing was installed.'

  # What the installer prints: a heading, one line per finished step, closing
  # lines; install.mjs prints its steps in the same shape. Colours only on a
  # terminal (and not with NO_COLOR), symbols only where the locale is UTF-8.
  local ok='+' bad='x' rule='-------------' green='' red='' dim='' bold='' reset=''
  if [[ -t 1 ]]; then
    if [[ -z ${NO_COLOR:-} ]]; then green=$'\033[92m' red=$'\033[91m' dim=$'\033[90m' bold=$'\033[1m' reset=$'\033[0m'; fi
    case ${LC_ALL:-${LC_CTYPE:-${LANG:-}}} in
      *[Uu][Tt][Ff]-8*|*[Uu][Tt][Ff]8*)
        # Octal UTF-8 for a check mark, a ballot x and a line: macOS ships a
        # bash too old for \u escapes.
        ok=$'\342\234\223' bad=$'\342\234\227' rule=$(printf '\342\224\200%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13) ;;
    esac
  fi

  heading() { printf '\n  %sW I N G M A N%s\n  %s%s%s\n  %s\n  %s%s%s\n\n' "$bold" "$reset" "$dim" "$rule" "$reset" "$1" "$dim" "$2" "$reset"; }
  step() { printf '  %s%s%s %s%s\n' "$green" "$ok" "$reset" "$1" "${2:+  $dim$2$reset}"; }
  closing() {
    printf '\n  %s%s%s\n' "$1" "$2" "$reset"
    shift 2
    local line
    for line in "$@"; do printf '  %s\n' "$line"; done
    printf '\n'
  }
  # Says why (with any further lines under it) and that nothing was installed.
  fail() {
    printf '  %s%s%s %s\n' "$red" "$bad" "$reset" "$1" >&2
    shift
    local line
    for line in "$@"; do printf '    %s\n' "$line" >&2; done
    closing "$red" "$nothing" >&2
    exit 1
  }

  case $channel in stable|beta) ;; *) fail "WINGMAN_CHANNEL must be stable or beta, not '$channel'." ;; esac
  # Wingman was called EDITH before 5.5: a copy installed under that name is
  # brought up to date where it is, not installed a second time.
  default_directory() { if [[ -f $1/src/main.js ]]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }
  case $(uname -s) in
    Darwin) os=macos; directory=${chosen_directory:-$(default_directory "$HOME/Library/Application Support/EDITH" "$HOME/Library/Application Support/Wingman")} ;;
    Linux) os=linux; directory=${chosen_directory:-$(default_directory "${XDG_DATA_HOME:-$HOME/.local/share}/edith" "${XDG_DATA_HOME:-$HOME/.local/share}/wingman")} ;;
    MINGW*|MSYS*|CYGWIN*) fail 'On Windows, run this in PowerShell instead:' 'irm https://agent.ascii.computer/install.ps1 | iex' ;;
    *) fail "$(uname -s) is not supported. Wingman runs on Windows, macOS and Linux." ;;
  esac
  # The commands are run from any folder, so the paths written into them
  # are absolute: a relative WINGMAN_INSTALL_DIR or WINGMAN_BIN_DIR means "from here".
  case $directory in /*) ;; *) directory=$PWD/${directory#./} ;; esac
  case $bin_dir in /*) ;; *) bin_dir=$PWD/${bin_dir#./} ;; esac
  if [[ -f $directory/src/main.js ]]; then
    existing=1 nothing='Nothing was changed.'
    heading 'Updating Wingman' "$directory"
  else
    heading "Installing the $channel release" "$directory"
  fi

  node=$(command -v node || true)
  local version='' major=0 minor=0
  if [[ -n $node ]]; then
    version=$("$node" -p 'process.versions.node' 2>/dev/null || true)
    IFS=. read -r major minor _ <<< "${version:-0.0.0}"
  fi
  # Node.js is never installed for you: install it yourself, then run this again.
  if [[ -z $node ]] || (( major < 24 )); then
    local hint='Install the LTS release (24 or newer) from https://nodejs.org'
    [[ $os == macos ]] && command -v brew >/dev/null 2>&1 && hint='Run: brew install node'
    fail "Wingman needs Node.js 24 or newer${version:+ (found $version)}." "$hint, then run this again."
  fi
  step "Node.js $version" "$node"
  command -v curl >/dev/null 2>&1 || fail 'curl is needed.'

  # Not local: the trap runs when the script exits, after main has returned.
  wingman_install_work=$(mktemp -d "${TMPDIR:-/tmp}/wingman-install.XXXXXX")
  trap 'rm -rf "$wingman_install_work"' EXIT
  installer="$wingman_install_work/install.mjs"
  # curl says what went wrong (-S) above the line that names the download.
  curl -fsSL --proto '=https' --tlsv1.2 "$site/install.mjs" -o "$installer" || fail "Could not download $site/install.mjs"
  # The channel is passed only when it was asked for: an installed copy
  # otherwise keeps the one it follows.
  local arguments=(--dir "$directory")
  if [[ -n $chosen_channel ]]; then arguments+=(--channel "$channel"); fi
  code=0
  "$node" "$installer" "${arguments[@]}" || code=$?
  # The download or its verification failed, and install.mjs has said why.
  # 3: there was nothing to do (the installed copy is up to date).
  if [[ $code != 0 && $code != 3 ]]; then closing "$red" "$nothing" >&2; exit 1; fi

  # The command names the folder by its real path: the launcher of a copy
  # installed earlier does nothing when it is reached through a symbolic link.
  if [[ -d $directory ]]; then directory=$(cd "$directory" && pwd -P); fi

  mkdir -p "$bin_dir"
  # The wingman command, and edith, its name before, which keeps working.
  # wingman is written only where there is none yet or it is one this
  # script wrote: another program's command of that name stays.
  local mark='# Starts Wingman (installed by https://agent.ascii.computer/install.sh).'
  local name launcher command=''
  for name in wingman edith; do
    launcher="$bin_dir/$name"
    if [[ $name == wingman && -e $launcher ]] && ! grep -qF "$mark" "$launcher" 2>/dev/null; then
      printf '    %s is another program'"'"'s, so it was left as it is.\n' "$launcher"
      continue
    fi
    {
      printf '#!/usr/bin/env bash\n'
      printf '%s\n' "$mark"
      printf 'exec %q %q "$@"\n' "$node" "$directory/src/main.js"
    } > "$launcher.tmp"
    chmod 755 "$launcher.tmp"
    mv -f "$launcher.tmp" "$launcher"
    step "The $name command" "$launcher"
    command=${command:-$name}
  done

  if [[ $os == linux && -n $electron ]]; then
    # The installed copy's setup prints its own step (SETUP_NESTED: no
    # heading). Both names: the copy may be a release before 27.1, whose
    # setup is install-edith.sh only.
    local setup="$directory/scripts/install-wingman.sh"
    [[ -f $setup ]] || setup="$directory/scripts/install-edith.sh"
    WINGMAN_SETUP_NESTED=1 EDITH_SETUP_NESTED=1 WINGMAN_NODE=$node EDITH_NODE=$node \
      WINGMAN_ELECTRON_PATH=$electron EDITH_ELECTRON_PATH=$electron bash "$setup" --no-deps ||
      printf '    The applications-menu entry could not be created; `%s desktop` still works.\n' "$command"
  fi

  local next=("Start it with: $command")
  case ":$PATH:" in
    *":$bin_dir:"*) ;;
    *) next+=("Add $bin_dir to your PATH first, for example:" "  echo 'export PATH=\"$bin_dir:\$PATH\"' >> ~/.profile") ;;
  esac
  next+=("The desktop app needs an Electron you provide on $os: set WINGMAN_ELECTRON_PATH, then run: $command desktop")
  local outcome='Wingman is installed.'
  if [[ -n $existing && $code == 0 ]]; then outcome='Wingman is updated.'; fi
  if [[ -n $existing && $code == 3 ]]; then outcome='Wingman is installed. Nothing needed to change.'; fi
  closing "$green" "$outcome" "${next[@]}"
}

main "$@"
