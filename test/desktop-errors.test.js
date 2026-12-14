// The window's errors (#771): the preload's error text, the renderer's error
// reports and what main keeps of them, and the crash page's links.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";

const fixture = fs.mkdtempSync(join(tmpdir(), "edith-desktop-errors-"));
const home = join(fixture, "home");
fs.mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home; process.env.EDITH_LOG = "1";
const { CONFIG_DIR, DEBUG_DIR } = await import("../src/constants.js");
fs.mkdirSync(CONFIG_DIR, { recursive: true });
const { checkRendererError, rendererIncidentError, createReportGate, crashPageAction, crashLoop } = await import("../src/desktop/renderer-errors.js");
const { stackFrames, rendererErrorReport, reportRendererError } = await import("../src/desktop/renderer/error-report.js");
const { reportIncident } = await import("../src/incidents.js");
const { decodeDebugPack, describeDebugPack, PACK_BEGIN, PACK_END } = await import("../src/debug.js");
after(() => fs.rmSync(fixture, { recursive: true, force: true }));

// The preload run as Electron would run it, with ipcRenderer.invoke answered by `answer`.
function bridgeWith(answer) {
  let exposed = null;
  const calls = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (_key, value) => { exposed = value; } },
    ipcRenderer: { invoke: async (channel, ...args) => { calls.push([channel, ...args]); return answer(channel, ...args); }, on: () => {} },
    webUtils: { getPathForFile: () => "" },
  };
  const source = fs.readFileSync(new URL("../src/desktop/preload.cjs", import.meta.url), "utf8");
  vm.runInNewContext(source, { require: () => electron, Promise, Error, Object, Array, Number, Float32Array, Set, String, DOMException: Error });
  return { api: exposed, calls };
}

test("a refused call shows only Wingman's own sentence, without Electron's IPC wrapper", async () => {
  const { api } = bridgeWith((channel) => {
    if (channel === "wingman:learning-edit") throw new Error("Error invoking remote method 'wingman:learning-edit': SkillEditError: Not saved: it is empty.");
    if (channel === "wingman:sessions") throw new Error("Error invoking remote method 'wingman:sessions': Error: History could not be read.");
    throw new Error("Plain refusal.");
  });
  await assert.rejects(api.learning.edit("x", "", 1), (error) => error.message === "Not saved: it is empty.");
  await assert.rejects(api.sessions(), (error) => error.message === "History could not be read.");
  await assert.rejects(api.diagnostics(), (error) => error.message === "Plain refusal.");
  // The preload's own refusals are unchanged.
  await assert.rejects(api.learning.edit(1, "", 1), /Invalid skill edit\./);
});

const STACK = [
  "TypeError: Cannot read properties of undefined (reading 'secret password text')",
  "    at at fake (C:/not-a-frame:1:2) is part of the message",
  "and so is this line",
  "    at Vt (file:///C:/Users/Some%20One/AppData/wingman/src/desktop/dist/assets/index.js:40:1234)",
  "    at Object.render [as fn] (file:///C:/x/assets/index.js:9:10)",
  "    at file:///C:/x/assets/index.js:1:2",
  "    at async Promise.all (index 0)",
].join("\n");
const COMPONENTS = "\n    at Vt (file:///C:/x/dist/assets/index.js:40:1234)\n    at div\n    at ChatView (file:///C:/x/dist/assets/index.js:50:1)";

test("the renderer reports names and bundle positions only, never the message or the user's paths", () => {
  assert.deepEqual(stackFrames(STACK), ["Vt (index.js:40:1234)", "Object.render (index.js:9:10)", "<anonymous> (index.js:1:2)"]);
  assert.deepEqual(stackFrames(COMPONENTS), ["Vt (index.js:40:1234)", "ChatView (index.js:50:1)"]);
  const error = Object.assign(new TypeError("secret password text"), { stack: STACK });
  const report = rendererErrorReport({ kind: "component", area: "conversation", error, componentStack: COMPONENTS });
  assert.deepEqual(report, { kind: "component", area: "conversation", name: "TypeError",
    frames: ["Vt (index.js:40:1234)", "Object.render (index.js:9:10)", "<anonymous> (index.js:1:2)"], components: ["Vt (index.js:40:1234)", "ChatView (index.js:50:1)"] });
  const text = JSON.stringify(report);
  for (const leak of ["secret", "password", "Some", "Users", "not-a-frame"]) assert.ok(!text.includes(leak), leak);
  // A rejection with no Error at all still reports, as an Error with no frames.
  assert.deepEqual(rendererErrorReport({ kind: "rejection", area: "window", error: "a string reason" }), { kind: "rejection", area: "window", name: "Error", frames: [], components: [] });
});

