// What the launcher prints about itself: --help and --version (src/cli.js).
import { resolve } from "node:path";
import { PACKAGE_ROOT } from "./constants.js";
import { currentRelease } from "./update/release.js";
import { displayVersion } from "./update/version-scheme.js";
import { installRoot, readActive } from "./update/versions.js";
import { DATA_DIR_LABEL } from "./data-dir.js";

// One line per mode. On Windows wingman.cmd (and edith.cmd) runs src\main.js
// with the desktop runtime as Node (scripts/install-wingman.ps1); the shortcuts
// take the same modes.
export const USAGE = [
  "Usage: wingman [mode]    (or: node src/main.js [mode])",
  "",
  "  (no mode)              the terminal interface",
  "  desktop                the desktop app",
  "  desktop --detach       the desktop app, without keeping this console open",
  "  scheduler              run scheduled tasks until stopped",
  "  run-job <id>           run one scheduled task now",
  "  check                  unpack the desktop runtime and test that it starts",
  "  debug                  save a debug pack: metadata only, for reporting a problem",
  "  debug --read [file]    show what a debug pack holds (debug --help lists every option)",
  "  export <folder>        copy your data (no API keys unless --with-keys) to move it to another computer",
  "  import <folder>        bring an export into this computer's Wingman (--replace for existing data)",
  "  data-folder            where your data is; --revert moves it back to its old name (support)",
  `  uninstall [--data]     remove this installed copy; --data also deletes ${DATA_DIR_LABEL}`,
  "  update [--channel X]   bring this installed copy up to date now (stable or beta)",
  "  update-task on|off     Windows installs updates by itself (a copy under Program Files; as an administrator)",
  "  --version              the version, commit, channel and kind of copy",
  "  --help                 this text",
  "",
  "The edith command, Wingman's name before, still works the same way.",
].join("\n");

function commitLine(release) {
  if (!release.commit) return "Commit:   unknown";
  const day = release.releasedAt ? `, ${release.checkout ? "committed" : "released"} ${release.releasedAt.slice(0, 10)}` : "";
  return `Commit:   ${release.commit}${day}`;
}

// Whether this is a git checkout or an installed copy, and where. An
// installed copy also says which channel it follows and, when the launcher
// started a release from versions/, the folder that release runs from.
function copyLines(release, packageRoot) {
  if (release.checkout) return [`Copy:     git checkout in ${packageRoot} (updated with git)`];
  const root = installRoot(packageRoot);
  if (!release.commit) return [`Copy:     ${root} (no release information: neither installed by the installer nor a git checkout)`];
  const lines = [`Copy:     installed in ${root}, ${readActive(root).channel} channel`];
  if (resolve(packageRoot) !== root) lines.push(`Release:  running from ${packageRoot}`);
  return lines;
}

// "Wingman 27.1 (27.1.0)": the name people see, then the stored version
// (src/update/version-scheme.js); "Wingman 6.4.0" before 27.
function versionLine(release) {
  const shown = displayVersion(release.version, release);
  return shown === release.version ? `Wingman ${shown}` : `Wingman ${shown} (${release.version})`;
}

// The lines `--version` prints for the copy at packageRoot (the release the
// launcher started, which in an updated install is not the install folder).
export function versionText(packageRoot = PACKAGE_ROOT) {
  const release = currentRelease(packageRoot);
  return [versionLine(release), commitLine(release), ...copyLines(release, packageRoot), `Node.js:  ${process.version}`].join("\n");
}
