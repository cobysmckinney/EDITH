// The loaded-page budget of Orion's browser. The manager owns the tab list,
// its chat scopes, and the connections. Here an idle tab can release a page
// without closing the tab, and later open it again behind its normal queue.
import { isWebUrl } from "../browser/operations.js";
import { recordDiagnostic } from "../diagnostics.js";

export const BLANK = "about:blank";

// Takes a tab's view out of the window that holds it.
export function detachView(tab) {
  const host = tab.host;
  tab.host = null;
  if (!host || host.isDestroyed()) return;
  try { host.contentView.removeChildView(tab.view); } catch { /* the window is going */ }
}

export function createTabLifecycle({ tabs, downloads, maxLoadedTabs, viewScope, chatWorking, livePage, reconnect, placeAll, publishSoon }) {
  // A pending address belongs only to the page that was opening when it
  // was requested. A tab woken after unloading has a different page.
  async function loadWhenReady(tab, url, { restore = false } = {}) {
    const view = tab.view;
    const pending = { url };
    tab.pendingAddress = pending;
    try {
      await tab.ready;
      if (tab.pendingAddress !== pending || !livePage(tab, view)) return;
      if (restore) await tab.restorePage(url);
      else await view.webContents.loadURL(url);
    } catch { /* a navigation can be cancelled; did-fail-load reports errors */ }
    finally { if (tab.pendingAddress === pending) tab.pendingAddress = null; }
  }

  const loadedCount = () => [...tabs.values()].filter((tab) => !tab.unloaded && !tab.view.webContents.isDestroyed()).length;
  const downloading = (tab) => downloads.some((entry) => entry.state === "progressing" && (entry.tab === tab.id || entry.via === tab.id));

  // A tab that may be unloaded: of a chat out of view that is not working,
  // and with nothing waiting in it. A run's tabs and the chat in view's never are.
  function unloadable(tab) {
    if (tab.unloaded || tab.run || tab.view.webContents.isDestroyed() || tab.scope === viewScope()) return false;
    if (tab.scope.startsWith("chat:") && chatWorking(tab.scope.slice(5))) return false;
    return !tab.agentRunning && !tab.connecting && !tab.reloading && !tab.handoff && !tab.takenOver && !tab.certificateRequests.length && !tab.driver.pendingDialog() && !downloading(tab);
  }

  // Makes room for one more loaded page: unloads the least recently used
  // tabs that may be unloaded. False when none may be and there is no room.
  function makeRoom() {
    let loaded = loadedCount();
    while (loaded >= maxLoadedTabs) {
      const oldest = [...tabs.values()].filter(unloadable).sort((a, b) => a.usedAt - b.usedAt)[0];
      if (!oldest) return false;
      unload(oldest);
      loaded--;
    }
    return true;
  }

  // Closes a tab's page but keeps the tab: its address and title stay, and
  // it loads again when used or its chat comes into view. What the page held
  // (typed text, its place in the page) is gone, which is why only idle
  // chats' tabs with nothing waiting in them are unloaded.
  function unload(tab) {
    const contents = tab.view.webContents;
    const url = tab.pendingAddress?.url || tab.loadError?.url || contents.getURL();
    tab.pendingAddress = null;
    tab.unloaded = { url: isWebUrl(url) ? url : BLANK, title: String(contents.getTitle() || "").slice(0, 200) };
    tab.loadError = null; tab.crashed = false; tab.opening = false;
    tab.driver.dispose();
    detachView(tab);
    try { contents.close({ waitForBeforeUnload: false }); } catch { /* already gone */ }
    recordDiagnostic("browser_tab_unloaded", { count: loadedCount() });
  }

  // Loads an unloaded tab again, at its address. What is asked of the tab
  // waits for the load (its queue). Past the loaded limit it still loads: a
  // tab in use or in view must work, and the next tab opened makes room.
  function wake(tab) {
    tab.usedAt = Date.now();
    if (!tab.unloaded) return tab;
    const { url, title } = tab.unloaded;
    makeRoom();
    tab.unloaded = null;
    reconnect(tab);
    const contents = tab.view.webContents;
    contents.loadURL(BLANK).catch(() => {});
    if (url !== BLANK) {
      tab.opening = true;
      // The page can disappear without its load settling. Closing the tab
      // releases the queue too. Losing just the window ends only a show:
      // background work still needs the page to finish loading (#995).
      const reloading = { url, title, loaded: Promise.withResolvers(), show: Promise.withResolvers() };
      tab.reloading = reloading;
      tab.queue = reloading.loaded.promise.then(() => {
        reloading.show.resolve();
        if (tab.reloading === reloading) tab.reloading = null;
      });
      loadWhenReady(tab, url, { restore: true }).then(reloading.loaded.resolve);
    }
    placeAll();
    publishSoon();
    return tab;
  }

  return { makeRoom, wake, loadWhenReady };
}
