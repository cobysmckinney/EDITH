// The oldest Node.js Wingman starts on, and how an update that needs a newer
// one is held (#833).
//
// Windows runs Wingman on the Node.js inside its pinned desktop runtime;
// macOS and Linux run it on the user's own Node.js. package.json `engines`
// and the installers already ask for Node.js 24, but a copy installed
// earlier may still start on Node.js 22: until this floor is raised (the
// release after 27.1), such a copy keeps starting and updating. Each release
// names its floor in its signed manifest (`minimumNode`, written by
// scripts/release-build.js from MINIMUM_NODE_MAJOR below), and the updater
// does not stage a release the Node.js that starts Wingman cannot run.
// Node built-ins and Wingman's pure modules only.
import { readEnv } from "./env-names.js";
import { displayVersion } from "./update/version-scheme.js";

// src/cli.js refuses to start on anything older. The release build reads
// this line as written (scripts/release-build.js, releaseNodeFloor).
export const MINIMUM_NODE_MAJOR = 22;

// The floor the next release raises it to, announced by nextNodeNotice.
export const NEXT_MINIMUM_NODE_MAJOR = 24;

export const NODE_DOWNLOAD_URL = "https://nodejs.org";

// The major version of "24.1.0" or "v22.13.0", or null.
export function nodeMajor(version) {
  const match = /^v?(\d+)\.\d+\.\d+/.exec(String(version ?? ""));
  return match ? Number(match[1]) : null;
}

// The version of the Node.js that starts Wingman, or null when it is not
// known. On Windows that is the desktop runtime a release brings itself, so
// there is nothing to compare (null). Elsewhere the desktop runs in Electron,
// whose Node.js is not the one that starts Wingman: the launcher passes its
// own version in WINGMAN_LAUNCHER_NODE_VERSION (src/desktop/launch.js). A plain
// Node.js process (the terminal, the scheduler, `update`) is that Node.js.
export function launcherNodeVersion({ platform = process.platform, env = process.env, proc = process } = {}) {
  if (platform === "win32") return null;
  const passed = readEnv(env, "LAUNCHER_NODE_VERSION");
  if (nodeMajor(passed) !== null) return passed;
  return proc.versions?.electron ? null : proc.versions?.node ?? null;
}

// Why a release cannot be staged on this Node.js, or null: when its signed
// manifest names a newer floor than the Node.js that would start it. A
// manifest without `minimumNode` is from a release that starts on Node.js 22.
// installing: a new copy (the installer), not an update.
export function releaseNodeHold(manifest, nodeVersion, { installing = false } = {}) {
  const needed = manifest?.minimumNode;
  const running = nodeMajor(nodeVersion);
  if (!Number.isSafeInteger(needed) || running === null || running >= needed) return null;
  const release = manifest.version ? `Wingman ${displayVersion(manifest.version)}` : "The newest Wingman release";
  return `${release} needs Node.js ${needed} or newer, and Wingman runs on Node.js ${String(nodeVersion).replace(/^v/, "")} here, ` +
    `so ${installing ? "it was not installed" : "the update waits"}. Install the LTS release from ${NODE_DOWNLOAD_URL}, then ${installing ? "run the installer" : "start Wingman"} again.`;
}

// The one notice for a copy that starts on a Node.js older than the next
// release needs (macOS and Linux only), or null.
export function nextNodeNotice(nodeVersion, { platform = process.platform } = {}) {
  if (platform === "win32") return null;
  const running = nodeMajor(nodeVersion);
  if (running === null || running >= NEXT_MINIMUM_NODE_MAJOR) return null;
  return `The next Wingman release needs Node.js ${NEXT_MINIMUM_NODE_MAJOR}. Install it from nodejs.org.`;
}
