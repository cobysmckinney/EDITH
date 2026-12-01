// scripts/verify-install.js checks a copy the installer just made from the
// live release server (the Publish workflow runs it). These tests use a
// made-up install folder and stand-ins for the processes and the website.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const {
  sameCommit, readInstalledRelease, checkInstalledCommit, loadInstalledCopy, checkDesktopRuntime,
  staleSiteInstallers, main, LOAD_CHECK_MODULES, SITE_INSTALLERS,
} = await import("../scripts/verify-install.js");

const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "edith-verify-install-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

function installed(name, release, modules = {}) {
  const directory = join(scratch, name);
  mkdirSync(join(directory, "src"), { recursive: true });
  if (release !== undefined) writeFileSync(join(directory, "release.json"), typeof release === "string" ? release : JSON.stringify(release));
  for (const [file, source] of Object.entries(modules)) writeFileSync(join(directory, file), source);
  return directory;
}
const RELEASE = { version: "5.2.2", commit: "1a8d5f81e961", channel: "stable" };

test("the installed commit must be the published one, in short or full form", () => {
  assert.equal(sameCommit("1a8d5f81e961", "1a8d5f81e961"), true);
  assert.equal(sameCommit("1a8d5f81e961", "1a8d5f81e961aabbccddeeff00112233445566ff"), true);
  assert.equal(sameCommit("1A8D5F81E961", "1a8d5f8"), true);
  assert.equal(sameCommit("1a8d5f81e961", "55f2692e551c"), false);
  assert.equal(sameCommit("", ""), false, "two empty values are not a match");
  assert.equal(sameCommit("1a8d", "1a8d5f81e961"), false, "too short to identify a commit");
  assert.equal(sameCommit("not-a-commit", "not-a-commit"), false);

  assert.doesNotThrow(() => checkInstalledCommit(RELEASE, "1a8d5f81e961"));
  assert.throws(() => checkInstalledCommit(RELEASE, "55f2692e551c"), /installed commit 1a8d5f81e961, but 55f2692e551c was published/);
  assert.throws(() => checkInstalledCommit(RELEASE, ""), /--commit must be the published commit/);
});

test("a folder without a usable release.json was not installed", () => {
  assert.deepEqual(readInstalledRelease(installed("ok", RELEASE)), RELEASE);
  assert.throws(() => readInstalledRelease(installed("empty")), /no readable release\.json/);
  assert.throws(() => readInstalledRelease(installed("broken", "{not json")), /no readable release\.json/);
  assert.throws(() => readInstalledRelease(installed("partial", { version: "5.2.2" })), /does not name a version and commit/);
});

test("the load check imports the copy's own modules with an empty home folder", () => {
  const modules = Object.fromEntries(LOAD_CHECK_MODULES.map((file) => [file, "export const loaded = true;\n"]));
  const good = installed("loads", RELEASE, modules);
  assert.doesNotThrow(() => loadInstalledCopy(good));

  const bad = installed("fails", RELEASE, { ...modules, "src/tools.js": "import 'a-package-that-is-not-installed';\n" });
  assert.throws(() => loadInstalledCopy(bad), /does not load \(exit code 1\)[\s\S]*a-package-that-is-not-installed/);

  let seen;
  loadInstalledCopy(good, { run: (node, args, options) => { seen = { args, options }; return { status: 0, stdout: "loaded\n", stderr: "" }; } });
  assert.equal(seen.options.cwd, good);
  assert.notEqual(seen.options.env.USERPROFILE, process.env.USERPROFILE);
  assert.equal(seen.options.env.HOME, seen.options.env.USERPROFILE);
  for (const file of LOAD_CHECK_MODULES) assert.ok(seen.args.at(-1).includes(file.split("/").at(-1)), file);
  assert.throws(() => loadInstalledCopy(good, { run: () => ({ error: Object.assign(new Error("spawn"), { code: "ENOENT" }) }) }), /could not be started \(ENOENT\)/);
  assert.throws(() => loadInstalledCopy(good, { run: () => ({ status: 0, stdout: "", stderr: "" }) }), /does not load/, "exit 0 without the marker is not a pass");
});

test("the desktop check runs the installed copy's launcher and reports a runtime that does not start", () => {
  const directory = installed("desktop", RELEASE);
  let seen;
  const line = checkDesktopRuntime(directory, { run: (node, args) => { seen = args; return { status: 0, stdout: "Desktop runtime v44.4.5 starts: C:\\x\\electron.exe\n" }; } });
  assert.match(line, /^Desktop runtime v44\.4\.5 starts/);
  // The launcher's check mode, so an updated install checks its active release's runtime (#523).
  assert.equal(seen[0], join(directory, "src", "main.js"));
  assert.deepEqual(seen.slice(1), ["check", "--every-percent"]);
  assert.throws(() => checkDesktopRuntime(directory, { run: () => ({ status: 1, stdout: "" }) }), /desktop runtime does not start \(exit code 1\)/);
});

