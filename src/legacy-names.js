// Names that saved data, pins, scripts or installed releases depend on.
// EDITH preceded Wingman, which preceded Orion. The UI and new requests
// use Orion. test/legacy-names.test.js bounds the remaining uses.
//
// KEPT never changes. DUAL_READ and BEFORE_ORION let Orion read old data.
// WRITTEN_FOR_64 also stays on disk until 6.4 is no longer a rollback
// target (#826). Keep this module pure for the renderer.

// Kept for good.
export const KEPT = /* @__PURE__ */ Object.freeze({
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
  // The terminal command people and their scripts type, beside `orion`.
  terminalCommand: "edith",
  // The line that marks the command script as our own, so an installer
  // replaces it and never a script of the same name it did not write;
  // installers from 6.4 look for this exact line (scripts/install-orion.ps1).
  terminalCommandMark: "rem Wingman's terminal interface, on the desktop runtime's own Node.js (scripts\\install-edith.ps1).",
  // Settings and child processes still understand the first prefix.
  environmentPrefix: "EDITH_",
  // 6.4 uses this path. A junction or symlink keeps it usable after
  // the data moves. See data-dir.js and data-folder-move.js.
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
export const PRE_5_5_MARKERS = /* @__PURE__ */ Object.freeze(["MESSAGE PLACED BY EDITH, SHOWN AS: "]);

// Pre-5.5 spellings also accepted when reading.
export const DUAL_READ = Object.freeze({
  // The bridge prefix a model writes requests with: `orion: NAME({JSON})`
  // is taught; `edith:` (and `tool:`) stay readable for saved conversations
  // and models that copy them (src/protocol.js).
  bridgePrefix: "edith",
  // Debug packs: file names, header and schema (src/debug.js). 6.4 does
  // not list orion-debug-* packs: they are kept where it does not look.
  debugPackPrefix: "edith-debug-",
  debugPackHeader: "EDITH DEBUG PACK",
  debugPackSchema: "edith-debug-v",
  debugPackDataField: "edith_dir",
  // The UI role for Orion's replies (src/ui-roles.js).
  replyRole: "EDITH",
  // Window preferences in the desktop's localStorage: edith.* in the shared
  // Electron profile before 27.1, copied once into Orion's own profile
  // (src/desktop/profile.js), read when no newer value is saved.
  storageKeyPrefix: "edith.",
  // Model-facing result keys a saved conversation may hold; nothing reads
  // them back, so the model is the only reader (src/agent/tool-dispatch.js,
  // src/context.js).
  resultNoteKey: "edith_note",
  truncatedKey: "edith_truncated",
});

// Read under both names, but still written under the old one: 6.4 reads
// these, and 27.1 can fall back to 6.4 (#826).
export const WRITTEN_FOR_64 = /* @__PURE__ */ Object.freeze({
  // Skills in the data folder: 6.4 parses only this fence, and without it a
  // learned skill's metadata (its source, which keeps the curator away)
  // would be lost (src/skill-metadata.js).
  skillMetadataFence: "edith-skill-metadata",
  // Bot notebook versions in the data folder (src/bots.js).
  notebookHeader: "edith-notebook",
  // A stored script's origin; the model is told "orion" (src/scripts.js).
  scriptOrigin: "edith",
  // Data exports: 6.4 imports only these names (src/data-transfer.js).
  exportManifest: "edith-export.json",
  exportDataFolder: "edith-data",
  exportFormat: "edith-export",
  exportReleaseField: "edith",
});

// Compatibility with Wingman. The signed runtime path, enterprise update
// task, detection key and policy are externally managed. Keychain names
// and protected-store entropy keep existing credentials usable. Other
// entries let upgrades find work, preserve pins or update their shortcuts.
// Keep core/lease.js on the original pipe name and Unix socket directory
// so two releases cannot both acquire the scheduler.
export const PREVIOUS_INSTALL = /* @__PURE__ */ Object.freeze({
  machineFolder: "Wingman",
  updateTask: "\\Wingman\\Update",
  detectionKey: "HKLM\\SOFTWARE\\Wingman",
  keyService: "Wingman",
  keyEntropy: "Wingman saved key v1",
  dataFolder: ".wingman",
  folderMarker: ".wingman-data",
  noMove: ".wingman-no-move",
  environmentPrefix: "WINGMAN_",
  installerForwarder: "install-wingman",
  schedulerEntry: "Wingman scheduler",
  terminalCommand: "wingman",
  // An earlier launcher may ask a new desktop to quit during an update.
  launcherQuit: "wingman:quit",
});

export const BEFORE_ORION = Object.freeze({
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
