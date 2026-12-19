// Orion settings and command aliases (#762), and neutral names for what a web page can see (#768).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTree } from "./helpers/fixture-home.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteEnv, envNames, childEnv, envSource, readEnv, setEnv } from "../src/env-names.js";
import { settingEnvNames, settingSource, readSetting } from "../src/settings-registry.js";
import { desktopSettingsSnapshot } from "../src/desktop/settings.js";
import { eventLogEnabled } from "../src/event-log.js";
import { tuiSupported } from "../src/tui/index.js";
import { claudeCodeStatus } from "../src/model-runtimes/claude-code.js";
import { installBlocker, updateBaseUrl } from "../src/update/updater.js";
import { preparedDesktopRuntime, resolveElectronExecutable } from "../src/desktop/launch.js";
import { addOrionCommand, commandRunsInstall, posixCommandPath, terminalCommandPath, terminalCommandText, TERMINAL_COMMAND_NAMES } from "../src/desktop/app-identity.js";
import { planUninstall, shortcutFolders } from "../src/update/uninstall.js";
import { createRunBrowserHost, NO_DESKTOP } from "../src/browser/run-channel.js";
import { launchOrigin, LAUNCHED_AT_ENV } from "../src/desktop/launch-timings.js";
import { DIALOG_PATH, DIALOG_URL_PATTERN, frameWindowScript, pageDialogScript } from "../src/browser/page-dialogs.js";
import { PAGE_AGENT_INSTALL, PAGE_AGENT_MISSING, pageAgentCall } from "../src/browser/page-agent.js";
import { WORLD_NAME } from "../src/desktop/browser-driver.js";

const fixture = mkdtempSync(join(tmpdir(), "wingman-env-"));
after(() => removeTree(fixture));
let folders = 0;
const folder = () => { const path = join(fixture, String(++folders)); mkdirSync(path, { recursive: true }); return path; };

// Exercise the same consumers with each name alone and with conflicting values.
function spellings(name, current, legacy) {
  return [
    { env: { [`ORION_${name}`]: current }, expect: current },
    { env: { [`ORION_${name}`]: current, [`WINGMAN_${name}`]: legacy, [`EDITH_${name}`]: legacy }, expect: current },
    { env: { [`WINGMAN_${name}`]: current }, expect: current },
    { env: { [`EDITH_${name}`]: legacy }, expect: legacy },
    { env: { [`WINGMAN_${name}`]: current, [`EDITH_${name}`]: legacy }, expect: current },
  ];
}

// --- The helpers ------------------------------------------------------------

test("readEnv prefers ORION_, then WINGMAN_ and EDITH_. Empty counts as unset", () => {
  assert.deepEqual(envNames("NODE"), ["ORION_NODE", "WINGMAN_NODE", "EDITH_NODE"]);
  assert.throws(() => envNames("ORION_NODE"), /name/);
  assert.throws(() => envNames("WINGMAN_NODE"), /name/);
  assert.throws(() => envNames("node"), /name/);
  for (const { env, expect } of spellings("NODE", "/new/node", "/old/node")) assert.equal(readEnv(env, "NODE"), expect);
  assert.equal(readEnv({}, "NODE"), undefined);
  assert.equal(readEnv({ ORION_NODE: "", WINGMAN_NODE: "/previous" }, "NODE"), "/previous");
  assert.equal(readEnv({ WINGMAN_NODE: "", EDITH_NODE: "/old" }, "NODE"), "/old");
  assert.equal(envSource({ EDITH_NODE: "/old" }, "NODE"), "EDITH_NODE");
  assert.equal(envSource({ WINGMAN_NODE: "/n", EDITH_NODE: "/old" }, "NODE"), "WINGMAN_NODE");
  assert.equal(envSource({}, "NODE"), null);
});

test("a child receives matching values under every name a previous release reads", () => {
  assert.deepEqual(childEnv("UPDATE_URL", "http://x/"), { ORION_UPDATE_URL: "http://x/", WINGMAN_UPDATE_URL: "http://x/", EDITH_UPDATE_URL: "http://x/" });
  const env = { EDITH_NODE: "/stale" };
  setEnv(env, "NODE", "/runtime");
  assert.deepEqual(env, { ORION_NODE: "/runtime", WINGMAN_NODE: "/runtime", EDITH_NODE: "/runtime" });
  deleteEnv(env, "NODE");
  assert.deepEqual(env, {});
});

