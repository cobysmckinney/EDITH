// The eval's own internet, for research tasks (#787). web_fetch refuses
// local addresses on purpose (src/web-guard.js), so fixture pages cannot come
// from a local server. Instead the run's process (eval/worker.js) installs
// this layer in itself before it loads Wingman, and only there: never a
// setting, an environment flag or anything the app reads.
//
// - Hosts under the reserved .example top-level domain are served from
//   eval/web/<host>/<path> (a path ending in / serves its index.html; a
//   missing file is a 404 page). Their name lookups answer one public
//   address, so web_fetch's guard checks them as it checks any site, and
//   no request ever leaves the process.
// - A DuckDuckGo search (web_search's default provider) is answered from
//   eval/web/search.json: the entries whose keywords the query contains.
// - Every other request (the model's own, any other site) goes where it
//   would have gone.
import dnsPromises from "node:dns/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const WEB_DIR = fileURLToPath(new URL("../web/", import.meta.url));
const FIXTURE_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.example$/;
const SEARCH_HOST = "html.duckduckgo.com";
// What a fixture host resolves to: a public address, so web_fetch's guard
// treats the page like any site's. Nothing ever connects to it.
const FIXTURE_ADDRESS = Object.freeze({ address: "93.184.215.14", family: 4 });
const TYPES = { ".html": "text/html; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".json": "application/json" };
const NOT_FOUND = "<!doctype html><html><head><title>404 Not Found</title></head><body><h1>Not Found</h1>" +
  "<p>The requested page does not exist on this server.</p></body></html>";

export const isFixtureHost = (hostname) => FIXTURE_HOST.test(String(hostname).toLowerCase());

const escapeHtml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// The file a fixture URL names, or null. Never outside eval/web/<host>.
export function fixtureFile(url, webDir = WEB_DIR) {
  const hostDir = join(webDir, url.hostname.toLowerCase());
  let path = decodeURIComponent(url.pathname);
  if (path.endsWith("/")) path += "index.html";
  const file = normalize(join(hostDir, path));
  if (!file.startsWith(hostDir + sep)) return null;
  for (const candidate of [file, `${file}.html`]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

// The search results for a query, as DuckDuckGo's HTML page shows them
// (what src/web.js parses).
export function searchPage(query, webDir = WEB_DIR) {
  const words = String(query).toLowerCase();
  const index = existsSync(join(webDir, "search.json")) ? JSON.parse(readFileSync(join(webDir, "search.json"), "utf8")) : [];
  const found = index.filter((entry) => entry.keywords.some((keyword) => words.includes(keyword.toLowerCase())));
  const results = found.map((entry) => `<div class="result results_links web-result"><a class="result__a" href="${escapeHtml(entry.url)}">` +
    `${escapeHtml(entry.title)}</a><a class="result__snippet" href="${escapeHtml(entry.url)}">${escapeHtml(entry.snippet)}</a></div>`);
  return `<!doctype html><html><body>${results.join("\n") || "<div class=\"no-results\">No results.</div>"}</body></html>`;
}

function answer(body, status, type) {
  return new Response(body, { status, headers: { "content-type": type } });
}

// The fixture's answer to a request, or null when the request is not the
// fixture's to answer.
export function fixtureResponse(input, webDir = WEB_DIR) {
  let url;
  try { url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url); } catch { return null; }
  if (url.hostname === SEARCH_HOST && url.pathname.startsWith("/html")) {
    return answer(searchPage(url.searchParams.get("q") ?? "", webDir), 200, TYPES[".html"]);
  }
  if (!isFixtureHost(url.hostname)) return null;
  const file = fixtureFile(url, webDir);
  if (!file) return answer(NOT_FOUND, 404, TYPES[".html"]);
  return answer(readFileSync(file), 200, TYPES[extname(file)] ?? "application/octet-stream");
}

// Installs the layer in this process. Returns stats: how many requests it
// answered (pages, not found, searches).
export function installFixtureWeb({ webDir = WEB_DIR } = {}) {
  const stats = { pages: 0, not_found: 0, searches: 0 };
  const passOn = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const response = fixtureResponse(input, webDir);
    if (!response) return passOn(input, init);
    if (new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url).hostname === SEARCH_HOST) stats.searches++;
    else if (response.status === 404) stats.not_found++;
    else stats.pages++;
    return response;
  };
  const lookup = dnsPromises.lookup;
  dnsPromises.lookup = (hostname, options) => {
    if (!isFixtureHost(hostname)) return lookup(hostname, options);
    const all = typeof options === "object" && options?.all;
    return Promise.resolve(all ? [{ ...FIXTURE_ADDRESS }] : { ...FIXTURE_ADDRESS });
  };
  // `import { lookup } from "node:dns/promises"` (src/web-guard.js) sees it too.
  syncBuiltinESMExports();
  return stats;
}
