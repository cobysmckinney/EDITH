// Running the one-line installer again on an installed copy brings it up to
// date (site/public/install.mjs). The installer keeps its own copy of the
// side-by-side layout, so these tests run the app's launcher and updater
// (src/update) over what it leaves: the two must agree.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateReleaseKeyPair, signRelease } from "../src/update/signing.js";
import { currentRelease } from "../src/update/release.js";
import { checkChannel, lockFingerprint as appLockFingerprint, pruneVersions } from "../src/update/updater.js";
import { activeVersionEntry, activeVersionRoot, lockStaging, readActive, versionPath } from "../src/update/versions.js";
import { install, lockFingerprint, reportResult, silentReporter, NOTHING_TO_DO } from "../site/public/install.mjs";
import { zipFiles } from "../scripts/zip.js";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const keys = generateReleaseKeyPair();
const DAY = 86_400_000;
const LOCK = JSON.stringify({ name: "edith", version: "1.0.0", packages: { "": { version: "1.0.0" }, "node_modules/dep": { version: "1.0.0" } } });
// The files a launcher needs to count as one that reads versions/.
const BASE = { "package.json": "{\"name\":\"Wingman\"}", "package-lock.json": LOCK, "src/update/versions.js": "// layout" };

// The signed files of one release: its channel manifest and its objects.
// archive: also its source archive, named in the manifest (archived: what it
// holds, when that should differ from the release's files).
function release(version, commit, releasedAt, { channel = "stable", files = {}, archive = false, archived = null } = {}) {
  const all = { ...BASE, "src/main.js": `// Wingman ${version}`, ...files };
  const zip = archive ? zipFiles(Object.entries(archived ?? all).map(([path, content]) => ({ path, content: Buffer.from(content) }))) : null;
  const source = zip ? { file: `source/${sha(zip)}.zip`, size: zip.length, sha256: sha(zip) } : undefined;
  const manifest = { format: 2, name: "EDITH", channel, version, commit, releasedAt, expires: new Date(Date.now() + 30 * DAY).toISOString(), notes: "test",
    files: Object.entries(all).map(([path, content]) => [path, sha(Buffer.from(content)), Buffer.byteLength(content)]), source };
  const bytes = Buffer.from(JSON.stringify(manifest));
  return { [`channels/${channel}.json`]: bytes, [`channels/${channel}.json.sig`]: Buffer.from(signRelease(bytes, keys.privateKey)),
    ...(zip ? { [source.file]: zip } : {}),
    ...Object.fromEntries(Object.values(all).map((content) => [`objects/${sha(Buffer.from(content))}`, Buffer.from(content)])) };
}