// --- Each user-facing variable ------------------------------------------------

test("KEEP_AWAKE: either name overrides the saved value, and Settings names the one that is set", () => {
  assert.deepEqual(settingEnvNames("KEEP_AWAKE"), ["ORION_KEEP_AWAKE", "WINGMAN_KEEP_AWAKE", "EDITH_KEEP_AWAKE"]);
  for (const { env, expect } of spellings("KEEP_AWAKE", "1", "0")) {
    assert.equal(readSetting("KEEP_AWAKE", { KEEP_AWAKE: expect === "1" ? "0" : "1" }, { env }), expect === "1");
    const source = settingSource("KEEP_AWAKE", {}, env);
    assert.equal(source.source, "environment");
    assert.equal(source.raw, expect);
    const snapshot = desktopSettingsSnapshot({}, env, true);
    assert.equal(snapshot.keepAwakeFromEnvironment, true);
    assert.equal(snapshot.keepAwakeVariable, Object.keys(env)[0]);
  }
  const saved = desktopSettingsSnapshot({ KEEP_AWAKE: "0" }, {}, true);
  assert.deepEqual([saved.keepAwakeFromEnvironment, saved.keepAwakeVariable], [false, ""]);
});

test("LOG turns the event log on or off under either name", () => {
  for (const { env, expect } of spellings("LOG", "1", "0")) assert.equal(eventLogEnabled({ NODE_TEST_CONTEXT: "x", ...env }), expect === "1");
});

test("CLASSIC_CLI keeps the plain terminal under either name", () => {
  const tty = { isTTY: true, columns: 120, rows: 40 };
  assert.equal(tuiSupported({ stdin: tty, stdout: tty, env: {} }), true);
  for (const { env } of spellings("CLASSIC_CLI", "1", "yes")) assert.equal(tuiSupported({ stdin: tty, stdout: tty, env }), false);
  assert.equal(tuiSupported({ stdin: tty, stdout: tty, env: { WINGMAN_CLASSIC_CLI: "0", EDITH_CLASSIC_CLI: "1" } }), true, "WINGMAN_ wins");
});

test("UPDATE_URL and NODE are read under either name by the updater", () => {
  for (const { env, expect } of spellings("UPDATE_URL", "http://new.test/content/", "http://old.test/content/")) assert.equal(updateBaseUrl(env), expect);
  for (const { env } of spellings("NODE", "/new/node", "/old/node")) assert.equal(installBlocker({}, env), null);
  assert.match(installBlocker({}, {}), /shortcut/);
});

test("CLAUDE_PATH is read under either name", () => {
  for (const { env, expect } of spellings("CLAUDE_PATH", "C:\\new\\claude.exe", "C:\\old\\claude.exe")) assert.equal(claudeCodeStatus({ platform: "win32", env, home: "C:\\none", exists: () => true }).path, expect);
});

