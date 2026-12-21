// Windows notifications (src/notify.js): Electron's in the desktop app under
// PowerShell 7, Windows PowerShell 5.1's WinRT toast only when 5.1 is the
// PowerShell Orion uses, and otherwise a clear "unavailable" with nothing
// started. Stand-ins replace Electron and PowerShell.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { notifyExecute, windowsNotifier, toastScript, NOTIFICATIONS_UNAVAILABLE } from "../src/notify.js";
import { POWERSHELL_HOST } from "../src/constants.js";

const core = { edition: "core" };
const desktop = { edition: "desktop" };

test("each Windows process picks the one way it can show a notification", () => {
  assert.equal(windowsNotifier({ processType: "browser" }), POWERSHELL_HOST.edition === "core" ? "electron" : "powershell");
  assert.equal(windowsNotifier({ host: desktop, processType: undefined }), "powershell");
  assert.equal(windowsNotifier({ host: desktop, processType: "browser" }), "powershell");
  assert.equal(windowsNotifier({ host: core, processType: "browser" }), "electron");
  // The terminal, a scheduled run's process, ELECTRON_RUN_AS_NODE: no way.
  assert.equal(windowsNotifier({ host: core, processType: undefined }), null);
});

test("under PowerShell 7 outside Electron nothing is started and the result says so", async () => {
  let started = 0;
  const runScript = async () => { started++; return { stdout: "ok" }; };
  const loadElectron = async () => { started++; return {}; };
  const result = await notifyExecute({ title: "T", message: "M" }, {}, { platform: "win32", notifier: null, runScript, loadElectron });
  assert.deepEqual(result, { error: NOTIFICATIONS_UNAVAILABLE, unavailable: true, not_executed: true });
  assert.equal(started, 0);
  assert.match(NOTIFICATIONS_UNAVAILABLE, /PowerShell 7/);
});

function fakeElectron(outcome, { supported = true } = {}) {
  const shown = [];
  class Notification extends EventEmitter {
    static isSupported() { return supported; }
    constructor(options) { super(); this.options = options; }
    show() { shown.push(this.options); if (outcome === "show") setImmediate(() => this.emit("show")); if (outcome === "failed") setImmediate(() => this.emit("failed", {}, "toast error")); }
  }
  return { shown, loadElectron: async () => ({ Notification }) };
}

test("in Electron under PowerShell 7 the notification is Electron's, and a failure is reported", async () => {
  const ok = fakeElectron("show");
  assert.deepEqual(await notifyExecute({ title: "Done", message: "Report ready" }, {}, { platform: "win32", notifier: "electron", loadElectron: ok.loadElectron }),
    { ok: true, title: "Done", message: "Report ready" });
  assert.deepEqual(ok.shown, [{ title: "Done", body: "Report ready" }]);

  const failed = fakeElectron("failed");
  assert.match((await notifyExecute({ message: "x" }, {}, { platform: "win32", notifier: "electron", loadElectron: failed.loadElectron })).error,
    /Windows did not show the notification: toast error/);

  const unsupported = fakeElectron("show", { supported: false });
  assert.equal((await notifyExecute({ message: "x" }, {}, { platform: "win32", notifier: "electron", loadElectron: unsupported.loadElectron })).error,
    "This system cannot show notifications.");
  assert.deepEqual(unsupported.shown, []);
});

test("with Windows PowerShell 5.1 the WinRT toast script runs, its text carried as base64", async () => {
  const calls = [];
  const runScript = async (script, timeoutMs) => { calls.push({ script, timeoutMs }); return { stdout: "ok\r\n" }; };
  const result = await notifyExecute({ title: "Orion", message: "Hello $(calc)" }, {}, { platform: "win32", notifier: "powershell", runScript });
  assert.deepEqual(result, { ok: true, title: "Orion", message: "Hello $(calc)" });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].timeoutMs >= 20_000, "room for a slow PowerShell start");
  assert.doesNotMatch(calls[0].script, /calc/);
  assert.equal(calls[0].script, toastScript("Orion", "Hello $(calc)"));
  assert.match(calls[0].script, /ContentType=WindowsRuntime/);

  const silent = await notifyExecute({ message: "x" }, {}, { platform: "win32", notifier: "powershell", runScript: async () => ({ stdout: "" }) });
  assert.equal(silent.error, "Toast notification did not confirm delivery.");
});