// A stand-in release server; publish(files) replaces or adds what it serves.
async function server(t, files) {
  const served = { ...files };
  const requests = [];
  const listener = http.createServer((request, response) => {
    const path = decodeURIComponent(request.url).replace(/^\/content\//, "");
    requests.push(path);
    if (served[path]) return response.end(served[path]);
    response.writeHead(404); response.end();
  });
  await new Promise((done) => listener.listen(0, "127.0.0.1", done));
  t.after(() => listener.close());
  return { base: `http://127.0.0.1:${listener.address().port}/content/`, requests, publish: (more) => Object.assign(served, more) };
}

function folder(t) {
  const directory = mkdtempSync(join(tmpdir(), "edith-installer-update-"));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return directory;
}

// npm ci stands in as a folder with one file; `ran` lists where it ran.
function quietOptions(ran = []) {
  return { report: silentReporter, publicKeys: [keys.publicKey], platformKey: "test-none",
    npmCi: (directory) => { ran.push(directory); mkdirSync(join(directory, "node_modules", "dep"), { recursive: true }); writeFileSync(join(directory, "node_modules", "dep", "index.js"), "export default 1;"); } };
}

const ONE = "1111111aaaaaaa", TWO = "2222222bbbbbbb", THREE = "3333333ccccccc", FOUR = "4444444ddddddd";
const names = (directory) => readdirSync(directory).sort();

async function installed(t, options, first = release("5.0.0", ONE, "2026-11-20T10:00:00.000Z")) {
  const site = await server(t, first);
  const target = join(folder(t), "EDITH");
  assert.equal((await install({ directory: target, base: site.base, ...options })).status, "installed");
  return { site, target };
}

test("the installer run again stages the newer release beside the installed copy, where the launcher finds it", async (t) => {
  const ran = [];
  const options = quietOptions(ran);
  const { site, target } = await installed(t, options);
  assert.deepEqual(await install({ directory: target, base: site.base, ...options }),
    { status: "up-to-date", directory: target, channel: "stable", version: "5.0.0", commit: ONE });

  // The newer release comes as one archive; the older one came file by file.
  site.publish(release("5.1.0", TWO, "2026-11-22T10:00:00.000Z", { files: { "docs/new.txt": "new" }, archive: true }));
  site.requests.length = 0;
  const result = await install({ directory: target, base: site.base, ...options });
  assert.equal(site.requests.filter((path) => path.startsWith("source/")).length, 1);
  assert.equal(site.requests.some((path) => path.startsWith("objects/")), false, "no file is downloaded on its own");
  assert.deepEqual(result, { status: "updated", directory: target, channel: "stable", version: "5.1.0", commit: TWO, from: "5.0.0", dependencies: "install_folder" });

  // The installed copy itself is untouched: a running Wingman may be using it.
  assert.equal(readFileSync(join(target, "src", "main.js"), "utf8"), "// Wingman 5.0.0");
  assert.equal(existsSync(join(target, "docs")), false);
  assert.equal(JSON.parse(readFileSync(join(target, "release.json"), "utf8")).version, "5.0.0");
  // The app's launcher starts the new release, and its updater sees nothing left to do.
  assert.deepEqual(readActive(target), { channel: "stable", stable: TWO, beta: null });
  assert.equal(activeVersionEntry(target), join(versionPath(target, TWO), "src", "main.js"));
  assert.equal(readFileSync(activeVersionEntry(target), "utf8"), "// Wingman 5.1.0");
  assert.equal(readFileSync(join(versionPath(target, TWO), "docs", "new.txt"), "utf8"), "new");
  const stamped = currentRelease(activeVersionRoot(target));
  assert.deepEqual([stamped.version, stamped.commit, stamped.checkout], ["5.1.0", TWO, false]);
  const check = await checkChannel(target, "stable", { baseUrl: site.base, publicKeys: [keys.publicKey] });
  assert.equal(check.available, false);
  // Same lockfile: the release links to the install folder's dependencies.
  assert.equal(realpathSync(join(versionPath(target, TWO), "node_modules")), realpathSync(join(target, "node_modules")));
  assert.equal(ran.length, 1, "npm ci ran for the first install only");
  assert.deepEqual(names(join(target, "versions")), [TWO, "active.json"], "no staging folder or lock is left");
  const lock = lockStaging(target);
  assert.equal(typeof lock, "function", "the app's updater can take the staging lock afterwards");
  assert.deepEqual(pruneVersions(target), [versionPath(target, TWO)], "the app's pruning keeps the release");
  lock();

  site.requests.length = 0;
  assert.equal((await install({ directory: target, base: site.base, ...options })).status, "up-to-date");
  assert.deepEqual(site.requests, ["channels/stable.json", "channels/stable.json.sig"], "nothing else is downloaded when up to date");
});

test("changed dependencies get a shared set by lockfile, and releases nothing uses are removed", async (t) => {
  const ran = [];
  const options = quietOptions(ran);
  const { site, target } = await installed(t, options);
  const newLock = LOCK.replace("node_modules/dep", "node_modules/other");
  const withNewLock = { files: { "package-lock.json": newLock } };

  site.publish(release("5.1.0", TWO, "2026-11-22T10:00:00.000Z", withNewLock));
  assert.equal((await install({ directory: target, base: site.base, ...options })).dependencies, "npm");
  const fingerprint = lockFingerprint(join(versionPath(target, TWO), "package-lock.json"));
  assert.equal(fingerprint, appLockFingerprint(join(versionPath(target, TWO), "package-lock.json")), "the installer and the app name the set alike");
  assert.notEqual(fingerprint, lockFingerprint(join(target, "package-lock.json")));
  const shared = join(target, "versions", "modules", fingerprint);
  assert.equal(ran[1], join(target, "versions", "modules", `.staging-${fingerprint}`));
  assert.equal(readFileSync(join(shared, ".complete"), "utf8").trim(), fingerprint);
  assert.equal(realpathSync(join(versionPath(target, TWO), "node_modules")), realpathSync(join(shared, "node_modules")));
  assert.equal(readFileSync(join(versionPath(target, TWO), "node_modules", "dep", "index.js"), "utf8"), "export default 1;");

  // A terminal Wingman still running 5.1.0 (the launcher's record) keeps it on disk.
  mkdirSync(join(target, "versions", "running"), { recursive: true });
  writeFileSync(join(target, "versions", "running", `${process.pid}.json`), JSON.stringify({ pid: process.pid, commit: TWO }));
  site.publish(release("5.2.0", THREE, "2026-11-23T10:00:00.000Z", withNewLock));
  assert.equal((await install({ directory: target, base: site.base, ...options })).dependencies, "shared");
  assert.equal(ran.length, 2, "the same lockfile needs no second npm ci");
  assert.deepEqual(names(join(target, "versions")), [TWO, THREE, "active.json", "modules", "running"].sort());

  // Once it has exited, the next update removes its release; the set stays in use.
  rmSync(join(target, "versions", "running", `${process.pid}.json`));
  site.publish(release("5.3.0", FOUR, "2026-11-24T10:00:00.000Z", withNewLock));
  assert.equal((await install({ directory: target, base: site.base, ...options })).version, "5.3.0");
  assert.deepEqual(names(join(target, "versions")), [FOUR, "active.json", "modules", "running"].sort());
  assert.deepEqual(names(join(target, "versions", "modules")), [fingerprint]);
  assert.equal(readFileSync(join(versionPath(target, FOUR), "node_modules", "dep", "index.js"), "utf8"), "export default 1;");
  assert.deepEqual(pruneVersions(target), [versionPath(target, FOUR)], "the app's pruning agrees");
  assert.deepEqual(names(join(target, "versions", "modules")), [fingerprint]);
});

test("an installed copy keeps the channel it follows unless one is asked for", async (t) => {
  const options = quietOptions();
  const stable = release("5.0.0", ONE, "2026-11-20T10:00:00.000Z");
  const beta = release("5.1.0-beta", TWO, "2026-11-21T10:00:00.000Z", { channel: "beta" });
  const site = await server(t, { ...stable, ...beta });
  const target = join(folder(t), "EDITH");
  assert.equal((await install({ directory: target, channel: "beta", base: site.base, ...options })).commit, TWO);

  // A newer stable release reaches the beta copy, and becomes stable's too.
  site.publish(release("5.1.0", THREE, "2026-11-22T10:00:00.000Z"));
  const result = await install({ directory: target, base: site.base, ...options });
  assert.deepEqual([result.status, result.channel, result.version], ["updated", "beta", "5.1.0"]);
  assert.deepEqual(readActive(target), { channel: "beta", stable: THREE, beta: THREE });

  // Asking for stable switches the copy; its release is already on disk.
  site.requests.length = 0;
  const switched = await install({ directory: target, channel: "stable", base: site.base, ...options });
  assert.deepEqual([switched.status, switched.channel, switched.version], ["up-to-date", "stable", "5.1.0"]);
  assert.deepEqual(readActive(target), { channel: "stable", stable: THREE, beta: THREE });
  assert.equal(site.requests.some((path) => path.startsWith("objects/")), false);
  await assert.rejects(install({ directory: target, channel: "nightly", base: site.base, ...options }), /--channel must be stable or beta/);
});

test("a failed update leaves the installed copy as it was", async (t) => {
  const options = quietOptions();
  const { site, target } = await installed(t, options);
  const next = release("5.1.0", TWO, "2026-11-22T10:00:00.000Z");
  next[`objects/${sha(Buffer.from("// Wingman 5.1.0"))}`] = Buffer.from("// evil 5.1.0!");
  site.publish(next);
  await assert.rejects(install({ directory: target, base: site.base, ...options }), /did not match its signed checksum/);
  assert.deepEqual(names(join(target, "versions")), ["active.json"], "no partial release and no lock");
  assert.deepEqual(readActive(target), { channel: "stable", stable: null, beta: null });
  assert.equal(activeVersionEntry(target), null);
  // So does an archive that holds more, less or other than its signed list,
  // and the archive is not left beside the staging folder.
  for (const archived of [{ ...BASE, "src/main.js": "// Wingman 5.1.0", "src/extra.js": "// planted" }, { ...BASE },
    { ...BASE, "src/main.js": "// evil 5.1.0!" }]) {
    site.publish(release("5.1.0", TWO, "2026-11-22T10:00:00.000Z", { archive: true, archived }));
    await assert.rejects(install({ directory: target, base: site.base, ...options }), /The release archive (holds|is missing|file)/);
    assert.deepEqual(names(join(target, "versions")), ["active.json"]);
  }
  // An unsigned manifest is refused before anything is touched.
  site.publish({ "channels/stable.json.sig": Buffer.from(signRelease(Buffer.from("something else"), keys.privateKey)) });
  await assert.rejects(install({ directory: target, base: site.base, ...options }), /not signed by the Wingman release key/);
  assert.deepEqual(names(join(target, "versions")), ["active.json"]);
});

test("a copy that the app is updating right now is left to it; a lock left by a process that ended is not in the way", async (t) => {
  const options = quietOptions();
  const { site, target } = await installed(t, options);
  site.publish(release("5.1.0", TWO, "2026-11-22T10:00:00.000Z"));
  const lock = join(target, "versions", ".staging.lock");
  // The test runner's parent is another live process.
  writeFileSync(lock, String(process.ppid));
  await assert.rejects(install({ directory: target, base: site.base, ...options }), /downloading an update into this folder right now/);
  assert.equal(readFileSync(lock, "utf8"), String(process.ppid), "the other process's lock is kept");
  assert.equal(existsSync(versionPath(target, TWO)), false);
  writeFileSync(lock, String(spawnSync(process.execPath, ["-e", ""]).pid));
  assert.equal((await install({ directory: target, base: site.base, ...options })).status, "updated");
  assert.equal(existsSync(lock), false);
});

test("a git checkout and a copy from before side-by-side releases are never changed", async (t) => {
  const options = quietOptions();
  const site = await server(t, release("5.1.0", TWO, "2026-11-22T10:00:00.000Z"));
  const checkout = join(folder(t), "checkout");
  mkdirSync(join(checkout, "src", "update"), { recursive: true });
  mkdirSync(join(checkout, ".git"));
  for (const [path, content] of Object.entries({ ...BASE, "src/main.js": "// mine" })) writeFileSync(join(checkout, path), content);
  assert.deepEqual(await install({ directory: checkout, base: site.base, ...options }), { status: "checkout", directory: checkout });
  const old = join(folder(t), "old");
  mkdirSync(join(old, "src"), { recursive: true });
  writeFileSync(join(old, "src", "main.js"), "// 5.0");
  writeFileSync(join(old, "package.json"), "{}");
  assert.deepEqual(await install({ directory: old, base: site.base, ...options }), { status: "too-old", directory: old });
  assert.deepEqual(site.requests, [], "the release server is not even asked");
  assert.deepEqual(names(old), ["package.json", "src"]);
  assert.equal(existsSync(join(checkout, "versions")), false);
});

test("the installer says what it did: installed, updated, or nothing to do", () => {
  const said = (result) => {
    const lines = [];
    const code = reportResult(result, { ...silentReporter, done: (label, detail) => lines.push(`${label} | ${detail}`), note: (text) => lines.push(text) });
    return { code, lines };
  };
  assert.deepEqual(said({ status: "installed", directory: "/apps/edith", version: "5.1.0" }), { code: 0, lines: ["Installed Wingman 5.1.0 | /apps/edith"] });
  const updated = said({ status: "updated", directory: "/apps/edith", version: "5.1.0", from: "5.0.0" });
  assert.equal(updated.code, 0);
  assert.equal(updated.lines[0], "Updated Wingman 5.0.0 to 5.1.0 | /apps/edith");
  assert.match(updated.lines[1], /starts the next time Wingman does/);
  assert.deepEqual(said({ status: "up-to-date", directory: "/apps/edith", version: "5.1.0", channel: "beta" }),
    { code: NOTHING_TO_DO, lines: ["Wingman 5.1.0 is up to date | beta channel, /apps/edith"] });
  for (const status of ["checkout", "too-old"]) {
    const { code, lines } = said({ status, directory: "/apps/edith" });
    assert.equal(code, NOTHING_TO_DO);
    assert.match(lines[1], /nothing was changed/);
    assert.doesNotMatch(lines.join(" "), /updates itself/);
  }
});

// --- The shell wrappers, run again where Wingman is installed --------------------

// install.sh with stand-ins for node and curl on PATH. The node stand-in
// records its arguments and exits with STUB_EXIT, as install.mjs would.
const unixOnly = { skip: !["linux", "darwin"].includes(process.platform) && "install.sh runs on macOS and Linux" };

function runInstallSh(t, env = {}, installDirectory = (directory) => join(directory, "edith")) {
  const directory = folder(t);
  const stubs = join(directory, "stubs");
  mkdirSync(stubs);
  writeFileSync(join(stubs, "node"), `#!/usr/bin/env bash\nif [[ \${1:-} == -p ]]; then echo 22.13.0; exit 0; fi\nshift\necho "$*" >> "${directory}/arguments"\nexit \${STUB_EXIT:-0}\n`, { mode: 0o755 });
  writeFileSync(join(stubs, "curl"), "#!/usr/bin/env bash\nwhile (( $# )); do if [[ $1 == -o ]]; then : > \"$2\"; fi; shift; done\n", { mode: 0o755 });
  mkdirSync(join(directory, "edith", "src"), { recursive: true });
  writeFileSync(join(directory, "edith", "src", "main.js"), "// installed");
  const result = spawnSync("bash", [new URL("../site/public/install.sh", import.meta.url).pathname], { cwd: directory, encoding: "utf8",
    env: { PATH: `${stubs}:${process.env.PATH}`, HOME: directory, EDITH_INSTALL_DIR: installDirectory(directory), EDITH_BIN_DIR: join(directory, "bin"), ...env } });
  return { ...result, directory, passed: existsSync(join(directory, "arguments")) ? readFileSync(join(directory, "arguments"), "utf8").trim() : "" };
}

test("install.sh run again updates: it asks for a channel only when one was given, and says what happened", unixOnly, (t) => {
  const updated = runInstallSh(t);
  assert.equal(updated.status, 0, updated.stdout + updated.stderr);
  assert.match(updated.stdout, /Updating Wingman/);
  assert.equal(updated.passed, `--dir ${join(updated.directory, "edith")}`, "no --channel: the copy keeps the one it follows");
  assert.match(updated.stdout, /Wingman is updated\./);
  assert.ok(existsSync(join(updated.directory, "bin", "edith")), "the edith command is written again");

  const current = runInstallSh(t, { STUB_EXIT: "3", EDITH_CHANNEL: "beta" });
  assert.equal(current.status, 0, current.stdout + current.stderr);
  assert.equal(current.passed, `--dir ${join(current.directory, "edith")} --channel beta`);
  assert.match(current.stdout, /Wingman is installed\. Nothing needed to change\./);

  const failed = runInstallSh(t, { STUB_EXIT: "1" });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Nothing was changed\./);
  assert.doesNotMatch(failed.stdout + failed.stderr, /Nothing was installed|Wingman is installed/);
});

