// Where the API keys typed into Wingman are kept (#814): provider keys from
// providers.json and the secret settings of ~/.edith/config (API_KEY,
// SEARCH_API_KEY). They go to the operating system's store
// (src/key-backends.js: DPAPI on Windows, the Keychain on macOS, the Secret
// Service on Linux) and are read back only in Wingman's own Node processes.
// No key reaches the renderer, a tool result or diagnostics.
//
// The plain files stay the place keys are entered and edited: a key found in
// one is moved here the first time it is read (migration on first read), and
// a key saved through Wingman is put here as it is written. Where there is no
// store, or it fails, keys stay in the file as before.
//
// An earlier Wingman (6.4, which an update can fall back to: #733, #826)
// reads keys only from the plain files. While KEEP_PLAIN_COPIES is true the
// files keep a copy of each key, so such a fallback still finds a working
// key; set to false, the copy is removed once the key is here, and an
// earlier Wingman asks for the key again. Which one ships is the owner's
// decision recorded in #814.
//
// keys/index.json describes what is stored, without any key: for each name,
// a salted fingerprint of the key (to notice a key changed in a file), the
// address it belongs to (a saved key is only sent to its own address), and
// whether the file kept a copy (so a copy removed by an earlier Wingman or
// by hand means the key was deleted, not moved).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "./constants.js";
import { SECRET_NAME, systemSecretBackend } from "./key-backends.js";
import { defineStore } from "./core/store.js";

export const KEYS_DIR = join(CONFIG_DIR, "keys");
const INDEX_FILE = "index.json";

// See the comment above: true while an earlier release that reads only the
// plain files can still be started on this computer.
export const KEEP_PLAIN_COPIES = true;

// A store that failed is not tried again for this long in a process: every
// attempt on Windows starts PowerShell.
const RETRY_AFTER_MS = 10 * 60_000;

// Tests choose the backend (none by default under the test runner, like the
// event log, src/event-log.js), so the suite never touches the real store.
let testOverrides = null;
export function configureKeyStoreForTests({ backend = null, keepPlainCopies = KEEP_PLAIN_COPIES } = {}) {
  testOverrides = { backend, keepPlainCopies };
  clearKeyStoreCaches();
}
export function resetKeyStoreForTests() { testOverrides = null; clearKeyStoreCaches(); }

const indexCache = new Map();   // index path -> { stamp, index }
const valueCache = new Map();   // directory|name -> { stamp, value }
const failedAt = new Map();     // directory -> time of the last failure
export function clearKeyStoreCaches() { indexCache.clear(); valueCache.clear(); failedAt.clear(); }

function defaultBackend(directory) {
  if (testOverrides) return testOverrides.backend;
  if (process.env.NODE_TEST_CONTEXT) return null;
  return systemSecretBackend({ directory });
}

const emptyIndex = () => ({ version: 1, salt: randomBytes(16).toString("hex"), entries: {} });

function validEntry(entry) {
  return entry && typeof entry === "object" && typeof entry.fingerprint === "string" && typeof entry.stamp === "string" &&
    (entry.binding === null || typeof entry.binding === "string") && typeof entry.plainCopy === "boolean";
}

// The index file's text as an index; throws when it is not one. Entries
// this version cannot read are left out.
function parseIndex(text) {
  const saved = JSON.parse(text);
  if (saved?.version !== 1 || typeof saved.salt !== "string" || !saved.salt || !saved.entries || typeof saved.entries !== "object") throw new Error("Not a key index.");
  const entries = {};
  for (const [name, entry] of Object.entries(saved.entries)) if (SECRET_NAME.test(name) && validEntry(entry)) entries[name] = entry;
  return { version: 1, salt: saved.salt, entries };
}

// The index through the store layer (src/core/store.js), as a record: a
// damaged one is set aside and counts as empty (its keys are then asked for
// again, never guessed). It holds no key, so setting it aside is safe.
const indexStore = (path) => defineStore({ name: "key-index", path, kind: "record", parse: parseIndex, empty: emptyIndex });

