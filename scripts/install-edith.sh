#!/usr/bin/env bash
# The setup script's name before Wingman 27.1. Older bundles, docs and the
# website's installer for releases before 27.1 run it by this name, so it
# stays, through the 27 releases, and runs scripts/install-wingman.sh with
# the same arguments (its output and exit status are that script's).
set -euo pipefail
exec bash "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/install-wingman.sh" "$@"
