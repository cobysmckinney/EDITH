// The EDITH names that stay, and why (#764). Wingman was called EDITH before
// 5.5; everything people read now says Wingman, but installed copies, saved
// data and other programs still depend on some of the old names. This module
// is the list: a name below is kept on purpose. test/legacy-names.test.js
// checks that each one is where its comment says, and freezes how often
// src/ says "edith" outside comments, file by file, so a new use fails until
// it is listed here or the count is raised on purpose. The request-budget
// test checks that no request the model reads says EDITH but the data
// folder's path.
//
// Pure, with no imports: the renderer bundles it too.
//
// Three kinds of name:
// - KEPT: written under the old name for good. Changing it would break
//   installed copies, pins, sign-ins or other people's scripts.
// - DUAL_READ: read under both names; this release writes the Wingman one.
// - WRITTEN_FOR_64: read under both names, but still written under the old
//   one, because 6.4 reads it and a 27.1 copy can fall back to 6.4 (#826).
//   The writer switches in the release after 27.1.

// Kept for good.
export const KEPT = Object.freeze({
  // Windows keys taskbar pins, notification settings and the Start Menu
  // shortcut that lets toasts show by it; all-users shortcuts are only
  // rewritten by an administrator (src/desktop/app-identity.js).
  appUserModelId: "EDITH.Desktop",
  // Every installed copy rejects a release manifest with another name
  // (src/update/release.js).
  manifestName: "EDITH",
  // The repository installed copies download releases from
  // (src/update/release-envelope.js).
  releaseRepository: "cobysmckinney/EDITH",
  // The entropy of the Microsoft 365 sign-in's DPAPI protection and its
  // marker: another value signs every user out (src/graph/token-store.js).
  graphSignInEntropy: "EDITH Microsoft Graph sign-in v1",
  graphSignInMarker: "edith-data:",
  // The first line of the website installers, which saved copies of
  // install.ps1 check (site/public/install.mjs).
  installerMark: "// EDITH installer",
  // The Linux applications-menu entry: its id is what docks pin.
  linuxMenuEntry: "edith.desktop",
  // The terminal command people and their scripts type, beside `wingman`.
  terminalCommand: "edith",
  // The line that marks the command script as Wingman's own, so an installer
  // replaces it and never a script of the same name it did not write;
  // installers from 6.4 look for this exact line (scripts/install-wingman.ps1).
  terminalCommandMark: "rem Wingman's terminal interface, on the desktop runtime's own Node.js (scripts\\install-edith.ps1).",
  // Settings and parent-to-child variables read as WINGMAN_X, then EDITH_X
  // (src/env-names.js).
  environmentPrefix: "EDITH_",
  // The data folder's old name. The folder is ~/.wingman; 27.1 moves it there
  // at a host's start and leaves a junction (a symlink on macOS and Linux) at
  // ~/.edith, through which 6.4 and paths saved under the old name still find
  // it (#765, src/data-folder-move.js). A copy that cannot move yet keeps it
  // (src/data-dir.js).
  dataFolder: ".edith",
  // The per-user desktop runtime folder: shortcuts, pins and the edith
  // command point at electron.exe inside it (src/desktop/launch.js).
  runtimeCacheFolder: "edith-electron",
  // The forwarders older bundles, docs and administrators' scripts run;
  // kept through the 27 releases (scripts/install-edith.*).
  installerForwarder: "install-edith",
});

// Markers saved conversations from before 5.5 carry; read forever
// (src/agent/host-posts.js).
export const PRE_5_5_MARKERS = Object.freeze(["MESSAGE PLACED BY EDITH, SHOWN AS: "]);

// Read under both names; written under the Wingman one.
export const DUAL_READ = Object.freeze({
  // The bridge prefix a model writes requests with: `wingman: NAME({JSON})`
  // is taught; `edith:` (and `tool:`) stay readable for saved conversations
  // and models that copy them (src/protocol.js).
  bridgePrefix: "edith",
  // Debug packs: file names, header and schema (src/debug.js). 6.4 does
  // not list wingman-debug-* packs: they are kept where it does not look.
  debugPackPrefix: "edith-debug-",
  debugPackHeader: "EDITH DEBUG PACK",
  debugPackSchema: "edith-debug-v",
  debugPackDataField: "edith_dir",
  // The UI role for Wingman's replies (src/ui-roles.js).
  replyRole: "EDITH",
  // Window preferences in the desktop's localStorage: edith.* in the shared
  // Electron profile before 27.1, copied once into Wingman's own profile
  // (src/desktop/profile.js), read when no wingman.* value is saved.
  storageKeyPrefix: "edith.",
  // Model-facing result keys a saved conversation may hold; nothing reads
  // them back, so the model is the only reader (src/agent/tool-dispatch.js,
  // src/context.js).
  resultNoteKey: "edith_note",
  truncatedKey: "edith_truncated",
});

// Read under both names, but still written under the old one: 6.4 reads
// these, and 27.1 can fall back to 6.4 (#826).
export const WRITTEN_FOR_64 = Object.freeze({
  // Skills in the data folder: 6.4 parses only this fence, and without it a
  // learned skill's metadata (its source, which keeps the curator away)
  // would be lost (src/skill-metadata.js).
  skillMetadataFence: "edith-skill-metadata",
  // Bot notebook versions in the data folder (src/bots.js).
  notebookHeader: "edith-notebook",
  // A stored script's origin; the model is told "wingman" (src/scripts.js).
  scriptOrigin: "edith",
  // Data exports: 6.4 imports only these names (src/data-transfer.js).
  exportManifest: "edith-export.json",
  exportDataFolder: "edith-data",
  exportFormat: "edith-export",
  exportReleaseField: "edith",
});

// Before Orion, the app shipped as Wingman. Continue to understand its
// preferences, reply role and bridge requests in saved work. The same
// names in the data and installer formats are documented above.
export const BEFORE_ORION = Object.freeze({
  // An earlier launcher may ask a new desktop to quit during an update.
  launcherQuit: "wingman:quit",
  storageKeyPrefix: "wingman.",
  replyRole: "WINGMAN",
  bridgePrefix: "wingman",
});

// Step back one generation at a time. An empty saved value is a real
// choice, so the caller must only try this key when the newer one is absent.
export function legacyStorageKey(key) {
  if (typeof key !== "string") return null;
  if (key.startsWith("orion.")) return BEFORE_ORION.storageKeyPrefix + key.slice("orion.".length);
  if (key.startsWith(BEFORE_ORION.storageKeyPrefix)) return DUAL_READ.storageKeyPrefix + key.slice(BEFORE_ORION.storageKeyPrefix.length);
  return null;
}