// The index as saved, cached while the file is unchanged.
function readIndexFile(path) {
  let stamp = "";
  // Every write replaces the file (a new inode), so the stamp changes even
  // where the clock is coarse.
  try { const stats = statSync(path, { bigint: true }); stamp = `${stats.ino}.${stats.mtimeNs}.${stats.size}`; } catch { return emptyIndex(); }
  const cached = indexCache.get(path);
  if (cached?.stamp === stamp) return structuredClone(cached.index);
  let index;
  try { index = indexStore(path).read(); } catch { index = emptyIndex(); }
  indexCache.set(path, { stamp, index: structuredClone(index) });
  return index;
}

const fingerprintOf = (index, name, value) => createHash("sha256").update(`${index.salt}\n${name}\n${value}`).digest("hex").slice(0, 32);

// What one item needs. item: { name, fileValue, binding, deleted }.
//   action: none | store (put the file's key) | mark (update the index only)
//           | forget (the key was deleted) | read (the key is only here)
function plan(index, item, { keepPlainCopies, sameBinding }) {
  const entry = index.entries[item.name];
  const binding = item.binding ?? null;
  if (item.deleted) return entry ? "forget" : "none";
  if (item.fileValue) {
    if (!entry || entry.fingerprint !== fingerprintOf(index, item.name, item.fileValue)) return "store";
    const sameAddress = (entry.binding ?? null) === binding;
    return sameAddress && entry.plainCopy === keepPlainCopies ? "none" : "mark";
  }
  if (!entry) return "none";
  if (entry.plainCopy) return "forget";
  if (entry.binding !== null && !(binding !== null && sameBinding(entry.binding, binding))) return "none";
  return "read";
}