test("CODEX_PATH is read under either name", async (t) => {
  const { createCodexClient } = await import("../src/model-runtimes/codex.js");
  for (const { env, expect } of spellings("CODEX_PATH", "C:\\new\\codex.exe", "C:\\old\\codex.exe")) {
    const saved = Object.fromEntries(envNames("CODEX_PATH").map(name => [name, process.env[name]]));
    deleteEnv(process.env, "CODEX_PATH");
    Object.assign(process.env, env);
    let asked;
    try {
      assert.throws(() => createCodexClient(null, { resolveCommand: (name) => { asked = name; throw new Error("stop"); } }), /stop/);
    } finally {
      for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
    assert.equal(asked, expect);
  }
});

test("ELECTRON_PATH is read under either name, and a wrong one is reported by the name it was given", async () => {
  const directory = folder();
  const current = join(directory, "electron-new");
  const legacy = join(directory, "electron-old");
  writeFileSync(current, ""); writeFileSync(legacy, "");
  for (const { env, expect } of spellings("ELECTRON_PATH", current, legacy)) {
    assert.equal(preparedDesktopRuntime({ env }), expect);
    assert.equal(await resolveElectronExecutable({ env }), expect);
  }
  const missing = join(directory, "missing");
  await assert.rejects(resolveElectronExecutable({ env: { ORION_ELECTRON_PATH: missing } }), /^Error: ORION_ELECTRON_PATH does not point/);
  await assert.rejects(resolveElectronExecutable({ env: { EDITH_ELECTRON_PATH: missing } }), /^Error: EDITH_ELECTRON_PATH does not point/);
  await assert.rejects(resolveElectronExecutable({ env: { WINGMAN_ELECTRON_PATH: missing } }), /^Error: WINGMAN_ELECTRON_PATH does not point/);
});

test("BIN_DIR places the commands under either name", () => {
  for (const { env, expect } of spellings("BIN_DIR", join(fixture, "new"), join(fixture, "old"))) {
    assert.equal(terminalCommandPath(env, "wingman"), join(expect, "wingman.cmd"));
    assert.equal(posixCommandPath(env, fixture, "wingman"), join(expect, "wingman"));
  }
  assert.equal(terminalCommandPath({ LOCALAPPDATA: fixture }, "wingman"), join(fixture, "Microsoft", "WindowsApps", "wingman.cmd"));
  assert.equal(posixCommandPath({}, fixture, "wingman"), join(fixture, ".local", "bin", "wingman"));
});

test("SHORTCUT_DIRS chooses the uninstaller's shortcut folders under either name", () => {
  for (const { env, expect } of spellings("SHORTCUT_DIRS", [join(fixture, "a"), join(fixture, "b")].join(";"), join(fixture, "old"))) {
    assert.deepEqual(shortcutFolders({ env, home: fixture }).map((entry) => entry.folder), expect.split(";"));
  }
});

test("BROWSER_CHANNEL: a scheduled run takes the desktop's browser when either name offers it", async () => {
  const sent = [];
  const channel = { connected: true, on() {}, off() {}, send: (message) => sent.push(message.operation) };
  assert.deepEqual(await createRunBrowserHost({ channel, env: {} }).run("tabs", {}), { error: NO_DESKTOP, not_executed: true });
  assert.deepEqual(await createRunBrowserHost({ channel, env: { WINGMAN_BROWSER_CHANNEL: "0", EDITH_BROWSER_CHANNEL: "1" } }).run("tabs", {}),
    { error: NO_DESKTOP, not_executed: true }, "WINGMAN_ wins");
  for (const { env } of spellings("BROWSER_CHANNEL", "1", "1")) await createRunBrowserHost({ channel, env, limitMs: 1 }).run("tabs", {});
  assert.deepEqual(sent, Array(5).fill("tabs"));
});

test("the launch time is read from the new name or the one a release before 27.1 sets", () => {
  const now = 1_000_000_000;
  assert.equal(LAUNCHED_AT_ENV, "ORION_LAUNCHED_AT");
  assert.equal(launchOrigin({ ORION_LAUNCHED_AT: String(now - 12), WINGMAN_LAUNCHED_AT: String(now - 50) }, now, 1), now - 12);
  assert.equal(launchOrigin({ WINGMAN_LAUNCHED_AT: String(now - 50) }, now, 1), now - 50);
  assert.equal(launchOrigin({ EDITH_LAUNCHED_AT: String(now - 60) }, now, 1), now - 60);
  assert.equal(launchOrigin({}, now, 1), 1);
});

// --- The orion command --------------------------------------------------------

function installCopy() {
  const root = join(folder(), "Orion");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "main.js"), "// launcher");
  writeFileSync(join(root, "release.json"), "{}");
  return root;
}
const isWindows = process.platform === "win32";
const commandText = (root) => isWindows ? terminalCommandText({ executable: "C:\\Orion\\electron.exe", launcherRoot: root })
  : `#!/usr/bin/env bash\n# Starts Orion\nexec /usr/bin/node ${join(root, "src", "main.js")} "$@"\n`;
const commandPaths = (bin) => Object.fromEntries(TERMINAL_COMMAND_NAMES.map((name) => [name, join(bin, isWindows ? `${name}.cmd` : name)]));

