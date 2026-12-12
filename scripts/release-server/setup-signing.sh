#!/bin/bash
# Installs what the release server signs the release's PowerShell scripts
# with (scripts/code-signing-jsign.js): Java and jsign, osslsigncode, and the
# public root certificate the signatures and their timestamps chain to.
# setup.sh runs it as root; running it again is harmless. It never touches
# secrets: metadata.json and the signing identity are added by hand (see
# "Signing on the release server" in docs/maintaining.md).
#   setup-signing.sh [<signing folder>]   default /etc/wingman-release/signing
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }

SIGNING_DIR=${1:-/etc/wingman-release/signing}
# jsign signs with Azure Artifact Signing as its keystore from 7.0 on.
JSIGN_VERSION=7.6
JSIGN_SHA256=6cf58aa080e7ff82656f320cff8d4a3bff30408df8766806dcba3740dd839fa5
JSIGN_URL="https://github.com/ebourg/jsign/releases/download/$JSIGN_VERSION/jsign-$JSIGN_VERSION.jar"
# Microsoft Identity Verification Root Certificate Authority 2020 (DER): the
# root of Artifact Signing's certificates and of its timestamps.
ROOT_SHA256=5367f20c7ade0e2bca790915056d086b720c33c1fa2a2661acf787e3292e1270
ROOT_URL='https://www.microsoft.com/pkiops/certs/Microsoft%20Identity%20Verification%20Root%20Certificate%20Authority%202020.crt'
LIB_DIR=/usr/local/lib/wingman-release

# download <url> <sha256> <target>: the file only if it has that SHA-256.
download() {
  local partial="$3.partial"
  curl -fsSL --proto '=https' -o "$partial" "$1"
  if ! printf '%s  %s\n' "$2" "$partial" | sha256sum -c --status; then
    rm -f "$partial"
    echo "$1 does not have the SHA-256 this script expects ($2)." >&2
    exit 1
  fi
  mv -f "$partial" "$3"
}

apt-get install -y -qq --no-install-recommends default-jre-headless osslsigncode openssl >/dev/null
# osslsigncode verifies PowerShell scripts from 2.8 on (Debian 13 has 2.9).
version=$(osslsigncode --version 2>&1 | grep -o '[0-9]\+\.[0-9]\+' | head -1 || true)
if [ -z "$version" ] || [ "$(printf '%s\n2.8\n' "$version" | sort -V | head -1)" != 2.8 ]; then
  echo "osslsigncode 2.8 or later is needed to check signed PowerShell scripts, have ${version:-none}" >&2
  exit 1
fi

install -d -m 755 "$LIB_DIR"
jar="$LIB_DIR/jsign-$JSIGN_VERSION.jar"
[ -f "$jar" ] && printf '%s  %s\n' "$JSIGN_SHA256" "$jar" | sha256sum -c --status || download "$JSIGN_URL" "$JSIGN_SHA256" "$jar"
chmod 644 "$jar"
# The jsign command scripts/code-signing-jsign.js finds on PATH.
printf '#!/bin/sh\nexec java -jar %s "$@"\n' "$jar" > /usr/local/bin/jsign
chmod 755 /usr/local/bin/jsign

install -d -m 750 -o root -g wingman "$SIGNING_DIR"
root_der=$(mktemp)
download "$ROOT_URL" "$ROOT_SHA256" "$root_der"
openssl x509 -inform DER -in "$root_der" -out "$SIGNING_DIR/roots.pem"
rm -f "$root_der"
chown root:wingman "$SIGNING_DIR/roots.pem"; chmod 644 "$SIGNING_DIR/roots.pem"

missing=""
[ -s "$SIGNING_DIR/metadata.json" ] || missing="$missing $SIGNING_DIR/metadata.json"
[ -s "$(dirname "$SIGNING_DIR")/azure-signing.json" ] || missing="$missing $(dirname "$SIGNING_DIR")/azure-signing.json"
echo "Installed jsign $JSIGN_VERSION ($(java -version 2>&1 | head -1)), osslsigncode $version and $SIGNING_DIR/roots.pem."
[ -z "$missing" ] || echo "Still to add by hand for signing:$missing (see docs/maintaining.md, Signing on the release server)."