test("the renderer sends each different report once, and at most twenty a page", () => {
  const sent = [];
  const bridge = { reportRendererError: (report) => { sent.push(report); return Promise.resolve(true); } };
  const error = Object.assign(new Error("x"), { stack: STACK });
  reportRendererError({ kind: "script", area: "window", error }, bridge);
  reportRendererError({ kind: "script", area: "window", error }, bridge);
  assert.equal(sent.length, 1);
  for (let index = 0; index < 30; index++) reportRendererError({ kind: "component", area: `area-${String.fromCharCode(97 + (index % 26))}${index}`.replace(/\d/g, "x").slice(0, 20) + "z".repeat(index % 5), error }, bridge);
  assert.ok(sent.length <= 20, `${sent.length}`);
  // A bridge without the method (the website demo before it had one) is no error.
  reportRendererError({ kind: "script", area: "other", error }, {});
});

test("the preload passes on only a well-formed report", async () => {
  const { api, calls } = bridgeWith(() => true);
  const report = { kind: "component", area: "activity", name: "TypeError", frames: ["Vt (index.js:1:2)"], components: [], extra: "dropped" };
  assert.equal(await api.reportRendererError(report), true);
  // Made in the preload's own realm: compared as JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), ["wingman:renderer-error", { kind: "component", area: "activity", name: "TypeError", frames: ["Vt (index.js:1:2)"], components: [] }]);
  for (const bad of [null, { ...report, kind: "other" }, { ...report, area: "Not An Area" }, { ...report, frames: "Vt" },
    { ...report, frames: Array(26).fill("a") }, { ...report, components: ["x".repeat(201)] }, { ...report, name: 5 }]) {
    await assert.rejects(api.reportRendererError(bad), /Invalid error report\./);
  }
});

test("main keeps only names it can check, and the incident pack holds nothing else", () => {
  assert.equal(checkRendererError({ kind: "component", area: "../x", frames: [] }), null);
  assert.equal(checkRendererError({ kind: "eval", area: "chat", frames: [] }), null);
  assert.equal(checkRendererError([]), null);
  const checked = checkRendererError({ kind: "component", area: "conversation", name: "Type Error!",
    frames: ["Vt (index.js:40:1234)", "C:\\Users\\someone\\secret.txt", "has spaces in it", "<anonymous> (index.js:1:2)", "x (/abs/path.js:1:2)"],
    components: ["ChatView (index.js:50:1)", { name: "object" }] });
  assert.deepEqual(checked, { kind: "component", area: "conversation", name: "Error",
    frames: ["Vt (index.js:40:1234)", "<anonymous> (index.js:1:2)"], components: ["ChatView (index.js:50:1)"] });
  const path = reportIncident("renderer_error", { error: rendererIncidentError(checked), phase: "desktop" });
  assert.ok(path, "a pack was saved");
  const text = fs.readFileSync(path, "utf8");
  const pack = decodeDebugPack(text.slice(text.indexOf(PACK_BEGIN) + PACK_BEGIN.length, text.indexOf(PACK_END)));
  assert.equal(pack.incident.kind, "renderer_error");
  assert.equal(pack.incident.error.failure, "component_error");
  assert.deepEqual(pack.incident.error.frames, ["at Vt (index.js:40:1234)", "at <anonymous> (index.js:1:2)", "at <conversation> ChatView (index.js:50:1)"]);
  assert.match(describeDebugPack(pack), /Trigger: {3}incident: renderer_error \(while: desktop\)/);
  assert.ok(!JSON.stringify(pack.incident).includes("secret"));
  assert.ok(fs.readdirSync(DEBUG_DIR).some((name) => name.endsWith("incident-renderer_error.txt")));
});

test("main takes at most ten reports a minute from the window", () => {
  let now = 0;
  const gate = createReportGate({ now: () => now });
  assert.equal(Array.from({ length: 12 }, () => gate()).filter(Boolean).length, 10);
  now = 60_001;
  assert.equal(gate(), true);
});

test("the third crash in a minute shows the crash page; one after a quiet minute reloads", () => {
  const crashes = [];
  assert.equal(crashLoop(crashes, 1_000), false);
  assert.equal(crashLoop(crashes, 2_000), false);
  assert.equal(crashLoop(crashes, 3_000), true);
  const later = [];
  assert.equal(crashLoop(later, 0), false);
  assert.equal(crashLoop(later, 30_000), false);
  assert.equal(crashLoop(later, 70_000), false, "the first crash is more than a minute old");
});

test("only the crash page's own links reload or quit, and only while it is shown", () => {
  const crashPage = "file:///C:/Program%20Files/Wingman/app/src/desktop/crashed.html";
  const shown = `${crashPage}?pack=C%3A%5Cx.txt`;
  assert.equal(crashPageAction(`${crashPage}?action=reload`, shown, crashPage), "reload");
  assert.equal(crashPageAction(`${crashPage}?action=quit`, shown, crashPage), "quit");
  assert.equal(crashPageAction(`${crashPage}?action=delete`, shown, crashPage), null);
  assert.equal(crashPageAction("https://example.com/crashed.html?action=quit", shown, crashPage), null);
  // The app's own page cannot quit Wingman by linking to the crash page.
  assert.equal(crashPageAction(`${crashPage}?action=quit`, "file:///C:/Program%20Files/Wingman/app/src/desktop/dist/index.html", crashPage), null);
  assert.equal(crashPageAction("not a url", shown, crashPage), null);
});
