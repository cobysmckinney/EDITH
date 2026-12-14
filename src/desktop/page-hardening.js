// Less for a web page to attack while Wingman runs an older Chromium (#827).
//
// The desktop runtime is pinned (src/desktop/electron-runtime.json): on
// machines with application whitelisting only that signed electron.exe, at
// its path, may run, so it cannot follow Chromium's security fixes. Wingman's
// browser shows arbitrary web pages and the Artifacts panel shows pages a
// model wrote, so both turn off web features Wingman never uses. Measured on
// Electron 44.4.5 (Chromium 152); see docs/desktop.md, "Browser hardening".
//
//   per page     disableBlinkFeatures removes navigator.usb, .hid, .serial,
//                .bluetooth and .xr from the page (device permissions are
//                refused as well: src/browser/devices.js).
//   per process  WebGPU cannot be turned off per page (navigator.gpu stays),
//                but without Chromium's WebGPU service requestAdapter()
//                finds no adapter. Wingman's own window does not use WebGPU;
//                WebGL is untouched. Every renderer is sandboxed
//                (app.enableSandbox), whatever its webPreferences say.
//
// Not taken: JavaScript without the JIT (--js-flags=--jitless) applies to
// every renderer, Wingman's own window included, made script-heavy work five
// to seven times slower and removes WebAssembly, which many sites need.
// Site isolation is Chromium's default on desktop (a cross-site frame runs
// in its own process); nothing in Wingman turns it off, and a test checks
// that no code does (test/electron-pin.test.js).
//
// Independent of Electron: callers pass Electron's app.

export const DISABLED_PAGE_FEATURES = Object.freeze(["WebUSB", "WebHID", "Serial", "WebBluetooth", "WebXR"]);
export const DISABLED_PROCESS_FEATURES = Object.freeze(["WebGPUService"]);

// Web preferences every browser tab and artifact page gets.
export function hardenedPagePreferences() {
  return { disableBlinkFeatures: DISABLED_PAGE_FEATURES.join(",") };
}

// A comma-separated feature list with names added once each.
export function withFeatures(list, names) {
  const features = String(list ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  for (const name of names) if (!features.includes(name)) features.push(name);
  return features.join(",");
}

// Process-wide settings; they take effect only before Electron is ready
// (the desktop's modules load before that: src/main.js). Returns
// { applied, reason }; record(reason) hears why it could not be applied.
export function hardenRendererProcesses(app, { record = () => {} } = {}) {
  if (app.isReady()) {
    record("too_late");
    return { applied: false, reason: "too_late" };
  }
  app.commandLine.appendSwitch("disable-features", withFeatures(app.commandLine.getSwitchValue("disable-features"), DISABLED_PROCESS_FEATURES));
  app.enableSandbox();
  return { applied: true, reason: null };
}
