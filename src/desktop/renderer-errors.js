// The window's errors, as main sees them (#771).
//
// - reportRendererError: the renderer reports an error it caught (an error
//   boundary, a window error, an unhandled rejection) with names and bundle
//   positions only (src/desktop/renderer/error-report.js). Main checks the
//   report again and saves it as a renderer_error incident: nothing but those
//   names reaches the pack.
// - The crash page: after three renderer crashes in a minute the window shows
//   src/desktop/crashed.html, which runs no renderer bundle and has no bridge.
//   Its Reload and Quit are links main answers (crashPageAction).

const KINDS = { component: "component_error", script: "script_error", rejection: "unhandled_rejection" };
const AREA = /^[a-z][a-z-]{0,29}$/;
const ERROR_NAME = /^[A-Za-z]{1,40}$/;
const FRAME = /^(?:[A-Za-z_$][\w$.<>]{0,79}|<anonymous>)(?: \([\w.-]{1,80}:\d{1,7}:\d{1,7}\))?$/;
const MAX_FRAMES = 25;

const frameList = (value) => (Array.isArray(value) ? value.slice(0, MAX_FRAMES).filter((frame) => typeof frame === "string" && FRAME.test(frame)) : []);

// The report as main keeps it, or null when it is not one.
export function checkRendererError(report) {
  if (!report || typeof report !== "object" || Array.isArray(report)) return null;
  if (!Object.hasOwn(KINDS, report.kind) || typeof report.area !== "string" || !AREA.test(report.area)) return null;
  return {
    kind: report.kind,
    area: report.area,
    name: typeof report.name === "string" && ERROR_NAME.test(report.name) ? report.name : "Error",
    frames: frameList(report.frames),
    components: frameList(report.components),
  };
}

// An error-shaped value for reportIncident: its category says what kind of
// error it was, its fingerprint comes from the names only, and its stack
// holds the frames, then the components.
export function rendererIncidentError({ kind, area, name, frames, components }) {
  const lines = [...frames.map((frame) => `    at ${frame}`), ...components.map((component) => `    at <${area}> ${component}`)];
  return {
    name,
    failureKind: KINDS[kind],
    message: `${kind} in ${area}: ${[...frames, ...components].join(" ")}`,
    stack: [`${name}: in ${area}`, ...lines].join("\n"),
  };
}

// At most `limit` reports a minute from the window: a view that fails on
// every frame must not fill the event log.
export function createReportGate({ limit = 10, windowMs = 60_000, now = Date.now } = {}) {
  const times = [];
  return () => {
    const at = now();
    while (times.length && at - times[0] > windowMs) times.shift();
    if (times.length >= limit) return false;
    times.push(at);
    return true;
  };
}

// "reload" or "quit" for a link on the crash page, else null. Only while the
// crash page is what the window shows: the app's own page cannot quit
// Wingman by linking to it.
export function crashPageAction(target, shown, crashPage) {
  let to, from, page;
  try { to = new URL(target); from = new URL(shown); page = new URL(crashPage); } catch { return null; }
  const isCrashPage = (url) => url.protocol === page.protocol && url.host === page.host && url.pathname === page.pathname;
  if (!isCrashPage(to) || !isCrashPage(from)) return null;
  const action = to.searchParams.get("action");
  return action === "reload" || action === "quit" ? action : null;
}

// Whether a third crash within windowMs has come: the window then stops
// reloading. crashes: the times of recent crashes, kept by the caller.
export function crashLoop(crashes, now = Date.now(), { limit = 3, windowMs = 60_000 } = {}) {
  while (crashes.length && now - crashes[0] > windowMs) crashes.shift();
  crashes.push(now);
  return crashes.length >= limit;
}