test("installers the site serves are compared with this checkout, ignoring line endings", async () => {
  const local = (name) => readFileSync(join(root, "site", "public", name), "utf8");
  const current = await staleSiteInstallers("https://site.example", { fetchText: async (url) => local(url.split("/").at(-1)).replace(/\r?\n/g, "\r\n") });
  assert.deepEqual(current, []);

  const fetched = [];
  const behind = await staleSiteInstallers("https://site.example/", { fetchText: async (url) => {
    fetched.push(url);
    if (url.endsWith("install.sh")) throw new Error("HTTP 404");
    return url.endsWith("install.mjs") ? "// an older installer\n" : local(url.split("/").at(-1));
  } });
  assert.deepEqual(fetched, SITE_INSTALLERS.map((name) => `https://site.example/${name}`));
  assert.deepEqual(behind, [
    { name: "install.mjs", reason: "differs from the released commit" },
    { name: "install.sh", reason: "could not be fetched (HTTP 404)" },
  ]);
});

test("the whole check passes, fails on the wrong commit, and only warns about a stale site", async (t) => {
  const directory = installed("whole", RELEASE);
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(String(line)));
  const steps = { loadInstalledCopy: () => {}, checkDesktopRuntime: () => "Desktop runtime v44.4.5 starts", staleSiteInstallers: async () => [{ name: "install.mjs", reason: "differs from the released commit" }] };

  await main(["--dir", directory, "--commit", "1a8d5f81e961", "--desktop", "--site", "https://site.example"], steps);
  assert.match(lines[0], /Wingman 5\.2\.2, commit 1a8d5f81e961, channel stable/);
  assert.ok(lines.some((line) => /Desktop runtime v44\.4\.5 starts/.test(line)));
  assert.ok(lines.some((line) => /[Ww]arning.*https:\/\/site\.example\/install\.mjs differs from the released commit/.test(line)));

  lines.length = 0;
  await main(["--dir", directory, "--commit", "1a8d5f81e961"], { ...steps, checkDesktopRuntime: () => { throw new Error("not asked for"); }, staleSiteInstallers: async () => { throw new Error("not asked for"); } });
  assert.equal(lines.length, 2);

  await assert.rejects(main(["--dir", directory, "--commit", "55f2692e551c"], steps), /was published/);
  await assert.rejects(main(["--dir", directory, "--commit", "1a8d5f81e961"], { ...steps, loadInstalledCopy: () => { throw new Error("The installed copy does not load (exit code 1)."); } }), /does not load/);
  await assert.rejects(main(["--commit", "1a8d5f81e961"], steps), /Usage/);
});

test("the Publish workflow installs from the live server on both platforms before recording the release", () => {
  const workflow = readFileSync(join(root, ".github", "workflows", "publish.yml"), "utf8").replace(/\r\n/g, "\n");
  const job = (name) => {
    const start = workflow.indexOf(`\n  ${name}:\n`);
    assert.ok(start > 0, `job ${name}`);
    const next = workflow.slice(start + 1).search(/\n  [a-z][a-z-]*:\n/);
    return workflow.slice(start, next < 0 ? undefined : start + 1 + next);
  };
  const publish = job("publish"), linux = job("verify-linux"), record = job("record");
  const order = ["Check the published manifest", "Install the published release from the live server", "Start the installed copy"].map((step) => publish.indexOf(step));
  assert.ok(order.every((index) => index > 0) && order[0] < order[1] && order[1] < order[2], "install and start follow the manifest check");
  for (const text of [publish, linux]) {
    assert.match(text, /node site\/public\/install\.mjs --dir "\$RUNNER_TEMP\/edith-verify" --channel "\$CHANNEL" --base "\$CONTENT_URL"/);
    assert.match(text, /node scripts\/verify-install\.js --dir "\$RUNNER_TEMP\/edith-verify" --commit/);
  }
  assert.match(publish, /verify-install\.js[^\n]*--desktop --site "\$SITE_URL"/);
  assert.match(linux, /runs-on: ubuntu-latest/);
  assert.doesNotMatch(publish, /gh release create/, "the release is recorded by its own job");
  assert.match(record, /needs: \[plan, publish, verify-linux\]/);
  // Or the channel already serves the commit (published by hand) and the run only records it.
  assert.match(record, /needs\.plan\.outputs\.publish == 'false'/);
  assert.match(record, /needs\.publish\.result == 'success' && needs\.verify-linux\.result == 'success'/);
  assert.match(record, /gh release create/);
  assert.match(record, /contents: write/);
  assert.doesNotMatch(publish, /contents: write/, "the job that holds the signing key no longer has write access to the repository");
});

// GitHub rejects the whole workflow file ("workflow file issue", no job runs)
// when a job-level env uses the runner context, which exists only in steps.
test("no workflow uses the runner context in a job-level env", () => {
  for (const name of ["ci.yml", "publish.yml"]) {
    const lines = readFileSync(join(root, ".github", "workflows", name), "utf8").split(/\r?\n/);
    let inJobEnv = false;
    for (const [index, line] of lines.entries()) {
      if (/^    env:\s*$/.test(line)) { inJobEnv = true; continue; }
      if (inJobEnv && !/^      \S/.test(line) && line.trim()) inJobEnv = false;
      if (inJobEnv) assert.doesNotMatch(line, /\$\{\{[^}]*\brunner\./, `${name}:${index + 1}`);
    }
  }
});
