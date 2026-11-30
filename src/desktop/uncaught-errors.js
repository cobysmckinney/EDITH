// Errors nothing caught in the desktop's main process: a throw in a timer,
// an event or an HTTP handler, or a promise rejection nobody handled.
//
// With no handler of its own, Electron answers each one with a modal "A
// JavaScript error occurred in the main process" box. The box is shown
// synchronously: until someone dismisses it, the main process runs nothing
// else (no chat, timer, IPC reply or window repaint). Behind the window, or
// with nobody at the computer, that is a freeze that never ends (#342).
//
// Here the error is written to the terminal instead and the process goes on,
// as it does once that box is dismissed. The incident (and its debug pack)
// is recorded by installCrashReporting's monitor (src/incidents.js), which
// Node runs before this handler.

// The terminal line stays readable when an error carries a huge message.
const MAX_REPORT_CHARS = 4000;

export function describeUncaughtError(error, origin) {
  const what = origin === "unhandledRejection" ? "promise rejection nothing handled" : "exception nothing caught";
  let detail;
  try { detail = error instanceof Error ? (error.stack || `${error.name}: ${error.message}`) : String(error); }
  catch { detail = "(the error could not be described)"; }
  return `Wingman desktop: ${what} in the main process; it keeps running.\n${detail.slice(0, MAX_REPORT_CHARS)}\n`;
}

// Installs the handler once per target. write receives the terminal text.
const installedOn = new WeakSet();
export function keepRunningOnUncaughtErrors({ target = process, write = (text) => process.stderr.write(text) } = {}) {
  if (installedOn.has(target)) return;
  installedOn.add(target);
  target.on("uncaughtException", (error, origin) => {
    // Reporting must never throw: a throw here ends the process.
    try { write(describeUncaughtError(error, origin)); } catch { /* nowhere left to report it */ }
  });
}
