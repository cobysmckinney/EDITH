// A scope owns tabs. A profile owns sign-ins and visited pages. Multiple
// scopes (a bot and its scheduled runs) can use the same profile, while
// never gaining access to one another's live tabs. The desktop host picks
// the mapping before a page opens, never the renderer or the model.
import { join } from "node:path";
import { childDirectory, checkProfileKey } from "../bot-computer.js";
import { createVisitStore } from "../browser/visits.js";

export function createBrowserProfiles({ root, visits, computerForChat, open, claim }) {
  const scopes = new Map();
  const profiles = new Map([[null, { path: root, visits }]]);

  function bind(scope, computer) {
    if (scopes.has(scope)) return scopes.get(scope);
    const key = computer?.profile == null ? null : checkProfileKey(computer.profile);
    let profile = profiles.get(key);
    if (!profile) {
      claim();
      const parent = childDirectory(root, "bots", key);
      profile = { path: childDirectory(parent, "sites"), visits: createVisitStore({ path: join(parent, "visits.json") }) };
      profiles.set(key, profile);
    }
    const binding = { profile, folder: computer?.folder ?? null };
    scopes.set(scope, binding);
    return binding;
  }

  function resolve(scope) {
    if (scopes.has(scope)) return scopes.get(scope);
    if (scope.startsWith("run:")) throw new Error("This run's browser is closed.");
    return bind(scope, scope.startsWith("chat:") ? computerForChat(scope.slice(5)) : null);
  }

  function session(scope) {
    const { profile } = resolve(scope);
    if (!profile.session) {
      claim();
      profile.session = open(profile.path);
    }
    return profile.session;
  }

  return {
    bindRun: bind,
    end: scope => scopes.delete(scope),
    session,
    history: scope => resolve(scope).profile.visits,
    downloads(scope, fallback) {
      const { folder } = resolve(scope);
      return folder ? childDirectory(folder, "Downloads") : fallback;
    },
    // Capture the profile now. The user may switch bots while clearing it.
    async clear(scope, timelines, tabs, all) {
      const { profile } = resolve(scope);
      if (all) {
        const active = session(scope);
        await active.clearStorageData();
        await active.clearCache();
      }
      for (const key of timelines.keys()) if (scopes.get(key)?.profile === profile) timelines.delete(key);
      await profile.visits.clear();
      if (all) for (const tab of tabs.values()) {
        if (scopes.get(tab.scope)?.profile === profile && !tab.unloaded && !tab.view.webContents.isDestroyed()) tab.restorePage();
      }
    },
    dispose(onDownload) {
      for (const profile of profiles.values()) {
        profile.session?.off?.("will-download", onDownload);
        profile.visits.flush();
      }
      scopes.clear();
      profiles.clear();
    },
  };
}
