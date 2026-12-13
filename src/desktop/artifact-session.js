// The session artifacts are shown and printed in: in memory, and offline.
// Its pages come only from documents this process publishes under the
// wingman-artifact: scheme. Every other request is cancelled, and for anything
// that does not pass through request filtering (preconnects, WebRTC) the
// session's proxy is a closed local port, so nothing a page does can reach
// the network or this computer's own services. A page here has no preload
// and no bridge to Wingman.
import { session } from "electron";
import { randomBytes } from "node:crypto";
import { hardenedPagePreferences } from "./page-hardening.js";

const ARTIFACT_SCHEME = "wingman-artifact";
// Chromium's own PDF viewer, which shows a PDF artifact.
const PDF_VIEWER = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/";
const ALLOWED_PREFIXES = [`${ARTIFACT_SCHEME}:`, PDF_VIEWER, "chrome://resources/", "blob:", "data:", "about:"];
// A closed port: connections are refused at once.
const NO_PROXY = Object.freeze({ mode: "fixed_servers", proxyRules: "127.0.0.1:9", proxyBypassRules: "<-loopback>" });

// A page Wingman's model wrote: its own scripts and styles run; nothing loads
// from anywhere else. The sandbox, without allow-modals, makes print() do
// nothing (Electron would open the system's print window, also over a PDF
// being printed), in the page and every frame it makes, before any of its
// scripts run; its origin is opaque, so no file picker opens either.
// allow-popups only lets window.open reach lockPage, which refuses it.
export const HTML_ARTIFACT_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; style-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data:; media-src data: blob:; worker-src blob:; child-src blob:; connect-src 'none'; " +
  "form-action 'none'; base-uri 'none'; webrtc 'block'; sandbox allow-scripts allow-popups";

const isArtifactUrl = (url) => typeof url === "string" && url.startsWith(`${ARTIFACT_SCHEME}://`);
const isWebLink = (url) => typeof url === "string" && /^https?:\/\//i.test(url) && url.length <= 2048;

// Web preferences of every page in the session. Web features Wingman does
// not use are off whatever extra says (src/desktop/page-hardening.js).
export function artifactWebPreferences(artifactSession, extra = {}) {
  return { session: artifactSession, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, disableDialogs: true,
    navigateOnDragDrop: false, ...extra, ...hardenedPagePreferences() };
}

// Keeps a page where it is: no popups, no leaving for another address.
// onLink(url) hears about a web link the page tried to open.
export function lockPage(contents, onLink = () => {}) {
  contents.setWindowOpenHandler(({ url }) => { if (isWebLink(url)) onLink(url); return { action: "deny" }; });
  contents.on("will-navigate", (event, url) => {
    if (isArtifactUrl(url)) return;
    event.preventDefault();
    if (isWebLink(url)) onLink(url);
  });
  contents.on("will-redirect", (event, url) => { if (!isArtifactUrl(url)) event.preventDefault(); });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  try { contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp"); } catch { /* not available in this runtime */ }
}

// partition: a name without "persist:", so nothing is kept on disk.
export function createArtifactSession(partition = "wingman-artifacts") {
  const artifactSession = session.fromPartition(partition);
  const documents = new Map();
  const ready = artifactSession.setProxy(NO_PROXY).catch(() => {});
  artifactSession.protocol.handle(ARTIFACT_SCHEME, (request) => {
    let token = "";
    try { token = new URL(request.url).host; } catch { /* not found */ }
    const found = documents.get(token);
    if (!found) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
    return new Response(found.body, { headers: { "content-type": found.type, "cache-control": "no-store", "x-content-type-options": "nosniff",
      ...(found.csp ? { "content-security-policy": found.csp } : {}) } });
  });
  artifactSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !ALLOWED_PREFIXES.some((prefix) => details.url.startsWith(prefix)) }));
  artifactSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  artifactSession.setPermissionCheckHandler(() => false);
  // A page cannot save files; the user saves a copy from the panel.
  artifactSession.on("will-download", (event) => event.preventDefault());
  return {
    session: artifactSession,
    // Resolves once the session's network settings are in place.
    ready,
    // Makes a document loadable: { body, type, csp }. Returns its address
    // and a function that withdraws it.
    publish(document, name = "document") {
      const token = randomBytes(16).toString("hex");
      documents.set(token, document);
      return { url: `${ARTIFACT_SCHEME}://${token}/${encodeURIComponent(name)}`, withdraw: () => documents.delete(token) };
    },
    dispose() { documents.clear(); },
  };
}