// The store for one folder. backend: src/key-backends.js (null: no store,
// keys stay in the files). sameBinding(saved, current): whether a key saved
// for one address may go to another (src/provider-presets.js sameAddress).
export function keyStore({ directory = KEYS_DIR, backend = defaultBackend(directory),
  keepPlainCopies = testOverrides ? testOverrides.keepPlainCopies : KEEP_PLAIN_COPIES } = {}) {
  const indexPath = join(directory, INDEX_FILE);
  const usable = () => Boolean(backend) && !(Date.now() - (failedAt.get(directory) ?? -Infinity) < RETRY_AFTER_MS);
  const failed = () => { failedAt.set(directory, Date.now()); };

  function readStored(index, names) {
    const values = new Map();
    const missing = [];
    for (const name of names) {
      const cached = valueCache.get(`${directory}|${name}`);
      if (cached?.stamp === index.entries[name].stamp) values.set(name, cached.value); else missing.push(name);
    }
    if (missing.length && usable()) {
      let found = new Map();
      try { found = backend.get(missing); } catch { failed(); }
      for (const name of missing) {
        if (!found.has(name)) continue;
        values.set(name, found.get(name));
        valueCache.set(`${directory}|${name}`, { stamp: index.entries[name].stamp, value: found.get(name) });
      }
    }
    return values;
  }

  // Applies the store and index changes the items need, under the index's
  // lock (another process may be doing the same). Returns the index after.
  function apply(items, options) {
    const saved = indexStore(indexPath).update((index) => {
      const puts = [], forgets = [];
      for (const item of items) {
        const action = plan(index, item, options);
        if (action === "store") puts.push(item);
        else if (action === "forget") forgets.push(item.name);
        else if (action === "mark") Object.assign(index.entries[item.name], { binding: item.binding ?? null, plainCopy: keepPlainCopies });
      }
      if (puts.length) {
        try { backend.put(puts.map((item) => ({ name: item.name, value: item.fileValue }))); }
        catch (error) { failed(); throw error; }
        for (const item of puts) {
          const stamp = randomUUID();
          index.entries[item.name] = { fingerprint: fingerprintOf(index, item.name, item.fileValue), binding: item.binding ?? null, plainCopy: keepPlainCopies, stamp };
          valueCache.set(`${directory}|${item.name}`, { stamp, value: item.fileValue });
        }
      }
      for (const name of forgets) delete index.entries[name];
      // Still under the lock, so no other process stores one of these names
      // meanwhile; a key removed before the index is written was deleted anyway.
      if (forgets.length) try { backend.remove(forgets); } catch { /* the index no longer names them */ }
      return index;
    });
    indexCache.delete(indexPath);
    return saved;
  }

  return {
    active: Boolean(backend),
    description: backend?.description ?? "",
    keepPlainCopies,

    // An export only fills gaps in the files. It must not migrate, update
    // or forget a key in the source store. Keep the result in item order so
    // even repeated names get a value only for their own address.
    readForExport(items, { sameBinding = (a, b) => a === b } = {}) {
      const index = readIndexFile(indexPath);
      const names = items.map((item) => plan(index, item, { keepPlainCopies, sameBinding }) === "read" ? item.name : null);
      const stored = readStored(index, [...new Set(names.filter(Boolean))]);
      const values = names.map((name) => name ? stored.get(name) ?? "" : "");
      return { values, unavailable: names.some((name, i) => name && !values[i]) };
    },

    // The keys to use for items read from a plain file: [{ name, fileValue,
    // binding }]. Moves keys found in the file into the store. Returns
    // { values: Map name -> key ("" when there is none), strip: names whose
    // file copy may now be removed (only when copies are not kept) }.
    resolve(items, { sameBinding = (a, b) => a === b } = {}) {
      const values = new Map(items.map((item) => [item.name, item.fileValue || ""]));
      const strip = new Set();
      if (!backend) return { values, strip };
      const options = { keepPlainCopies, sameBinding };
      let index = readIndexFile(indexPath);
      const needsChange = items.some((item) => ["store", "mark", "forget"].includes(plan(index, item, options)));
      if (needsChange && usable()) {
        try { index = apply(items, options); } catch { index = readIndexFile(indexPath); }
      }
      const reads = items.filter((item) => plan(index, item, options) === "read").map((item) => item.name);
      for (const [name, value] of readStored(index, reads)) values.set(name, value);
      if (!keepPlainCopies) {
        for (const item of items) {
          const entry = index.entries[item.name];
          if (item.fileValue && entry && !entry.plainCopy && entry.fingerprint === fingerprintOf(index, item.name, item.fileValue)) strip.add(item.name);
        }
      }
      return { values, strip };
    },

    // Saves keys being written: [{ name, value, binding }] ("" deletes).
    // Returns the names whose key must also be written to the plain file:
    // all of them while copies are kept, else those the store could not take.
    keep(items, { sameBinding = (a, b) => a === b } = {}) {
      const named = items.map((item) => ({ name: item.name, fileValue: item.value || "", binding: item.binding ?? null, deleted: !item.value }));
      const withKey = new Set(named.filter((item) => item.fileValue).map((item) => item.name));
      if (!backend) return withKey;
      const options = { keepPlainCopies, sameBinding };
      const index = readIndexFile(indexPath);
      const changed = named.some((item) => ["store", "mark", "forget"].includes(plan(index, item, options)));
      // A deletion needs only the index, so it holds even while the store
      // fails: a key removed from the file never comes back from the store.
      const deleteOnly = () => {
        const deletions = named.filter((item) => item.deleted);
        if (deletions.length) try { apply(deletions, options); } catch { /* the index is unchanged */ }
        return withKey;
      };
      if (changed) {
        if (!usable()) return deleteOnly();
        try { apply(named, options); } catch { return deleteOnly(); }
      }
      return keepPlainCopies ? withKey : new Set();
    },

    // Deletes every stored key under `prefix` ("provider:") whose name keep() rejects.
    prune(prefix, keep) {
      if (!backend) return;
      const index = readIndexFile(indexPath);
      const gone = Object.keys(index.entries).filter((name) => name.startsWith(prefix) && !keep(name));
      if (!gone.length || !usable()) return;
      try { apply(gone.map((name) => ({ name, fileValue: "", binding: null, deleted: true })), { keepPlainCopies, sameBinding: () => false }); } catch { /* tried again next time */ }
    },
  };
}

// Where a key typed now is saved, in words for a prompt.
export function keySavedNote(store = keyStore()) {
  if (!store.active) return "saved in plain text on disk";
  return store.keepPlainCopies ? `saved ${store.description}, with a plain-text copy for older versions` : `saved ${store.description}`;
}

// The names of the keys held in the store (no key, no address): diagnostics
// say whether a key is saved without reading any.
export function storedKeyNames(directory = KEYS_DIR) {
  return Object.keys(readIndexFile(join(directory, INDEX_FILE)).entries);
}
