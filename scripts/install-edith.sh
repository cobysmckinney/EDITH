#!/usr/bin/env bash
# Install a downloaded EDITH AppImage for the current user.
set -euo pipefail

fail() { printf 'EDITH installer: %s\n' "$*" >&2; exit 1; }

if [[ ${1:-} == --help || ${1:-} == -h ]]; then
  printf 'Usage: bash install-edith.sh [path/to/EDITH.AppImage]\nWithout a path, selects the matching AppImage beside this script. No sudo needed.\n'
  exit 0
fi
[[ $# -le 1 ]] || fail 'Expected at most one AppImage path. Use --help for usage.'
[[ $(uname -s) == Linux ]] || fail 'This installer requires Linux.'
case $(uname -m) in
  x86_64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) fail 'Unsupported CPU architecture.' ;;
esac

if [[ $# == 1 ]]; then
  source_image=$1
else
  script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
  shopt -s nullglob
  candidates=("$script_dir"/EDITH-*-application-linux-"$arch".AppImage)
  [[ ${#candidates[@]} == 1 ]] || fail "Expected one Linux $arch EDITH AppImage beside the script; pass its path explicitly."
  source_image=${candidates[0]}
fi
[[ -f $source_image && -r $source_image && -s $source_image ]] || fail "AppImage is missing, empty or unreadable: $source_image"
[[ $source_image == *.AppImage ]] || fail 'Expected an .AppImage file.'
# Catch a wrong-architecture official release even when selected explicitly.
case ${source_image##*/} in
  EDITH-*-application-linux-*.AppImage)
    [[ $source_image == *-linux-"$arch".AppImage ]] || fail "This machine needs the $arch AppImage." ;;
esac

data_home=${XDG_DATA_HOME:-${HOME:?HOME must be set}/.local/share}
[[ $data_home == /* ]] || fail 'XDG_DATA_HOME must be an absolute path.'
[[ $data_home != *$'\n'* && $data_home != *$'\r'* && $data_home != *$'\t'* ]] || fail 'Installation path contains unsupported control characters.'
install_dir=$data_home/edith
applications_dir=$data_home/applications
mkdir -p -- "$install_dir" "$applications_dir"
image_tmp=''
desktop_tmp=''
trap 'rm -f -- "${image_tmp:-}" "${desktop_tmp:-}"' EXIT
image_tmp=$(mktemp "$install_dir/.EDITH.AppImage.XXXXXX")
cp -- "$source_image" "$image_tmp"
chmod 755 "$image_tmp"

# Desktop Exec has its own quoting rules, in addition to desktop-string escapes.
exec_path=$install_dir/EDITH.AppImage
exec_path=${exec_path//\\/\\\\\\\\}
exec_path=${exec_path//\"/\\\\\"}
exec_path=${exec_path//\$/\\\\\$}
exec_path=${exec_path//\`/\\\\\`}
exec_path=${exec_path//%/%%}
desktop_tmp=$(mktemp "$applications_dir/.edith.desktop.XXXXXX")
cat > "$desktop_tmp" <<EOF
[Desktop Entry]
Type=Application
Name=EDITH
Comment=Personal and workflow assistant
Exec="$exec_path"
Icon=application-x-executable
Terminal=false
Categories=Utility;
EOF
chmod 644 "$desktop_tmp"
# Stage beside each destination so replacement does not expose a partial file.
mv -fT -- "$image_tmp" "$install_dir/EDITH.AppImage"
mv -fT -- "$desktop_tmp" "$applications_dir/edith.desktop"
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$applications_dir" || printf 'Could not refresh the menu cache; log out and back in if EDITH is not visible.\n' >&2
fi
printf 'Installed EDITH to %s\nLaunch EDITH from your applications menu.\n' "$install_dir/EDITH.AppImage"
