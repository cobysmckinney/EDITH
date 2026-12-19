// The desktop window's own preferences (#748, #749), in
// ~/.edith/desktop-preferences.json: a file of its own that no older release
// reads (#826), so 6.4 run on this data neither warns about unknown config
// keys nor drops them when it saves.
//
//   autoDoneDays  a chat left idle this many days becomes Done by itself
//                 (0: never). Never a chat at work, waiting on the user, with
//                 a result not yet seen, pinned, a bot's or waiting in its browser
//                 (chats.js autoDone).
//   modelDone     Orion may mark a chat whose work it finished Done, once
//                 the user has seen the reply and left the chat (on unless
//                 turned off; chats/model-done.js).
//   showUsage     tokens and cost under each reply and in the chat's menu.
//                 New installs start with it off, an existing install keeps
//                 the figures it always showed.
//   theme         "system", "light" or "dark" (#747): the window's colours,
//                 applied through nativeTheme.themeSource before it opens.
//                 Text size is not here: it is the zoom level in
//                 desktop-zoom.json, which Ctrl+= and Ctrl+- also change.
//
// The file is written whole on the first start that has none, so an install
// that is new then stays new; fields it does not know are kept on save.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { defineStore } from "../core/store.js";
import { CONFIG_DIR, CONFIG_PATH, USAGE_PATH, SESSION_DIR, PROVIDERS_PATH } from "../constants.js";

export const PREFERENCES_PATH = join(CONFIG_DIR, "desktop-preferences.json");
// The choices Settings, Bots and tasks offers for automatic Done, in days.
export const AUTO_DONE_CHOICES = Object.freeze([0, 1, 3, 7, 14, 30]);
export const DEFAULT_AUTO_DONE_DAYS = 7;
// Theme in Settings, General, Appearance; "system" follows the computer.
export const THEMES = Object.freeze(["system", "light", "dark"]);
// Every preference the file holds. None is a secret, so the file goes into
// the data export as it is (src/data-transfer.js); test/data-transfer.test.js
// fails when a name here looks like one.
export const PREFERENCE_KEYS = Object.freeze(["autoDoneDays", "showUsage", "modelDone", "theme"]);

function parsePreferences(text) {
  const value = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Not a preferences file.");
  return value;
}

const preferencesStore = (path) => defineStore({ name: "desktop-preferences", path, parse: parsePreferences });

// The file's text as the data export carries it and an import restores it:
// checked as the store reads it (throws when it is not a preferences file),
// fields this release does not know kept.
export const portablePreferences = (text) => parsePreferences(text);

// Writes imported preferences through the store, under its lock.
export function restorePreferences(value, path = PREFERENCES_PATH) {
  preferencesStore(path).replace(value);
}

// Whether Orion was used here before this file existed: a setting, a
// provider, a usage ledger or a saved conversation. A first launch has none.
export function existingInstall({ config = CONFIG_PATH, providers = PROVIDERS_PATH, usage = USAGE_PATH, sessions = SESSION_DIR } = {}) {
  if ([config, providers, usage].some((path) => existsSync(path))) return true;
  try { return readdirSync(sessions).some((name) => name.endsWith(".json")); } catch { return false; }
}

// The preferences as the window uses them, from what is saved (missing or
// unusable values are the defaults; fresh: what a new install starts with).
export function preferencesView(saved = {}, { fresh = true } = {}) {
  const days = Number.isInteger(saved.autoDoneDays) && AUTO_DONE_CHOICES.includes(saved.autoDoneDays) ? saved.autoDoneDays : DEFAULT_AUTO_DONE_DAYS;
  const showUsage = typeof saved.showUsage === "boolean" ? saved.showUsage : !fresh;
  const modelDone = saved.modelDone !== false;
  const theme = THEMES.includes(saved.theme) ? saved.theme : "system";
  return { autoDoneDays: days, showUsage, modelDone, theme };
}

// A change from the renderer, checked whole before anything is saved.
export function checkPreferenceChanges(changes) {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new Error("Invalid preferences.");
  const checked = {};
  for (const [key, value] of Object.entries(changes)) {
    if (key === "autoDoneDays") {
      if (!Number.isInteger(value) || !AUTO_DONE_CHOICES.includes(value)) throw new Error("Choose when inactive work moves to Done.");
      checked.autoDoneDays = value;
    } else if (key === "showUsage") {
      if (typeof value !== "boolean") throw new Error("Invalid usage setting.");
      checked.showUsage = value;
    } else if (key === "modelDone") {
      if (typeof value !== "boolean") throw new Error("Invalid Done setting.");
      checked.modelDone = value;
    } else if (key === "theme") {
      if (!THEMES.includes(value)) throw new Error("Choose System, Light or Dark.");
      checked.theme = value;
    } else throw new Error("Unknown preference.");
  }
  return checked;
}

// path: the file; isExisting(): whether this is an install used before
// (existingInstall), asked only when the file is first written.
export function createPreferences({ path = PREFERENCES_PATH, isExisting = existingInstall } = {}) {
  const store = preferencesStore(path);
  let fresh = null;
  return {
    path,
    // Writes the file on the first start without one: showUsage records
    // whether this install is new. Safe to call on every start.
    async ensure() {
      await store.updateAsync((saved) => {
        if (typeof saved.showUsage === "boolean") return undefined;
        return { ...saved, showUsage: isExisting() };
      });
      return this.read();
    },
    read() {
      const saved = store.read();
      if (fresh === null) fresh = typeof saved.showUsage !== "boolean" && !isExisting();
      return preferencesView(saved, { fresh });
    },
    // Saves checked changes and returns the new view.
    async set(changes) {
      const checked = checkPreferenceChanges(changes);
      const saved = await store.updateAsync((current) => ({ ...current, ...checked }));
      return preferencesView(saved, { fresh: false });
    },
  };
}
