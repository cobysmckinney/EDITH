// Native browser menus and page navigation. The browser manager supplies
// the tab in view, and rechecks its scope before honoring a tab selection.
import { Menu, clipboard } from "electron";
import { canGoBack } from "./browser-driver.js";
import { isWebUrl } from "../browser/operations.js";
import { pageMenuTemplate } from "../browser/page-menu.js";
import { BLANK } from "./browser-tab-lifecycle.js";

// Pages a Back or Forward history menu lists, nearest first.
const MAX_HISTORY_ITEMS = 15;
// The longest label a native menu row has (a page's title or address).
const MAX_MENU_LABEL = 70;
export const hostOf = (url) => { try { return new URL(url).host; } catch { return ""; } };
// A page's title or address as one row of a native menu: short, and with
// "&" doubled (a single one would underline the next letter on Windows).
const menuLabel = (text) => {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return (line.length > MAX_MENU_LABEL ? `${line.slice(0, MAX_MENU_LABEL - 1)}…` : line).replace(/&/g, "&&");
};

// Reloads the page (fresh: without the browser's cache), or tries again
// the address that failed to load.
export function reloadTab(tab, { fresh = false } = {}) {
  const contents = tab.view.webContents;
  if (tab.loadError?.url) contents.loadURL(tab.loadError.url).catch(() => {});
  else if (fresh) contents.reloadIgnoringCache();
  else contents.reload();
}

// The native menu of a tab's pages before (back) or after (forward) the
// one shown, nearest first; choosing one goes there. A menu is drawn by
// the system, over the page, so nothing of the app's covers it.
export function showHistoryMenu(tab, direction, window) {
  const contents = tab.view.webContents;
  const history = contents.navigationHistory;
  const entries = history.getAllEntries();
  const active = history.getActiveIndex();
  const step = direction === "back" ? -1 : 1;
  const template = [];
  for (let index = active + step; index >= 0 && index < entries.length && template.length < MAX_HISTORY_ITEMS; index += step) {
    const { url, title } = entries[index];
    if (!isWebUrl(url) || url === BLANK) continue;
    template.push({ label: menuLabel(title || url), click: () => {
      // Only the page the row named: the history may have changed meanwhile.
      if (!contents.isDestroyed() && history.getAllEntries()[index]?.url === url) history.goToIndex(index);
    } });
  }
  if (template.length && window) Menu.buildFromTemplate(template).popup({ window });
  return template.length;
}

// The native list of every tab of the chat in view, for the tabs the strip
// has no room for ("+3"); choosing one shows it. The shown tab is checked.
export function showTabMenu(window, tabs, active, tabView, select) {
  const template = tabs.map((tab) => {
    const { title, url } = tabView(tab);
    const name = title || (url && url !== BLANK ? hostOf(url) : "") || "New tab";
    const host = hostOf(url);
    const label = `${name}${host && host !== name ? ` — ${host}` : ""}${tab.owner === "agent" ? " · Orion" : ""}${tab.unloaded ? " (reloads when opened)" : ""}`;
    return { label: menuLabel(label), type: "checkbox", checked: tab.id === active, click: () => select(tab) };
  });
  if (template.length && window) Menu.buildFromTemplate(template).popup({ window });
  return template.length;
}

// The menu for the user's right-click on a page on display. Not for a
// right-click Orion sent: that one is the page's.
export function showPageMenu(tab, params, window, open) {
  const contents = tab.view.webContents;
  const history = contents.navigationHistory;
  const live = (work) => () => { if (!contents.isDestroyed()) work(); };
  const template = pageMenuTemplate(params, { canGoBack: canGoBack(history), canGoForward: history.canGoForward() }, {
    openInNewTab: (url) => { try { open(url); } catch { /* the tab limit: nothing opens */ } },
    search: (text) => { try { open(text); } catch { /* the tab limit */ } },
    copyText: (text) => clipboard.writeText(text),
    copyImage: live(() => contents.copyImageAt(Math.round(params.x), Math.round(params.y))),
    replaceMisspelling: (word) => { if (!contents.isDestroyed()) contents.replaceMisspelling(word); },
    cut: live(() => contents.cut()), copy: live(() => contents.copy()), paste: live(() => contents.paste()), selectAll: live(() => contents.selectAll()),
    back: live(() => { if (canGoBack(history)) history.goBack(); }), forward: live(() => { if (history.canGoForward()) history.goForward(); }),
    reload: live(() => contents.reload()),
  });
  if (template.length) Menu.buildFromTemplate(template).popup({ window });
}