test("install.sh writes the edith command with the install folder's real path", unixOnly, (t) => {
  // The launcher of a copy installed earlier does nothing when it is reached through a link.
  const result = runInstallSh(t, {}, (directory) => {
    symlinkSync(join(directory, "edith"), join(directory, "linked"));
    return join(directory, "linked");
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const command = readFileSync(join(result.directory, "bin", "edith"), "utf8");
  assert.ok(command.includes(` ${realpathSync(join(result.directory, "edith"))}/src/main.js "$@"`), command);
});

// install.ps1 in Windows PowerShell against a local stand-in for the site,
// whose install.mjs says what it was given and exits with the given code.
const windowsOnly = { skip: process.platform !== "win32" && "install.ps1 runs in Windows PowerShell" };

async function runInstallPs1(t, exitCode, env = {}) {
  const standIn = `// EDITH installer (test stand-in)\nconsole.log("STAND-IN RAN " + process.argv.slice(2).join(" ") + " END");\nprocess.exit(${exitCode});\n`;
  const listener = http.createServer((request, response) => { response.writeHead(200, { "Content-Type": "text/javascript" }); response.end(standIn); });
  await new Promise((done) => listener.listen(0, "127.0.0.1", done));
  t.after(() => listener.close());
  const directory = folder(t);
  mkdirSync(join(directory, "EDITH", "src"), { recursive: true });
  writeFileSync(join(directory, "EDITH", "src", "main.js"), "// installed");
  const source = readFileSync(new URL("../site/public/install.ps1", import.meta.url), "utf8");
  const local = source.replace("$site = 'https://agent.ascii.computer'", `$site = 'http://127.0.0.1:${listener.address().port}'`);
  assert.notEqual(local, source, "the site address was replaced");
  writeFileSync(join(directory, "install.ps1"), local);
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "EDITH_CHANNEL"));
  // Not spawnSync: the stand-in site above answers from this process.
  const { spawn } = await import("node:child_process");
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(directory, "install.ps1")],
    { env: { ...environment, EDITH_INSTALL_DIR: join(directory, "EDITH"), ...env }, windowsHide: true });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text) => { output += text; });
  await new Promise((done) => child.once("close", done));
  return output.replace(/\s+/g, " ");
}

test("install.ps1 run again updates: it asks for a channel only when one was given, and says what happened", windowsOnly, async (t) => {
  const failed = await runInstallPs1(t, 1);
  assert.match(failed, /Updating Wingman/);
  assert.match(failed, /STAND-IN RAN --dir \S+EDITH END/, "no --channel: the copy keeps the one it follows");
  assert.match(failed, /Nothing was changed\./);
  assert.doesNotMatch(failed, /Nothing was installed/);
  // Updated, then the installed copy's own setup is looked for (this stand-in has none).
  const updated = await runInstallPs1(t, 0, { EDITH_CHANNEL: "beta" });
  assert.match(updated, /STAND-IN RAN --dir \S+EDITH --channel beta END/);
  assert.match(updated, /Wingman is updated, but its setup did not finish/);
  const current = await runInstallPs1(t, 3);
  assert.match(current, /Wingman is installed, but its setup did not finish/);
});
