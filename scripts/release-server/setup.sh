#!/bin/bash
# Sets up (or updates) a Debian 13 release server for wingman-release. Run as
# root from a checkout: sudo scripts/release-server/setup.sh
# Re-running it updates the command and the timer; it never touches secrets.
# Afterwards put the secrets in /etc/wingman-release/ (see the header of
# wingman-release), set SITE_HOST in /etc/wingman-release/config, and run
# `sudo wingman-release check`.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }

# Node.js 22 (NodeSource), the GitHub CLI and PowerShell, from their signed apt
# repositories. PowerShell and the X11 libraries the Cua driver loads are what
# npm test needs on Linux, as on GitHub's Ubuntu runners.
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg git zip unzip openssh-client >/dev/null
apt-get install -y -qq --no-install-recommends libx11-6 libxi6 libxkbcommon0 >/dev/null
install -d -m 755 /etc/apt/keyrings
if [ ! -f /etc/apt/sources.list.d/nodesource.list ]; then
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
fi
if [ ! -f /etc/apt/sources.list.d/github-cli.list ]; then
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list
fi
if ! ls /etc/apt/sources.list.d/microsoft-prod.* >/dev/null 2>&1; then
  . /etc/os-release
  curl -fsSL -o /tmp/packages-microsoft-prod.deb "https://packages.microsoft.com/config/debian/$VERSION_ID/packages-microsoft-prod.deb"
  dpkg -i /tmp/packages-microsoft-prod.deb >/dev/null && rm /tmp/packages-microsoft-prod.deb
fi
apt-get update -qq
apt-get install -y -qq nodejs gh powershell >/dev/null
node -e 'const [a,b]=process.versions.node.split(".").map(Number); if (a<22||(a===22&&b<13)) { console.error("Node.js 22.13+ needed, have "+process.version); process.exit(1) }'

# The service account: it alone reads the secrets and runs releases.
id wingman >/dev/null 2>&1 || useradd --system --home-dir /var/lib/wingman-release --shell /usr/sbin/nologin wingman
install -d -m 750 -o wingman -g wingman /var/lib/wingman-release
install -d -m 750 -o root -g wingman /etc/wingman-release
[ -f /etc/wingman-release/config ] || cat > /etc/wingman-release/config <<'EOF'
# wingman-release settings (shell). Defaults are in /usr/local/bin/wingman-release.
# SITE_HOST: the web host account whose key entry runs wingman-site-deploy-command.
SITE_HOST=
# PLATFORMS: the prebuilt dependency sets each release carries.
PLATFORMS=win32-x64
EOF
chmod 640 /etc/wingman-release/config; chown root:wingman /etc/wingman-release/config

# What the PowerShell scripts are signed with: Java and jsign, osslsigncode,
# Microsoft's root certificate (/etc/wingman-release/signing).
bash "$here/setup-signing.sh" /etc/wingman-release/signing

install -m 755 "$here/wingman-release" /usr/local/bin/wingman-release
install -m 644 "$here/wingman-release-nightly.service" "$here/wingman-release-nightly.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now wingman-release-nightly.timer
echo "Installed wingman-release ($(node -v), $(gh --version | head -1))."