for (const previous of ["wingman", "edith"]) test(`the desktop adds orion beside the previous ${previous} command`, () => {
  assert.deepEqual(TERMINAL_COMMAND_NAMES, ["orion", "wingman", "edith"]);
  const root = installCopy();
  const bin = folder();
  const paths = commandPaths(bin);
  assert.equal(addOrionCommand({ paths, launcherRoot: root }), false, "no installed command: nothing to follow");
  assert.ok(!existsSync(paths.orion));
  writeFileSync(paths[previous], commandText(root));
  if (!isWindows) chmodSync(paths[previous], 0o755);
  const text = isWindows ? commandText(root) : null;
  assert.equal(addOrionCommand({ paths, launcherRoot: root, text }), true);
  assert.equal(readFileSync(paths.orion, "utf8"), commandText(root));
  assert.equal(addOrionCommand({ paths, launcherRoot: root, text }), false, "written once");
});

test("another program's orion, or an edith of another copy, is left alone", () => {
  const root = installCopy();
  const bin = folder();
  const paths = commandPaths(bin);
  writeFileSync(paths.edith, commandText(root));
  writeFileSync(paths.orion, "another program\n");
  assert.equal(addOrionCommand({ paths, launcherRoot: root, text: commandText(root) }), false);
  assert.equal(readFileSync(paths.orion, "utf8"), "another program\n");

  const other = folder();
  const elsewhere = commandPaths(other);
  writeFileSync(elsewhere.edith, commandText(installCopy()));
  assert.equal(addOrionCommand({ paths: elsewhere, launcherRoot: root, text: commandText(root) }), false);
  assert.ok(!existsSync(elsewhere.orion));
});

test("command ownership requires a launcher, even when a comment names the right path", () => {
  const root = installCopy();
  const main = join(root, "src", "main.js");
  assert.equal(commandRunsInstall(`rem "${main}"\r\n@echo off`, root, "win32"), false);
  assert.equal(commandRunsInstall(`"${join(root, "other.exe")}" "${main}" %*`, root, "win32"), false);
  assert.equal(commandRunsInstall(`# ${main}\nexec /usr/bin/other "$@"`, root, "linux"), false);
  assert.equal(commandRunsInstall(`exec /usr/bin/node ${main}.old "$@"`, root, "linux"), false);
});

test("uninstall removes all three commands of this copy, and only those", () => {
  const root = installCopy();
  const bin = folder();
  const paths = commandPaths(bin);
  const home = folder();
  for (const { env } of spellings("BIN_DIR", bin, bin)) {
    writeFileSync(paths.orion, commandText(root));
    writeFileSync(paths.wingman, commandText(root));
    writeFileSync(paths.edith, commandText(root));
    const plan = planUninstall({ root, home, env, folders: [], canChange: () => true });
    const removed = plan.remove.filter((item) => /command/.test(item.label)).map((item) => [item.label, item.path]);
    assert.deepEqual(removed, [["The orion command", paths.orion], ["The wingman command", paths.wingman], ["The edith command", paths.edith]]);
  }
  writeFileSync(paths.wingman, `another program referencing "${join(root, "src", "main.js")}"\n`);
  const plan = planUninstall({ root, home, env: { WINGMAN_BIN_DIR: bin }, folders: [], canChange: () => true });
  assert.deepEqual(plan.remove.filter((item) => /command/.test(item.label)).map((item) => item.path), [paths.orion, paths.edith]);
});

// --- #768: what a web page can see ------------------------------------------------

test("no name a page can see contains a product name", () => {
  const visible = {
    pageDialogScript: pageDialogScript("0123456789abcdef"),
    frameWindowScript: frameWindowScript(),
    DIALOG_PATH, DIALOG_URL_PATTERN,
    // The isolated world is not reachable by the page, but its name and
    // what is installed there name no program either.
    WORLD_NAME, PAGE_AGENT_INSTALL, PAGE_AGENT_MISSING,
    pageAgentCall: pageAgentCall("snapshot", { limit: 1 }),
  };
  for (const [name, text] of Object.entries(visible)) assert.doesNotMatch(String(text), /edith|wingman|orion/i, name);
  assert.match(DIALOG_PATH, /^\/_[0-9a-f]{16}\/$/, "a random path per process");
});
