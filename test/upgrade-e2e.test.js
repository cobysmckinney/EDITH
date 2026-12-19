// The 6.4 → 27.1 upgrade test's own parts (#826, scripts/upgrade-e2e.js and
// scripts/upgrade-e2e-probe.js). The test itself installs and removes
// Wingman, so it runs only in its GitHub Actions job; this checks, offline,
// that it refuses to run anywhere else and that what it changes in its
// releases is what it means to change.
import test from "node:test";
import assert from "node:assert/strict";
import { join, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { forwardIdentity, insideFolder, refusal, releaseKeyModule, replaceOnce, sixFourInstallScript, sixFourManifest, summaryMarkdown, testEnvironment,
  testFolders } from "../scripts/upgrade-e2e.js";
import { probeRefusal } from "../scripts/upgrade-e2e-probe.js";
import { RELEASE_PUBLIC_KEYS } from "../src/update/release-key.js";
import { generateReleaseKeyPair } from "../src/update/signing.js";
import { removeTreeSync } from "../src/core/remove-tree.js";

const ACTIONS = { GITHUB_ACTIONS: "true", RUNNER_TEMP: "D:\\a\\_temp" };
const nothing = () => false;

test("the upgrade test runs only on GitHub Actions, in RUNNER_TEMP, on Windows", () => {
  const work = "D:\\a\\_temp\\upgrade-per-user";
  assert.equal(refusal({ mode: "per-user", work, env: ACTIONS, platform: "win32", exists: nothing }), null);
  assert.match(refusal({ mode: "per-user", work, env: {}, platform: "win32", exists: nothing }), /only on GitHub Actions/);
  assert.match(refusal({ mode: "per-user", work, env: { GITHUB_ACTIONS: "true" }, platform: "win32", exists: nothing }), /only on GitHub Actions/);
  assert.match(refusal({ mode: "per-user", work, env: ACTIONS, platform: "linux", exists: nothing }), /for Windows/);
  assert.match(refusal({ mode: "per-user", work: "C:\\Users\\someone\\work", env: ACTIONS, platform: "win32", exists: nothing }), /inside RUNNER_TEMP/);
  assert.match(refusal({ mode: "per-user", work: "D:\\a\\_temp", env: ACTIONS, platform: "win32", exists: nothing }), /inside RUNNER_TEMP/);
  assert.match(refusal({ mode: "per-user", work: "D:\\a\\_temp-other\\x", env: ACTIONS, platform: "win32", exists: nothing }), /inside RUNNER_TEMP/);
  assert.match(refusal({ mode: "both", work, env: ACTIONS, platform: "win32", exists: nothing }), /--mode/);
});

test("per-machine runs only where the job set ORION_E2E_MACHINE=1, and never over a Wingman under Program Files", () => {
  const work = "D:\\a\\_temp\\upgrade-per-machine";
  const machine = { wingman: "C:\\Program Files\\Wingman", data: "C:\\ProgramData\\Wingman" };
  assert.match(refusal({ mode: "per-machine", work, env: ACTIONS, platform: "win32", exists: nothing, machine }), /ORION_E2E_MACHINE=1/);
  const env = { ...ACTIONS, ORION_E2E_MACHINE: "1" };
  assert.equal(refusal({ mode: "per-machine", work, env, platform: "win32", exists: nothing, machine }), null);
  for (const folder of Object.values(machine)) {
    assert.match(refusal({ mode: "per-machine", work, env, platform: "win32", exists: (path) => path === folder, machine }), /already exists/);
  }
  // The variable alone is not enough off GitHub Actions.
  assert.match(refusal({ mode: "per-machine", work, env: { ORION_E2E_MACHINE: "1" }, platform: "win32", exists: nothing, machine }), /only on GitHub Actions/);
});

test("the probe writes only in the home the upgrade test gave it, and asks for an administrator only in the per-machine job", () => {
  const home = "D:\\a\\_temp\\upgrade-per-user\\home";
  assert.match(probeRefusal("seed", {}, home), /UPGRADE_E2E_HOME/);
  assert.match(probeRefusal("read", { UPGRADE_E2E_HOME: "D:\\a\\_temp\\elsewhere" }, home), /UPGRADE_E2E_HOME/);
  assert.equal(probeRefusal("seed", { UPGRADE_E2E_HOME: home }, home), null);
  assert.match(probeRefusal("elevated", { UPGRADE_E2E_HOME: home }, home), /administrator/);
  assert.match(probeRefusal("elevated", { UPGRADE_E2E_HOME: home, ORION_E2E_MACHINE: "1" }, home), /administrator/);
  assert.equal(probeRefusal("elevated", { UPGRADE_E2E_HOME: home, ORION_E2E_MACHINE: "1", GITHUB_ACTIONS: "true" }, home), null);
});

test("every Orion process of the test gets its own home and AppData, and no inherited Orion settings from the job", () => {
  const folders = testFolders("D:\\a\\_temp\\upgrade-per-user");
  const env = testEnvironment({ PATH: "C:\\Windows", USERPROFILE: "C:\\Users\\runneradmin", ORION_E2E_MACHINE: "1", EDITH_CHANNEL: "beta",
    ORION_HOME: "inherited", WINGMAN_HOME: "inherited", Orion_update_url: "inherited",
    ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "--inspect", NODE_TEST_CONTEXT: "child", OneDrive: "C:\\Users\\runneradmin\\OneDrive" }, folders, "http://127.0.0.1:5000/");
  assert.equal(env.USERPROFILE, folders.home);
  assert.equal(env.HOME, folders.home);
  assert.equal(`${env.HOMEDRIVE}${env.HOMEPATH}`, folders.home);
  assert.equal(env.LOCALAPPDATA, folders.localAppData);
  assert.equal(env.APPDATA, folders.appData);
  assert.ok(!insideFolder(env.LOCALAPPDATA, folders.home), "AppData is not in the home: an administrator's uninstall keeps what is");
  assert.equal(env.EDITH_UPDATE_URL, "http://127.0.0.1:5000/");
  assert.equal(env.ORION_UPDATE_URL, "http://127.0.0.1:5000/");
  assert.equal(env.WINGMAN_UPDATE_URL, "http://127.0.0.1:5000/");
  assert.equal(env.PATH, "C:\\Windows");
  for (const name of ["ORION_E2E_MACHINE", "ORION_HOME", "WINGMAN_HOME", "Orion_update_url", "EDITH_CHANNEL", "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_TEST_CONTEXT", "OneDrive"]) assert.equal(env[name], undefined, name);
  assert.equal(folders.home, "D:\\a\\_temp\\upgrade-per-user\\home");
  assert.equal(folders.legacy, win32.join(folders.home, ".edith"));
  assert.equal(folders.moved, win32.join(folders.home, ".orion"));
});

test("the forward release is the next version of the same kind, under another commit", () => {
  assert.deepEqual(forwardIdentity({ commit: "0123456789ab", version: "27.1.0" }).version, "27.1.1");
  assert.equal(forwardIdentity({ commit: "0123456789ab", version: "27.2.0-beta.20270415" }).version, "27.2.0-beta.20270415.2");
  assert.equal(forwardIdentity({ commit: "0123456789ab", version: "27.2.0-beta.20270415.3" }).version, "27.2.0-beta.20270415.4");
  const forward = forwardIdentity({ commit: "0123456789ab", version: "27.1.0" });
  assert.match(forward.commit, /^[0-9a-f]{12}$/);
  assert.notEqual(forward.commit, "0123456789ab");
  assert.throws(() => forwardIdentity({ commit: "0123456789ab", version: "6.4" }), /not one the test knows/);
});

test("6.4's copies trust only the test key: release-key.js and install.mjs's key", async () => {
  const keys = generateReleaseKeyPair();
  const folder = mkdtempSync(join(tmpdir(), "upgrade-e2e-key-"));
  try {
    const path = join(folder, "release-key.mjs");
    writeFileSync(path, releaseKeyModule(keys.publicKey));
    const { RELEASE_PUBLIC_KEYS: trusted } = await import(pathToFileURL(path).href);
    assert.deepEqual([...trusted], [keys.publicKey]);
  } finally { removeTreeSync(folder); }
  // What the test replaces in 6.4's install.mjs is the release key as it is
  // written there: a JSON string of the first key.
  const installer = `export const RELEASE_PUBLIC_KEYS = Object.freeze([\n  ${JSON.stringify(RELEASE_PUBLIC_KEYS[0])},\n]);\n`;
  const replaced = replaceOnce(installer, JSON.stringify(RELEASE_PUBLIC_KEYS[0]), JSON.stringify(keys.publicKey), "install.mjs");
  assert.ok(replaced.includes(JSON.stringify(keys.publicKey)) && !replaced.includes(JSON.stringify(RELEASE_PUBLIC_KEYS[0])));
  assert.throws(() => replaceOnce("nothing here", "key", "other", "install.mjs"), /install\.mjs: the text to replace is not there exactly once/);
  assert.throws(() => replaceOnce("key key", "key", "other", "install.mjs"), /exactly once/);
});

test("6.4's install.ps1 downloads install.mjs from the test server and passes it as --base", () => {
  const original = [
    "function Install-Edith {",
    "  $site = 'https://agent.ascii.computer'",
    "    Save-Installer \"$site/install.mjs\" $installer",
    "    $arguments = @('--dir', $directory)",
    "}",
  ].join("\n");
  const script = sixFourInstallScript(original, "http://127.0.0.1:5000/");
  assert.match(script, /\$site = 'http:\/\/127\.0\.0\.1:5000'\n/);
  assert.match(script, /\$arguments = @\('--dir', \$directory, '--base', 'http:\/\/127\.0\.0\.1:5000\/'\)/);
  assert.throws(() => sixFourInstallScript("$site = 'https://example.invalid'", "http://127.0.0.1:5000/"), /\$site/);
});

test("6.4.0's manifest names its own version and commit, and the dependencies 6.4.0 published", () => {
  const files = [{ path: "src/main.js", content: Buffer.from("main") }, { path: "package.json", content: Buffer.from("{}") }];
  const manifest = sixFourManifest(files, { file: "source/abc.zip", size: 10, sha256: "a".repeat(64) });
  assert.equal(manifest.format, 2);
  assert.equal(manifest.name, "EDITH");
  assert.equal(manifest.channel, "stable");
  assert.equal(manifest.version, "6.4.0");
  assert.equal(manifest.commit, "ebf3893fa462");
  assert.deepEqual(manifest.files.map(([path]) => path), ["src/main.js", "package.json"]);
  assert.equal(manifest.modules.fingerprint, "d8af2e228d12af528fb785cae9acec50418031d44efd298f23245647ce514e8c");
  assert.match(manifest.modules.builds["win32-x64"].file, /^modules\/d8af2e228d12[0-9a-f]*-win32-x64-29d1f36bbe446b05\.zip$/);
});

test("the summary lists every step with its time, and a skipped step after a failure", () => {
  const markdown = summaryMarkdown({ mode: "per-user", ok: false, releases: { sixFour: { version: "6.4.0", commit: "ebf3893fa462" } },
    steps: [{ name: "Install", ok: true, ms: 1500, checks: ["installed"] }, { name: "Update", ok: false, ms: 200, error: "no", checks: [] },
      { name: "Uninstall", ok: false, skipped: true, ms: 0, checks: [] }] });
  assert.match(markdown, /per-user: FAILED/);
  assert.match(markdown, /\| Install \| passed \| 1\.5 s \|/);
  assert.match(markdown, /\| Update \| failed: no \| 0\.2 s \|/);
  assert.match(markdown, /\| Uninstall \| skipped \|/);
  assert.match(markdown, /\| Total \| \| 1\.7 s \|/);
});
