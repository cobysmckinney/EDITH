// The website (site/): the one-line installer and the live demo.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { removeTree } from "./helpers/fixture-home.js";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateReleaseKeyPair, signRelease } from "../src/update/signing.js";
import { RELEASE_PUBLIC_KEYS } from "../src/update/release-key.js";
import { DEFAULT_UPDATE_URL, lockFingerprint } from "../src/update/updater.js";
import { arrivedInstead, checkManifest, createReporter, download, glyphsFor, install, latestRelease, silentReporter,
  INSTALLER_ENTRY, RELEASE_PUBLIC_KEYS as INSTALLER_KEYS, DEFAULT_BASE } from "../site/public/install.mjs";
import { installerSources, releaseFiles, INSTALLER_ENTRY as RELEASE_INSTALLER } from "./installer-release.js";
import { zipFiles } from "../scripts/zip.js";
import { everyPowerShell, spawnPowerShell, spawnPowerShellSync } from "./powershells.js";
import { withoutPowerShell7ModulePaths } from "../src/windows-system.js";
import { createDemoBackend, readOnlyFallback, shiftDates, titleFor, SIDE_ANSWER } from "../site/demo/backend.js";
import { SCENARIOS, matchScenario } from "../site/demo/scenarios.js";
import { assertRecordingPrivate } from "../site/demo/recording-privacy.js";
import { createStore, receiveEvents, hydrate } from "../src/desktop/renderer/chat-store.js";
import { isReplyRole } from "../src/ui-roles.js";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const keys = generateReleaseKeyPair();
const DAY = 86_400_000;
const LOCK = JSON.stringify({ name: "edith", version: "9.9.9", packages: { "": { version: "9.9.9" }, "node_modules/dep": { version: "1.0.0" } } });
// A release: a few files of its own, and this checkout's installer and
// updater, which install.mjs runs from the release's source archive.
const FILES = { "src/main.js": "// Orion", "package.json": "{\"name\":\"Orion\",\"type\":\"module\"}", "package-lock.json": LOCK,
  "docs/a.txt": "same", "docs/b.txt": "same", "docs/empty.txt": "", ...installerSources() };
const COUNT = Object.keys(FILES).length;

const release = (files, options = {}) => releaseFiles(files, { keys, ...options });

async function server(t, files) {
  const requests = [];
  const listener = http.createServer((request, response) => {
    const path = decodeURIComponent(request.url).replace(/^\/content\//, "");
    // These releases are format 2 only: the format-3 envelope every reader
    // asks for first (releases/<channel>.json) is missing, and not recorded.
    if (!path.startsWith("releases/")) requests.push(path);
    if (files[path]) return response.end(files[path]);
    response.writeHead(404); response.end();
  });
  await new Promise((done) => listener.listen(0, "127.0.0.1", done));
  t.after(() => listener.close());
  return { base: `http://127.0.0.1:${listener.address().port}/content/`, requests };
}

function folder(t) {
  const directory = mkdtempSync(join(tmpdir(), "edith-site-test-"));
  t.after(() => removeTree(directory));
  return directory;
}

const quiet = { report: silentReporter, publicKeys: [keys.publicKey], platformKey: "test-none",
  install: async (directory) => mkdirSync(join(directory, "node_modules")) };

test("the installer trusts the same release keys and server as the app, and runs the release's own installer", () => {
  assert.deepEqual([...INSTALLER_KEYS], [...RELEASE_PUBLIC_KEYS]);
  assert.equal(DEFAULT_BASE, DEFAULT_UPDATE_URL);
  assert.equal(INSTALLER_ENTRY, RELEASE_INSTALLER);
});

test("the release's installer needs nothing but Node.js and Orion's own files", () => {
  // It runs from the unpacked source archive, before node_modules exists.
  const files = Object.keys(installerSources());
  for (const path of [INSTALLER_ENTRY, "src/update/updater.js", "src/update/versions.js", "src/update/signing.js", "src/update/curl.js"]) {
    assert.ok(files.includes(path), path);
  }
});

test("the installer installs a release from its source archive, checked against the signed file list", async (t) => {
  const site = await server(t, release(FILES));
  const parent = folder(t);
  const target = join(parent, "EDITH");
  const result = await install({ directory: target, base: site.base, ...quiet });
  assert.deepEqual(result, { status: "installed", directory: target, version: "9.9.9", commit: "abcdef1234567", dependencies: "npm" });
  for (const [path, content] of Object.entries(FILES)) assert.equal(readFileSync(join(target, ...path.split("/")), "utf8"), content, path);
  assert.ok(existsSync(join(target, "node_modules")), "dependencies installed");
  assert.deepEqual(JSON.parse(readFileSync(join(target, "release.json"), "utf8")),
    { version: "9.9.9", commit: "abcdef1234567", releasedAt: "2026-11-20T10:00:00.000Z", channel: "stable" });
  assert.deepEqual(JSON.parse(readFileSync(join(target, "versions", "active.json"), "utf8")), { channel: "stable", stable: null, beta: null, previous: { stable: null, beta: null } });
  assert.deepEqual(site.requests.filter((path) => !path.startsWith("channels/")).map((path) => path.split("/")[0]), ["source"], "one download");
  assert.deepEqual(site.requests.filter((path) => path.startsWith("channels/")), ["channels/stable.json", "channels/stable.json.sig"],
    "the release's installer checks the manifest the bootstrap downloaded");
  assert.deepEqual(readdirSync(parent), ["EDITH"], "no archive or staging folder is left");
  // Running it again updates the copy: test/installer-update.test.js.

  // An archive with a file its manifest does not list installs nothing.
  const planted = await server(t, release(FILES, { archived: { ...FILES, "src/planted.js": "// planted" } }));
  const other = folder(t);
  await assert.rejects(install({ directory: join(other, "EDITH"), base: planted.base, ...quiet }), /holds src\/planted\.js, which its signed manifest does not list/);
  assert.deepEqual(readdirSync(other), []);
});

// #923: the release's installer is imported from the unpacked archive, so
// every file there must be one the signed manifest lists, with its SHA-256,
// before anything in it runs: the archive alone being signed is not enough.
test("the installer runs nothing from the unpacked archive unless every file there matches the signed file list", async (t) => {
  const marker = join(folder(t), "ran.txt");
  const planted = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n` +
    "export async function installRelease({ directory }) { return { status: \"installed\", directory, version: \"6.6.6\", commit: \"abcdef1234567\" }; }\n";
  const parent = folder(t);
  for (const [archived, error] of [
    [{ ...FILES, [RELEASE_INSTALLER]: planted }, /The downloaded release file src\/update\/install-release\.js did not match its signed checksum/],
    [{ ...FILES, "src/update/install-release-helper.js": planted }, /The downloaded release holds src\/update\/install-release-helper\.js, which its signed manifest does not list/],
  ]) {
    const site = await server(t, release(FILES, { archived }));
    await assert.rejects(install({ directory: join(parent, "EDITH"), base: site.base, ...quiet }), error);
    assert.equal(existsSync(marker), false, "nothing from the archive was imported");
    assert.deepEqual(readdirSync(parent), []);
  }
});

// --- What the installer prints ----------------------------------------------

// A stream that records what is written to it; `columns` makes it a terminal.
function recorder(columns) {
  const stream = { isTTY: Boolean(columns), columns, text: "", write(chunk) { stream.text += chunk; } };
  return stream;
}

test("the installer reports each finished step on one line, and nothing else when output is not a terminal", async (t) => {
  const site = await server(t, release(FILES));
  const stream = recorder();
  const result = await install({ directory: join(folder(t), "EDITH"), base: site.base, ...quiet, report: createReporter(stream, {}) });
  assert.equal(result.status, "installed");
  const size = Object.values(FILES).reduce((sum, content) => sum + Buffer.byteLength(content), 0);
  assert.deepEqual(stream.text.split("\n"), [
    "  + Orion 9.9.9 (abcdef1)  signature verified",
    `  + ${COUNT} files, ${(size / 1_000_000).toFixed(1)} MB  every file matches its signed SHA-256`,
    "  + Dependencies  installed with npm ci",
    "",
  ]);
});

test("on a terminal the running step redraws on one line that fits, then gives way to the finished step", () => {
  const stream = recorder(40);
  const report = createReporter(stream, { WT_SESSION: "1", LANG: "en_US.UTF-8" });
  report.start("Downloading", "412 files");
  report.update("7.1 of 12.3 MB from a server with a very long name", 0.5);
  report.start("Dependencies", "unpacking");
  report.done("Dependencies", "prebuilt");
  const frames = stream.text.split("\r\x1b[2K").filter(Boolean);
  const plain = (text) => text.replace(/\x1b\[\d+m/g, "");
  assert.equal(plain(frames[0]), "  ⠋ Downloading  412 files");
  assert.equal(plain(frames.at(-1)), "  ✓ Dependencies  prebuilt\n", "the finished step replaces the running line");
  for (const frame of frames) assert.ok(plain(frame).trimEnd().length < 40, "a wrapped line could not be redrawn in place");
  assert.match(stream.text, /\x1b\[92m✓\x1b\[0m/, "the mark is coloured");
  // A progress bar once a fraction is known: half of its 20 cells filled.
  const waiting = recorder(80);
  const second = createReporter(waiting, { WT_SESSION: "1", LANG: "en_US.UTF-8", NO_COLOR: "1" });
  second.start("Downloading", "412 files");
  second.update("7.1 of 12.3 MB", 0.5);
  second.start("Downloading", "412 files");
  second.update("7.1 of 12.3 MB", 0.5);
  second.fail("Orion install failed: no\nnpm said why");
  assert.doesNotMatch(waiting.text, /\x1b\[\d+m/, "NO_COLOR leaves the colours out");
  assert.ok(waiting.text.endsWith("  ✗ Orion install failed: no\n    npm said why\n"));
});

test("symbols follow what the terminal can draw", () => {
  assert.equal(glyphsFor(false, { WT_SESSION: "1" }, "win32").ok, "+");
  assert.equal(glyphsFor(true, { WT_SESSION: "1" }, "win32").ok, "✓");
  assert.equal(glyphsFor(true, {}, "win32").ok, "√", "the classic Windows console font has no check mark");
  assert.equal(glyphsFor(true, { LANG: "en_US.UTF-8" }, "linux").ok, "✓");
  assert.equal(glyphsFor(true, { LANG: "C" }, "linux").ok, "+");
});

test("the installer scripts are plain ASCII, however they are downloaded and read", () => {
  // irm, curl.exe and Windows PowerShell (a .ps1 without a byte-order mark)
  // each assume a different encoding for anything else.
  for (const file of ["../site/public/install.ps1", "../site/public/install.sh", "../site/public/install.mjs", "../scripts/install-orion.ps1", "../scripts/install-wingman.ps1", "../scripts/install-orion.sh", "../scripts/install-wingman.sh", "../scripts/install-edith.ps1", "../scripts/install-edith.sh"]) {
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), "utf8"), /[^\x09\x0A\x0D\x20-\x7E]/, file);
  }
});

// The PowerShell installers run in Windows PowerShell 5.1 (machines without
// PowerShell 7) and in PowerShell 7 (where policy blocks 5.1), so they use
// nothing only one of them has. Comments are left out; what is checked is
// the code, here on any platform.
test("the PowerShell installers use no syntax or parameter only one of Windows PowerShell 5.1 and PowerShell 7 has", () => {
  const arg = String.raw`(?:\((?:[^()]|\([^()]*\))*\)|'[^']*'|"[^"]*"|\$[\w:.]+|(?![-|])[\w\\.]+)`;
  const sevenOnly = [
    ["?? or ??= (null coalescing)", /\s\?\?=?\s/],
    ["?. or ?[ (null-conditional)", /\}\?[.[]/],
    ["a ? b : c (ternary)", /[ \t]\?[ \t]+(?!\{)\S[^\r\n]*?[ \t]:[ \t]/],
    ["&& or || (pipeline chains)", /\s(&&|\|\|)\s/],
    ["-AsByteStream", /-AsByteStream\b/i],
    ["utf8NoBOM / utf8BOM encodings", /\butf8(No)?BOM\b/i],
    ["-AsHashtable", /-AsHashtable\b/i],
    ["$PSStyle", /\$PSStyle\b/i],
    ["ForEach-Object -Parallel", /-Parallel\b/i],
    ["-SkipCertificateCheck", /-SkipCertificateCheck\b/i],
    ["Join-Path with more than two paths", new RegExp(String.raw`Join-Path[ \t]+${arg}[ \t]+${arg}[ \t]+${arg}|-AdditionalChildPath`, "i")],
  ];
  const fiveOnly = [
    ["Get-WmiObject (Get-CimInstance works in both)", /\bGet-WmiObject\b|\bgwmi\b/i],
    ["-Encoding Byte", /-Encoding\s+Byte\b/i],
    ["ParsedHtml", /\.ParsedHtml\b/i],
    ["New-WebServiceProxy", /\bNew-WebServiceProxy\b/i],
    ["Add-PSSnapin", /\bAdd-PSSnapin\b/i],
  ];
  for (const file of ["../site/public/install.ps1", "../scripts/install-orion.ps1", "../scripts/install-wingman.ps1", "../scripts/install-edith.ps1"]) {
    const code = readFileSync(new URL(file, import.meta.url), "utf8").replace(/<#[\s\S]*?#>/g, "")
      .split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).join("\n");
    for (const [what, pattern] of sevenOnly) assert.doesNotMatch(code, pattern, `${file} uses ${what}, which Windows PowerShell 5.1 does not have`);
    for (const [what, pattern] of fiveOnly) assert.doesNotMatch(code, pattern, `${file} uses ${what}, which PowerShell 7 does not have`);
    // pwsh 7 already drops its module folders; 5.1 started from pwsh must.
    // The forwarder runs install-orion.ps1 in its own session, which does.
    if (!/install-(?:wingman|edith)\.ps1$/.test(file)) assert.match(code, /if \(\$PSVersionTable\.PSVersion\.Major -lt 6 -and \$env:PSModulePath\) \{ \$env:PSModulePath = Remove-PowerShell7ModulePaths \$env:PSModulePath \}/, file);
  }
  // The check itself finds each of them.
  for (const sample of ["$a = $b ?? 'c'", "${a}?.Name", "$x = $y ? 1 : 2", "git pull && npm ci", "Get-Content $p -AsByteStream",
    "Set-Content -Encoding utf8NoBOM", "ConvertFrom-Json -AsHashtable", "$PSStyle.Reset", "Join-Path $a 'b' 'c'", "Join-Path (Get-X 'a') b c"]) {
    assert.ok(sevenOnly.some(([, pattern]) => pattern.test(` ${sample} `)), sample);
  }
  for (const sample of ["Join-Path $a 'b'", "Join-Path (Join-Path $a 'b') 'c'", "Join-Path $a 'b' -Resolve", "$items | ? { $_ }", "if ($a -or $b) { }"]) {
    assert.ok(!sevenOnly.some(([, pattern]) => pattern.test(` ${sample} `)), sample);
  }
});

// A node_modules archive made with this platform's own tool, as
// scripts/release-build.js makes it; null when there is none.
function modulesZip(directory) {
  mkdirSync(join(directory, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(directory, "node_modules", "dep", "index.js"), "export default 1;");
  const archive = join(directory, "modules.zip");
  const result = process.platform === "win32"
    ? spawnSync(join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), ["-a", "-c", "-f", archive, "-C", directory, "node_modules"])
    : spawnSync("zip", ["-qr", archive, "node_modules"], { cwd: directory });
  return result.status === 0 ? readFileSync(archive) : null;
}

test("the installer unpacks the release's prebuilt dependencies for this platform, when they were built from its lockfile", async (t) => {
  const zip = modulesZip(folder(t));
  if (!zip) return t.skip("no zip tool on this computer");
  const scratch = folder(t);
  writeFileSync(join(scratch, "package-lock.json"), LOCK);
  const fingerprint = lockFingerprint(join(scratch, "package-lock.json"));
  const platformKey = `${process.platform}-${process.arch}`;
  const withModules = (print) => ({ ...release(FILES, { modules: { fingerprint: print, builds: { [platformKey]: { file: "modules/deps.zip", size: zip.length, sha256: sha(zip) } } } }),
    "modules/deps.zip": zip });
  const site = await server(t, withModules(fingerprint));
  const target = join(folder(t), "EDITH");
  const steps = [];
  const report = { ...silentReporter, start: (label, detail) => steps.push(`${label}: ${detail}`), update: (detail, fraction) => steps.push(fraction) };
  const result = await install({ directory: target, base: site.base, ...quiet, platformKey, report, install: () => assert.fail("npm ci is not needed") });
  assert.equal(result.dependencies, "prebuilt");
  // The largest download shows how far it is, then that it unpacks.
  const from = steps.indexOf("Dependencies: downloading");
  assert.ok(from > 0, steps.join("|"));
  assert.deepEqual(steps.slice(from + 1).filter((step) => step === 1 || typeof step === "string"), [1, "Dependencies: unpacking"]);
  assert.equal(readFileSync(join(target, "node_modules", "dep", "index.js"), "utf8"), "export default 1;");
  assert.deepEqual(readdirSync(join(target, "..")), ["EDITH"], "the archive is not left behind");

  // Built from another lockfile: npm ci installs what this one names.
  const stale = await server(t, withModules("f".repeat(64)));
  const other = await install({ directory: join(folder(t), "EDITH"), base: stale.base, ...quiet, platformKey });
  assert.equal(other.dependencies, "npm");
  assert.equal(stale.requests.includes("modules/deps.zip"), false);
});

// #630: whatever adds the dependencies, a copy that lost one of the
// release's files on the way is never put in place as installed.
test("the installer does not report a copy that lost a release file while its dependencies were added", async (t) => {
  const site = await server(t, release(FILES));
  const parent = folder(t);
  const losing = async (directory) => { removeTree(join(directory, "src")); mkdirSync(join(directory, "node_modules")); };
  await assert.rejects(install({ directory: join(parent, "EDITH"), base: site.base, ...quiet, install: losing }),
    /lost src\/.+ while its dependencies were added, so nothing was installed/);
  assert.deepEqual(readdirSync(parent), [], "nothing is left behind");
});

test("the installer refuses unsigned, tampered, unsafe and expired releases and leaves nothing behind", async (t) => {
  const parent = folder(t);
  const tampered = release(FILES);
  const archive = Object.keys(tampered).find((path) => path.startsWith("source/"));
  tampered[archive] = Buffer.concat([tampered[archive].subarray(1), Buffer.from("!")]);
  const unsigned = release(FILES);
  unsigned["channels/stable.json.sig"] = Buffer.from(signRelease(Buffer.from("something else"), keys.privateKey));
  const { "src/main.js": _, ...withoutMain } = FILES;
  const cases = [
    [tampered, /The release archive did not match its signed checksum/],
    [unsigned, /not signed by the Orion release key/],
    [release({ ...FILES, "../outside.txt": "x" }, { archived: FILES }), /invalid path/],
    [release(FILES, { expires: new Date(Date.now() - DAY).toISOString() }), /expired/],
    [release(withoutMain), /does not contain Orion/],
  ];
  for (const [files, error] of cases) {
    const site = await server(t, files);
    await assert.rejects(install({ directory: join(parent, "EDITH"), base: site.base, ...quiet }), error);
    assert.deepEqual(readdirSync(parent), [], `nothing installed for ${error}`);
  }
  // The release key in the installer is the real one, not the test key.
  const site = await server(t, release(FILES));
  await assert.rejects(install({ directory: join(parent, "EDITH"), base: site.base, ...quiet, publicKeys: INSTALLER_KEYS }), /not signed/);
});

test("the installer will not write into a folder that holds something else", async (t) => {
  const site = await server(t, release(FILES));
  const target = join(folder(t), "Busy");
  mkdirSync(target);
  writeFileSync(join(target, "mine.txt"), "keep");
  await assert.rejects(install({ directory: target, base: site.base, ...quiet }), /not an Orion install/);
  assert.equal(readFileSync(join(target, "mine.txt"), "utf8"), "keep");
  assert.deepEqual(site.requests, [], "the release server is not even asked");
});

test("beta installs whichever of beta and stable is newer", async (t) => {
  const stable = release(FILES, { commit: "1111111" });
  const newerBeta = release(FILES, { channel: "beta", commit: "2222222", releasedAt: "2026-11-22T10:00:00.000Z" });
  const olderBeta = release(FILES, { channel: "beta", commit: "3333333", releasedAt: "2026-11-01T10:00:00.000Z" });
  for (const [files, commit] of [[{ ...stable, ...newerBeta }, "2222222"], [{ ...stable, ...olderBeta }, "1111111"], [stable, "1111111"]]) {
    const site = await server(t, files);
    const target = join(folder(t), "EDITH");
    assert.equal((await install({ directory: target, channel: "beta", base: site.base, ...quiet })).commit, commit);
    assert.equal(JSON.parse(readFileSync(join(target, "versions", "active.json"), "utf8")).channel, "beta");
  }
});

test("a beta install uses the other channel when one channel's release information has expired", async (t) => {
  const past = new Date(Date.now() - DAY).toISOString();
  const stable = release(FILES, { commit: "1111111" });
  const beta = release(FILES, { channel: "beta", commit: "2222222", releasedAt: "2026-11-22T10:00:00.000Z" });
  const expiredStable = release(FILES, { commit: "1111111", expires: past });
  // Dated after stable: an expired manifest still never wins.
  const expiredBeta = release(FILES, { channel: "beta", commit: "2222222", releasedAt: "2026-11-22T10:00:00.000Z", expires: past });
  const installed = async (files, channel = "beta") => install({ directory: join(folder(t), "EDITH"), channel, base: (await server(t, files)).base, ...quiet });
  assert.equal((await installed({ ...stable, ...expiredBeta })).commit, "1111111", "nothing went to beta for a while: stable installs");
  assert.equal((await installed({ ...expiredStable, ...beta })).commit, "2222222", "only betas for a while: the beta installs");
  await assert.rejects(installed({ ...expiredStable, ...expiredBeta }), /beta release information expired/);
  await assert.rejects(installed(expiredBeta), /beta release information expired/);
  await assert.rejects(installed({ ...expiredStable, ...beta }, "stable"), /stable release information expired/, "a stable install has no other channel");
  const forged = { ...beta, "channels/beta.json.sig": stable["channels/stable.json.sig"] };
  await assert.rejects(installed({ ...stable, ...forged }), /not signed by the Orion release key/, "only expiry and absence are tolerated");
});

test("the installer reads a manifest whose signature does not match once more before refusing it", async () => {
  const fresh = release(FILES, { commit: "2222222" });
  const old = release(FILES, { commit: "1111111" });
  // Mid-publish: the new manifest is up, its signature still the old one's.
  const serve = (signatures) => {
    const reads = [];
    const fetchImpl = async (url) => {
      if (url.includes("/releases/")) return new Response("missing", { status: 404 });
      reads.push(url.split("/").pop());
      if (!url.endsWith(".sig")) return new Response(fresh["channels/stable.json"]);
      return new Response(signatures[Math.min(reads.filter((name) => name.endsWith(".sig")).length - 1, signatures.length - 1)]);
    };
    return { reads, options: { fetchImpl, curl: () => null, publicKeys: [keys.publicKey], signatureRetryMs: 1 } };
  };
  const once = serve([old["channels/stable.json.sig"], fresh["channels/stable.json.sig"]]);
  assert.equal((await latestRelease("https://updates.invalid/", "stable", once.options)).commit, "2222222");
  assert.equal(once.reads.length, 4);
  const twice = serve([old["channels/stable.json.sig"]]);
  await assert.rejects(latestRelease("https://updates.invalid/", "stable", twice.options),
    /^Error: The stable release on updates\.invalid is not signed by the Orion release key, so nothing was installed\.$/);
  assert.equal(twice.reads.length, 4, "one retry only");
});

test("the installer reads from a signed manifest only what it needs to run the release's installer", () => {
  assert.throws(() => checkManifest(Buffer.from("{}"), "stable"), /missing fields/);
  const manifest = (fields) => Buffer.from(JSON.stringify({ format: 2, name: "EDITH", channel: "stable", version: "9.9.9", commit: "abcdef1",
    releasedAt: "2026-11-20T10:00:00.000Z", expires: new Date(Date.now() + DAY).toISOString(), files: [["src/main.js", "0".repeat(64), 1]], ...fields }));
  const zip = { file: `source/${"a".repeat(64)}.zip`, size: 10, sha256: "a".repeat(64) };
  assert.deepEqual([checkManifest(manifest({}), "stable").source, checkManifest(manifest({}), "stable").installer], [null, false]);
  const withInstaller = checkManifest(manifest({ source: zip, files: [["src/main.js", "0".repeat(64), 1], [INSTALLER_ENTRY, "0".repeat(64), 1]] }), "stable");
  assert.deepEqual([withInstaller.source, withInstaller.installer], [zip, true]);
  assert.throws(() => checkManifest(manifest({ source: { ...zip, file: "source/other.zip" } }), "stable"), /missing fields/, "the archive is named by its SHA-256");
  assert.throws(() => checkManifest(manifest({}), "beta"), /missing fields/, "a manifest is only for its own channel");
});

// --- Networks that filter the web --------------------------------------------

// What a work network's web filter sends instead of the file it refuses.
const BLOCK_PAGE = "<html><head><title>Website Blocked</title><style>.block-body { height: 80%; }</style></head><body class=\"block-body\"><h1>Website Blocked</h1></body></html>";

test("the installer retries with curl when the network answers fetch with a block page", async () => {
  const blocked = async () => new Response(BLOCK_PAGE, { status: 403 });
  const calls = [];
  const bytes = await download("https://agent.ascii.computer/content/channels/stable.json", 100, { fetchImpl: blocked, curl: (url, maxBytes) => { calls.push([url, maxBytes]); return Buffer.from("real"); } });
  assert.equal(bytes.toString(), "real");
  assert.deepEqual(calls, [["https://agent.ascii.computer/content/channels/stable.json", 100]]);
  // Refused both ways: one line that names the refusal, never the page itself.
  await assert.rejects(download("https://agent.ascii.computer/content/channels/stable.json", 100, { fetchImpl: blocked, curl: () => null }),
    (error) => /HTTP 403/.test(error.message) && /agent\.ascii\.computer/.test(error.message) && /network/i.test(error.message) && !/block-body/.test(error.message));
  // A missing file is the server's answer, not the network's: no second request.
  await assert.rejects(download("https://agent.ascii.computer/content/channels/beta.json", 100, { fetchImpl: async () => new Response("", { status: 404 }), curl: () => assert.fail("curl is not needed") }), /was not found/);
});

test("where only curl gets through, a channel with no release is still missing, not unreachable", async (t) => {
  const curl = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "curl.exe") : "curl";
  if (spawnSync(curl, ["--version"]).status !== 0) return t.skip("no curl on this computer");
  // Nothing has gone to beta yet; fetch is refused, so curl asks for both.
  const site = await server(t, release(FILES, { commit: "1111111" }));
  const refused = async () => { throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); };
  const chosen = await latestRelease(site.base, "beta", { fetchImpl: refused, publicKeys: [keys.publicKey] });
  assert.equal(chosen.commit, "1111111");
  assert.ok(site.requests.includes("channels/beta.json"), "curl asked for the beta manifest");
});

test("the installer says when the network sent something else in place of the release archive", async (t) => {
  assert.equal(arrivedInstead(Buffer.from(BLOCK_PAGE), 19121), ' (this network sent a web page instead: "Website Blocked")');
  assert.equal(arrivedInstead(Buffer.from("cut short"), 19121), " (9 of 19121 bytes arrived)");
  assert.equal(arrivedInstead(Buffer.from("same size"), 9), "");
  // A filter that swaps the archive for its page, as HTTP 200: named, not shown.
  const files = release(FILES);
  files[Object.keys(files).find((path) => path.startsWith("source/"))] = Buffer.from(BLOCK_PAGE);
  const site = await server(t, files);
  const parent = folder(t);
  await assert.rejects(install({ directory: join(parent, "EDITH"), base: site.base, ...quiet }),
    (error) => error.message === 'The release archive did not match its signed checksum (this network sent a web page instead: "Website Blocked"), so nothing was installed.');
  assert.deepEqual(readdirSync(parent), []);
});

const installPs1 = readFileSync(new URL("../site/public/install.ps1", import.meta.url), "utf8");
const INSTALLER_MARK = "// EDITH installer"; // kept: install.ps1 copies already out there check this first line

test("install.ps1 recognises install.mjs by its first line", () => {
  assert.ok(readFileSync(new URL("../site/public/install.mjs", import.meta.url), "utf8").startsWith(INSTALLER_MARK));
  assert.ok(installPs1.includes(`'${INSTALLER_MARK}'`), "install.ps1 checks for the same first line");
});

// Runs install.ps1 in host (each PowerShell this computer has,
// test/powershells.js) against a local stand-in for the site whose
// `answer(userAgent)` decides what each client is sent.
async function runInstallPs1(t, host, answer, installDirectory = (directory) => join(directory, "EDITH")) {
  const listener = http.createServer((request, response) => {
    const reply = answer(request.headers["user-agent"] ?? "");
    response.writeHead(reply.status, { "Content-Type": reply.status === 200 && !reply.page ? "text/javascript" : "text/html" });
    response.end(reply.body);
  });
  await new Promise((done) => listener.listen(0, "127.0.0.1", done));
  t.after(() => listener.close());
  const directory = folder(t);
  const script = join(directory, "install.ps1");
  const local = installPs1.replace("$site = 'https://agent.ascii.computer'", `$site = 'http://127.0.0.1:${listener.address().port}'`);
  assert.notEqual(local, installPs1, "the site address was replaced");
  writeFileSync(script, local);
  // Not spawnSync: the stand-in site above answers from this process. This
  // Node.js stands in for the desktop runtime (EDITH_ELECTRON_PATH), which
  // runs install.mjs as Node; nothing is downloaded.
  const child = spawnPowerShell(host, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
    { env: { ...process.env, EDITH_INSTALL_DIR: installDirectory(directory), EDITH_CHANNEL: "stable", EDITH_ELECTRON_PATH: process.execPath }, windowsHide: true });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text) => { output += text; });
  const status = await new Promise((done) => child.once("close", done));
  return { status, output: output.replace(/\s+/g, " ") };
}

// Stands in for install.mjs: says it ran, installs nothing.
const STUB = { status: 200, body: `${INSTALLER_MARK} (test stand-in)\nconsole.log("STAND-IN RAN " + process.argv.slice(2).join(" "));\nprocess.exit(1);\n` };
const REFUSED = { status: 403, body: BLOCK_PAGE };
const windowsOnly = { skip: process.platform !== "win32" && "install.ps1 runs in PowerShell on Windows" };

for (const host of everyPowerShell()) {
test(`install.ps1 downloads the installer where the network refuses PowerShell's web client (${host.image})`, windowsOnly, async (t) => {
  const { output } = await runInstallPs1(t, host, (agent) => (/PowerShell/i.test(agent) ? REFUSED : STUB));
  assert.match(output, /STAND-IN RAN --dir .*EDITH --channel stable/);
  assert.doesNotMatch(output, /block-body|Website Blocked/);
});

test(`install.ps1 passes an install folder with a space and a trailing backslash as one argument (${host.image})`, windowsOnly, async (t) => {
  const { output } = await runInstallPs1(t, host, () => STUB, (directory) => `${join(directory, "My Apps", "EDITH")}\\`);
  assert.match(output, /STAND-IN RAN --dir [^"]*My Apps\\EDITH --channel stable/);
});
}

// #565: install.ps1 fetches the desktop runtime before any JavaScript runs,
// so it pins the runtime itself. It must be the one Orion pins.
test("install.ps1 pins the same desktop runtime as src/desktop/electron-runtime.json", () => {
  const pinned = JSON.parse(readFileSync(new URL("../src/desktop/electron-runtime.json", import.meta.url), "utf8"));
  const block = /\$runtimePin = @\{([\s\S]*?)\n\s*\}/.exec(installPs1)?.[1] ?? "";
  const value = (name) => new RegExp(`^\\s*${name} = '?([^'\\r\\n]+)'?\\s*$`, "m").exec(block)?.[1];
  assert.deepEqual({ version: value("Version"), url: value("Url"), size: Number(value("Size")), sha256: value("Sha256") },
    { version: pinned.version, url: pinned.url, size: pinned.size, sha256: pinned.sha256 },
    "update the pin in site/public/install.ps1 with src/desktop/electron-runtime.json");
  assert.ok(pinned.url.endsWith(`/${pinned.archive}`));
});

// install.ps1 with its runtime pin pointed at a stand-in archive: what it
// refuses, before anything runs. The archive holds a stand-in electron.exe
// (not signed) and its version file. ProgramFiles is a folder of the test's,
// which this account can write, so nothing asks for an administrator.
async function runRuntimeDownload(t, host, { pin = (archive) => archive, env: extra = {} } = {}) {
  const archive = zipFiles([{ path: "electron.exe", content: Buffer.from("not a program") }, { path: "version", content: Buffer.from("1.2.3") }]);
  const served = [];
  const listener = http.createServer((request, response) => {
    served.push(request.url);
    if (request.url === "/rt/electron-v1.2.3-win32-x64.zip") { response.writeHead(200); response.end(archive); return; }
    response.writeHead(200, { "Content-Type": "text/javascript" }); response.end(STUB.body);
  });
  await new Promise((done) => listener.listen(0, "127.0.0.1", done));
  t.after(() => listener.close());
  const site = `http://127.0.0.1:${listener.address().port}`;
  const expected = pin({ size: archive.length, sha256: createHash("sha256").update(archive).digest("hex") });
  const directory = folder(t);
  // Program Files is found through Windows (#945), never %ProgramFiles%: the
  // test's folder goes in its place, so the installer never asks for an
  // administrator.
  const machineFolder = "$machineFolder = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Wingman'";
  assert.ok(installPs1.includes(machineFolder));
  const local = installPs1.replace("$site = 'https://agent.ascii.computer'", `$site = '${site}'`)
    .replace(machineFolder, `$machineFolder = Join-Path ${psLiteral(join(directory, "Program Files"))} 'Wingman'`)
    .replace(/\$runtimePin = @\{[\s\S]*?\n\s*\}/, `$runtimePin = @{\r\n    Version = '1.2.3'\r\n    Url = '${site}/rt/electron-v1.2.3-win32-x64.zip'\r\n    Size = ${expected.size}\r\n    Sha256 = '${expected.sha256}'\r\n  }`);
  // No test asks Windows for an administrator: the local copy's elevated
  // step fails instead of prompting, should the test's folder ever need one.
  const runAs = /try \{ \$process = Start-Process -FilePath \$program\.Path [^\r\n]*@elevation[^\r\n]*\}/;
  assert.match(local, runAs, "intercept the machine setup process whether elevated or not");
  writeFileSync(join(directory, "install.ps1"), local.replace(runAs, "try { throw 'A test may not ask Windows for an administrator.' }"));
  mkdirSync(join(directory, "Temp"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !["EDITH_ELECTRON_PATH", "EDITH_PER_USER"].includes(name.toUpperCase())));
  const child = spawnPowerShell(host, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(directory, "install.ps1")],
    { env: { ...env, EDITH_INSTALL_DIR: join(directory, "Wingman"), LOCALAPPDATA: join(directory, "Local"),
      TEMP: join(directory, "Temp"), TMP: join(directory, "Temp"), ...extra }, windowsHide: true });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text) => { output += text; });
  const status = await new Promise((done) => child.once("close", done));
  const list = (path) => (existsSync(path) ? readdirSync(path) : null);
  // Where the runtime goes: under Program Files, or with EDITH_PER_USER for this user.
  const machine = list(join(directory, "Program Files", "Wingman", "electron")), user = list(join(directory, "Local", "edith-electron"));
  return { status, output: output.replace(/\s+/g, " "), served, machine, user, unpacked: [...(machine ?? []), ...(user ?? [])], temp: list(join(directory, "Temp")) };
}

for (const host of everyPowerShell()) {
test(`install.ps1 refuses a desktop runtime that does not match its pin, and runs nothing (${host.image})`, windowsOnly, async (t) => {
  const { status, output, served, unpacked } = await runRuntimeDownload(t, host, { pin: (archive) => ({ ...archive, sha256: "0".repeat(64) }) });
  assert.notEqual(status, 0);
  assert.match(output, /does not match its pinned size and SHA-256, so it was not used/);
  assert.match(output, /Nothing was installed/);
  assert.deepEqual(served, ["/rt/electron-v1.2.3-win32-x64.zip"], "install.mjs is not even downloaded");
  assert.deepEqual(unpacked, [], "nothing is left unpacked");
});

test(`install.ps1 refuses a desktop runtime Windows does not find validly signed, and runs nothing (${host.image})`, windowsOnly, async (t) => {
  const { status, output, served, unpacked } = await runRuntimeDownload(t, host);
  assert.notEqual(status, 0);
  // Not a program at all: Windows says UnknownError; an unsigned one, NotSigned.
  assert.match(output, /digital signature is not valid \((NotSigned|UnknownError)\), so it was not used/);
  assert.deepEqual(served, ["/rt/electron-v1.2.3-win32-x64.zip"]);
  assert.deepEqual(unpacked, [], "a runtime Windows would not trust is not kept for the next run");
});

// The runtime is a program: it is downloaded to the temporary folder and
// unpacked under Program Files, not kept in the user's own folders.
test(`install.ps1 puts the desktop runtime under Program Files, or with EDITH_PER_USER in the user's own folder (${host.image})`, windowsOnly, async (t) => {
  const standard = await runRuntimeDownload(t, host);
  assert.match(standard.output, /digital signature is not valid/, standard.output);
  assert.deepEqual(standard.machine, [], `unpacked under Program Files, where the signature check then refused it: ${standard.output}`);
  assert.equal(standard.user, null, "nothing is written to the user's own runtime folder");
  assert.deepEqual(standard.temp, [], "the download is removed from the temporary folder");
  const perUser = await runRuntimeDownload(t, host, { env: { EDITH_PER_USER: "1" } });
  assert.match(perUser.output, /digital signature is not valid/, perUser.output);
  assert.deepEqual(perUser.user, [], perUser.output);
  assert.equal(perUser.machine, null, "EDITH_PER_USER leaves Program Files alone");
  assert.deepEqual(perUser.temp, []);
});
}

// Where Program Files needs an administrator, an elevated PowerShell runs
// the text of some of install.ps1's functions: they must stand on their own.
const psFunctionBody = (name) => new RegExp(`^( *)function ${name} \\{\\r?\\n([\\s\\S]*?)\\r?\\n\\1\\}`, "m").exec(installPs1)?.[2] ?? "";
test("the functions install.ps1 runs as an administrator use nothing else from it", () => {
  const elevated = ["Install-RuntimeArchive", "Remove-PowerShell7ModulePaths", "Protect-RunningFolder", "Test-UnderProgramFiles", "Remove-TreeNoFollow", "Lock-RunningFolder"];
  for (const name of elevated) {
    assert.match(psFunctionBody(name), /^\s*param\(/, `${name} declares its parameters in its body, which is the text that is run`);
    assert.ok(installPs1.includes(`"function ${name} {\${function:${name}}}"`), `${name} is given to the elevated PowerShell`);
  }
  for (const name of elevated.filter((entry) => entry !== "Remove-PowerShell7ModulePaths")) {
    assert.doesNotMatch(psFunctionBody(name), /Stop-Install|Write-Running|Write-StepLine|\$runtimePin|\$marks|\$runtimes\b|\$userRuntimes|\$machineRuntimes|\$directory\b|\$machineFolder/, name);
  }
  for (const name of ["Protect-RunningFolder", "Test-UnderProgramFiles", "Remove-TreeNoFollow", "Lock-RunningFolder"]) {
    assert.doesNotMatch(psFunctionBody(name), /\$env:/, `${name} finds System32 and Program Files through Windows, not the environment`);
  }
});

// The installers' own copies of the module folder filter, run under each
// PowerShell, keep what src/windows-system.js keeps: Windows PowerShell
// 5.1's folders stay, PowerShell 7's go, the Microsoft Store's included (#968).
const inheritedModulePath = [
  String.raw`C:\Users\someone\Documents\PowerShell\Modules`,
  String.raw`C:\Program Files\PowerShell\Modules`,
  String.raw`c:\program files\windowsapps\microsoft.powershell_7.7.1.0_x64__8wekyb3d8bbwe\Modules`,
  String.raw`D:\WindowsApps\Microsoft.PowerShellPreview_7.8.0.0_x64__8wekyb3d8bbwe\Modules\ `,
  String.raw`C:\Program Files\PowerShell\7\Modules`,
  String.raw`C:\Users\someone\Documents\WindowsPowerShell\Modules`,
  String.raw`C:\Program Files\WindowsPowerShell\Modules`,
  String.raw`C:\Windows\system32\WindowsPowerShell\v1.0\Modules`,
  String.raw`C:\Program Files (x86)\Microsoft SQL Server\150\Tools\PowerShell\Modules\ `,
].join(";");
for (const host of everyPowerShell()) {
test(`the installers drop the same PowerShell 7 module folders as Orion (${host.image})`, windowsOnly, () => {
  const expected = withoutPowerShell7ModulePaths(inheritedModulePath);
  assert.equal(expected.split(";").length, 4);
  for (const file of ["site/public/install.ps1", "scripts/install-orion.ps1"]) {
    const definition = /^function Remove-PowerShell7ModulePaths\b[\s\S]*?^\}/m.exec(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"))?.[0];
    assert.ok(definition, file);
    const script = `${definition}\r\n[Console]::Out.Write((Remove-PowerShell7ModulePaths $env:ORION_TEST_MODULE_PATH))\r\n`;
    const result = spawnPowerShellSync(host, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8", env: { ...process.env, ORION_TEST_MODULE_PATH: inheritedModulePath } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected, file);
  }
});
}

// The elevated steps' own text, run under each PowerShell on folders of this
// user's (no administrator): Protect-RunningFolder (#924), and the lines
// that make the elevated output folder (#923) with Program Files swapped for
// a temporary folder.
const runPowerShellText = (host, script) => spawnPowerShellSync(host, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
  "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8" });
const psLiteral = (text) => `'${text.replaceAll("'", "''")}'`;
const icaclsPath = join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe");
const savedAcl = (path, scratch) => {
  const saved = join(scratch, `acl-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  assert.equal(spawnSync(icaclsPath, [path, "/save", saved, "/Q"]).status, 0);
  return readFileSync(saved, "utf16le");
};

for (const host of everyPowerShell()) {
test(`Protect-RunningFolder undoes a junction, keeps the folder filled, and lets users only add files (${host.image})`, windowsOnly, (t) => {
  const root = folder(t);
  const victim = join(root, "admin-only");
  mkdirSync(victim);
  writeFileSync(join(victim, "active.json"), "{}");
  const running = join(root, "versions", "running");
  mkdirSync(join(root, "versions"));
  symlinkSync(victim, running, "junction");
  const protect = `$ErrorActionPreference = 'Stop'\r\nfunction Protect-RunningFolder {\r\n${psFunctionBody("Protect-RunningFolder")}\r\n}\r\nProtect-RunningFolder ${psLiteral(running)}\r\n`;
  const first = runPowerShellText(host, protect);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(lstatSync(running).isSymbolicLink(), false, "the junction is undone");
  assert.deepEqual(readdirSync(victim), ["active.json"], "what it pointed to is left as it was");
  const keepers = () => readdirSync(running).filter((name) => name.startsWith(".keep-"));
  assert.match(keepers().join(), /^\.keep-[0-9a-f-]{36}$/);
  const acl = savedAcl(running, root);
  assert.ok(acl.includes("(A;;0x1200ab;;;BU)") && acl.includes("(A;OIIO;0x1301bf;;;CO)"), acl);
  assert.equal([...acl.matchAll(/\(A;[^;]*;[^;]*;;;BU\)/g)].length, 1, `Users have nothing more: ${acl}`);
  // Again, with a keeper a user made while the folder was theirs to change: one new keeper only.
  const before = keepers()[0];
  writeFileSync(join(running, ".keep-planted"), "");
  const second = runPowerShellText(host, protect);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(keepers().length, 1);
  assert.notEqual(keepers()[0], before);
});

// Under Program Files no user may write in the install folder (#953): what
// Lock-RunningFolder leaves at versions\running, in this PowerShell, on
// folders of this user's.
test(`Lock-RunningFolder leaves a file users cannot write where a folder of records or a junction was, following no link (${host.image})`, windowsOnly, (t) => {
  const root = folder(t);
  t.after(() => spawnSync(icaclsPath, [root, "/reset", "/T", "/C", "/Q"]));
  const victim = join(root, "admin-only");
  mkdirSync(victim);
  writeFileSync(join(victim, "active.json"), "{}");
  const versions = join(root, "app", "versions");
  const running = join(versions, "running");
  mkdirSync(running, { recursive: true });
  // As 6.4 left it: every user may change it; with a junction inside, and records.
  assert.equal(spawnSync(icaclsPath, [running, "/grant", "*S-1-5-32-545:(OI)(CI)M"]).status, 0);
  symlinkSync(victim, join(running, "planted"), "junction");
  writeFileSync(join(running, "123.json"), JSON.stringify({ pid: 123, commit: "abcdef123456" }));
  mkdirSync(join(running, "sub"));
  writeFileSync(join(running, "sub", "program.exe"), "MZ");
  const functions = ["Remove-TreeNoFollow", "Lock-RunningFolder"].map((name) => `function ${name} {\r\n${psFunctionBody(name)}\r\n}`).join("\r\n");
  const lock = (options = "") => {
    const result = runPowerShellText(host, `$ErrorActionPreference = 'Stop'\r\n${functions}\r\nLock-RunningFolder ${psLiteral(running)} ${options}\r\n`);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  lock("-LinksOnly");
  assert.ok(lstatSync(running).isDirectory(), "-LinksOnly leaves a folder for the update task to move");
  lock();
  assert.ok(lstatSync(running).isFile(), "a file, which 6.4 cannot make a folder of");
  assert.deepEqual(JSON.parse(readFileSync(running, "utf8")), { format: 1, folder: null, id: null });
  // The folder of records is renamed aside, not walked: users could change
  // it (#974). The release's update locks it, then removes it
  // (src/update/running-folder.js).
  const aside = readdirSync(versions).filter((name) => name !== "running");
  assert.equal(aside.length, 1, readdirSync(versions).join());
  assert.match(aside[0], /^\.running-old-[0-9a-f-]{36}$/);
  assert.deepEqual(readdirSync(join(versions, aside[0])).sort(), ["123.json", "planted", "sub"], "nothing in it is touched");
  assert.deepEqual(readdirSync(victim), ["active.json"], "what the junction pointed to is left as it was");
  assert.doesNotMatch(savedAcl(running, root), /\(A;[^;]*;[^;]*;;;(?:BU|AU|WD|IU)\)/, "no grant of 6.4's left for users");
  // A pointer the update task wrote stays as it is.
  writeFileSync(running, '{"format":1,"folder":"C:\\\\ProgramData\\\\Wingman\\\\running","id":"1:2"}\n');
  const pointer = readFileSync(running, "utf8");
  lock();
  assert.equal(readFileSync(running, "utf8"), pointer);
  assert.equal(readdirSync(versions).length, 2, "nothing more set aside");
  // A junction where the folder was: removed, never followed.
  rmSync(running);
  symlinkSync(victim, running, "junction");
  lock("-LinksOnly");
  assert.equal(existsSync(running), false);
  symlinkSync(victim, running, "junction");
  lock();
  assert.ok(lstatSync(running).isFile());
  assert.deepEqual(readdirSync(victim), ["active.json"]);
});

test(`Test-UnderProgramFiles finds Program Files as Windows names it, whatever the environment says (${host.image})`, windowsOnly, () => {
  const script = [`function Test-UnderProgramFiles {\r\n${psFunctionBody("Test-UnderProgramFiles")}\r\n}`,
    "$env:ProgramFiles = 'C:\\Users\\Public\\Planted'; $env:ProgramW6432 = $env:ProgramFiles",
    "$pf = [Environment]::GetFolderPath('ProgramFiles')",
    "Write-Output (Test-UnderProgramFiles (Join-Path $pf 'Wingman\\app'))",
    "Write-Output (Test-UnderProgramFiles ($pf + ' Other\\app'))",
    "Write-Output (Test-UnderProgramFiles 'C:\\Users\\Public\\Planted\\Wingman\\app')"].join("\r\n");
  const result = runPowerShellText(host, script);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), ["True", "False", "False"]);
});

test(`the elevated output folder is new, and only administrators may change it (${host.image})`, windowsOnly, (t) => {
  const programFiles = mkdtempSync(join(tmpdir(), "orion program files "));
  const wingman = join(programFiles, "Wingman");
  t.after(() => {
    // Limited to administrators, the test can remove it only once the folder's own permissions are back.
    spawnSync(icaclsPath, [wingman, "/reset", "/T", "/Q"]);
    removeTree(programFiles);
  });
  mkdirSync(join(wingman, ".elevated-earlier"), { recursive: true });
  const script = [
    "$ErrorActionPreference = 'Stop'",
    // The elevated steps define Remove-TreeNoFollow before these lines.
    `function Remove-TreeNoFollow {\r\n${psFunctionBody("Remove-TreeNoFollow")}\r\n}`,
    `function New-ElevatedOutput {\r\n${psFunctionBody("New-ElevatedOutput")}\r\n}`,
    "$made = New-ElevatedOutput",
    `$lines = $made.Lines | ForEach-Object { $_.Replace("[Environment]::GetFolderPath('ProgramFiles')", ${psLiteral(psLiteral(programFiles))}) }`,
    "Invoke-Expression ($lines -join \"`r`n\")",
    "Write-Output $elevatedOutput",
    "Write-Output $made.Path",
    "try { Invoke-Expression ($lines -join \"`r`n\"); Write-Output 'made twice' } catch { Write-Output 'not made twice' }",
  ].join("\r\n");
  const result = runPowerShellText(host, script);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [made, read, twice] = result.stdout.trim().split(/\r?\n/);
  assert.match(made, /\\Wingman\\\.elevated-[0-9a-f-]{36}$/);
  assert.equal(read.split("\\").pop(), made.split("\\").pop(), "this PowerShell reads where the steps write");
  assert.match(read, /\\Wingman\\\.elevated-/);
  assert.equal(twice, "not made twice", "New-Item never writes into a folder that is there already");
  assert.deepEqual(readdirSync(wingman), [made.split("\\").pop()], "earlier runs' folders are removed");
  const acl = savedAcl(made, programFiles);
  assert.match(acl, /D:P(?:AI)?\(/, `protected: nothing inherited from the folder above: ${acl}`);
  // Beside the three grants, Windows may give the account that made the folder
  // full control as its creator. Only an administrator runs these steps, so
  // that account is one (on CI it is the built-in Administrator, "LA").
  const user = (spawnSync(join(process.env.SystemRoot, "System32", "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }).stdout
    .match(/"(S-1-[0-9-]+)"/) ?? [])[1];
  const creator = new Set([user, ...(user?.endsWith("-500") ? ["LA"] : [])].filter(Boolean));
  const aces = [...acl.matchAll(/\(A;[^)]*\)/g)].map(([ace]) => ace);
  assert.deepEqual(aces.filter((ace) => !creator.has(ace.split(";").at(-1).slice(0, -1))).sort(),
    ["(A;OICI;0x1200a9;;;BU)", "(A;OICI;FA;;;BA)", "(A;OICI;FA;;;SY)"], acl);
});
}

// Programs running as the user can change the temporary folder, so what the
// elevated PowerShell runs is first copied where they cannot and its SHA-256
// compared with the one the installer computed.
test("install.ps1 runs as an administrator only a copy under Program Files with the SHA-256 it expects", () => {
  const runner = /function Invoke-Elevated[\s\S]*?\n  \}\r?\n/.exec(installPs1)?.[0] ?? "";
  assert.match(runner, /Join-Path \(\[Environment\]::GetFolderPath\(''ProgramFiles''\)\) ''Wingman''/, "Program Files is found through Windows, not the environment");
  assert.match(runner, /Copy-Item -LiteralPath \$\(ConvertTo-Literal \$steps\) -Destination `\$elevatedStepsCopy/);
  assert.match(runner, /Get-FileHash -LiteralPath `\$elevatedStepsCopy -Algorithm SHA256\)\.Hash -ne '\$hash'\) \{ exit 87 \}; Get-Content -LiteralPath `\$elevatedStepsCopy -Raw -Encoding UTF8 \| Invoke-Expression/);
  // Written and read as UTF-8 by Windows PowerShell and PowerShell 7 alike, so other characters in paths survive.
  assert.match(runner, /\[IO\.File\]::WriteAllText\(\$steps, .*New-Object Text\.UTF8Encoding \$true/);
  // PowerShell 7 from Program Files, else Windows PowerShell from System32, never by bare name.
  assert.match(runner, /\$program = Get-PowerShellProgram/);
  assert.match(runner, /Start-Process -FilePath \$program\.Path /);
  assert.doesNotMatch(runner, /SystemRoot|FilePath (powershell|pwsh)/i);
  assert.doesNotMatch(runner, /Invoke-Expression[^;]*\$steps/, "the file in the temporary folder is never run itself");
});

// Installed under Program Files, install.mjs runs as an administrator with
// the desktop runtime, in the same elevated step, so Windows asks once. The
// steps run in the scope of the command that checked them: they must not
// reuse its variable, or that command would remove the wrong file after.
test("install.ps1 installs under Program Files as an administrator, running only the install.mjs it checked", () => {
  const installer = /function Invoke-InstallerElevated[\s\S]*?\n  \}\r?\n/.exec(installPs1)?.[0] ?? "";
  // All of Orion in one folder: the copy in app, the runtime in electron, where the launcher looks.
  assert.match(installPs1, /\$machineFolder = Join-Path \(\[Environment\]::GetFolderPath\('ProgramFiles'\)\) 'Wingman'/, "Program Files through Windows, not the environment (#945)");
  // Only Find-Node, which runs as the user (a release's setup from before #565), reads %ProgramFiles%.
  assert.doesNotMatch(installPs1.replace(/function Find-Node \{[\s\S]*?\n  \}\r?\n/, ""), /\$env:Program(?:Files|W6432|Data)/);
  assert.match(installPs1, /\$default = if \(\$earlier\) \{ \$earlier \} elseif \(\$perUser\) \{ \$userCopy \} else \{ Join-Path \$machineFolder 'app' \}/);
  assert.match(installPs1, /\$machineRuntimes = Join-Path \$machineFolder 'electron'/);
  assert.match(installer, /Join-Path \(\[Environment\]::GetFolderPath\('ProgramFiles'\)\) 'Wingman'\) \('\.installer-'/);
  assert.match(installer, /Copy-Item -LiteralPath \$\(ConvertTo-Literal \$Installer\) -Destination `\$installerCopy/);
  assert.match(installer, /Get-FileHash -LiteralPath `\$installerCopy -Algorithm SHA256\)\.Hash -ne '\$hash'\)/);
  assert.match(installer, /Start-Process -FilePath \$\(ConvertTo-Literal \$runtime\.Path\) -ArgumentList \('`"' \+ `\$installerCopy/);
  assert.doesNotMatch(installer, /elevatedStepsCopy|`\$copy\b/);
  // Every Orion install records the release it runs. Outside Program Files in
  // versions\running, made safe before install.mjs reads it and after it
  // installed (#924); under Program Files no user may write there (#953): a
  // link is removed before, and after the update task moved the records to
  // ProgramData, no folder is left.
  assert.ok(installer.includes("\"    `$lockRunning = Test-UnderProgramFiles $(ConvertTo-Literal $directory)\","), installer);
  assert.ok(installer.includes("'    if (Test-Path -LiteralPath (Split-Path -Parent $running)) { try { if ($lockRunning) { Lock-RunningFolder $running -LinksOnly } else { Protect-RunningFolder $running } } catch { } }',"), installer);
  assert.match(installer, /'    if \(\$process\.ExitCode -eq 0 -or \$process\.ExitCode -eq 3\) \{',\r?\n\s+'      if \(-not \$lockRunning\) \{ try \{ Protect-RunningFolder \$running \} catch \{ \} \}',/, installer);
  assert.ok(installer.indexOf("Lock-RunningFolder $running -LinksOnly") < installer.indexOf("$process = Start-Process"), "before install.mjs runs");
  assert.ok(installer.indexOf("'      if ($lockRunning) { try { Lock-RunningFolder $running } catch { } }',") > installer.indexOf("$task.WaitForExit()"), "after update-task on moved the records");
  // Then the Wingman Update task (#729): the installed copy's own launcher on
  // the runtime under Program Files, only after install.mjs succeeded.
  assert.match(installer, /\$taskLauncher = Join-Path \$directory 'src\\main\.js'\r?\n\s+\$taskArguments = \(@\(\$taskLauncher, 'update-task', 'on', '--runtime-dir', \$runtimes\)/);
  assert.ok(installer.includes("\"      if (($(ConvertTo-Literal $taskLauncher) -ieq (Join-Path `$orionFolder 'app\\src\\main.js')) -and ($(ConvertTo-Literal $runtime.Path) -like (Join-Path `$orionFolder 'electron\\*\\electron.exe'))) {\","),
    "only the launcher and runtime under the Program Files Windows names");
  assert.ok(installer.includes("\"        `$task = Start-Process -FilePath $(ConvertTo-Literal $runtime.Path) -ArgumentList $(ConvertTo-Literal $taskArguments) -NoNewWindow -PassThru"), installer);
  assert.ok(installer.indexOf("$task = Start-Process") > installer.indexOf("$process.WaitForExit()"), "after install.mjs");
  const protect = /function Protect-RunningFolder \{[\s\S]*?\n  \}\r?\n/.exec(installPs1)?.[0] ?? "";
  assert.ok(protect.includes("& (Join-Path $system 'icacls.exe') $Folder /remove:g '*S-1-5-32-545' /grant '*S-1-5-32-545:(RX,WD)' '*S-1-3-0:(OI)(IO)M' /L /Q"), protect);
  assert.ok(protect.includes("& (Join-Path $system 'fsutil.exe') reparsepoint delete $Folder"), "a junction is undone, never followed");
  assert.match(protect, /\$system = \[Environment\]::GetFolderPath\('System'\)/, "System32 through Windows, not the environment");
  assert.doesNotMatch(installPs1, /\(OI\)\(CI\)M/, "never Modify for every user");
});

// #983: run as an administrator (asked for, or already), or for a copy
// under Program Files, install.mjs is told the runtime folder under Program
// Files: the release's installer otherwise prepares and prunes runtimes in
// the user's own %LOCALAPPDATA%\edith-electron, where any program running as
// the user could swap a folder for a junction.
test("install.ps1 gives install.mjs the runtime folder under Program Files whenever it runs as an administrator", () => {
  const line = "if ($installNeedsAdmin -or $administrator -or (Test-UnderProgramFiles $directory)) { $arguments += @('--runtime-dir', $machineRuntimes) }";
  assert.ok(installPs1.includes(line), "the --runtime-dir argument");
  const start = installPs1.indexOf("$arguments = @('--dir', $directory)");
  assert.ok(start > 0 && installPs1.indexOf(line) > start && installPs1.indexOf(line) < installPs1.indexOf("if ($installNeedsAdmin) { $code = Invoke-InstallerElevated $installer $arguments }"),
    "before install.mjs runs, elevated or not");
  assert.ok(installPs1.indexOf("function Test-UnderProgramFiles") < start, "defined before it is used");
  assert.match(readFileSync(new URL("../site/public/install.mjs", import.meta.url), "utf8"), /argument\(argv, "--runtime-dir"\)/, "install.mjs reads it");
});

// #923: an administrator's temporary folder is still the user's own, where
// any program running as the user can change what is written or unpacked.
// The elevated steps report through a new folder in Program Files\Wingman
// that only administrators can change, and install.mjs unpacks the release
// there (its temporary folder).
test("install.ps1's elevated steps write and unpack only in a new folder under Program Files that users can only read", () => {
  const part = (name) => new RegExp(`function ${name}[\\s\\S]*?\\n  \\}\\r?\\n`).exec(installPs1)?.[0] ?? "";
  const output = part("New-ElevatedOutput");
  assert.ok(output.includes('$name = ".elevated-$([guid]::NewGuid())"'), output);
  assert.ok(output.includes("Path = Join-Path (Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Wingman') $name"), output);
  assert.ok(output.includes("\"`$orionFolder = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Wingman'\""), "the elevated steps find Program Files through Windows too");
  assert.ok(output.includes("'$null = New-Item -ItemType Directory -Path $elevatedOutput'"), "never a folder that is there already");
  assert.ok(output.includes("/inheritance:r /grant:r $grants /Q"), output);
  assert.ok(output.includes("$grants = \"'*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX'\""), output);
  assert.ok(output.includes("'if ($LASTEXITCODE -ne 0) { throw"), "the steps stop when the folder cannot be limited");
  const installer = part("Invoke-InstallerElevated"), runtime = part("Install-RuntimeElevated");
  for (const [name, text] of [["Invoke-InstallerElevated", installer], ["Install-RuntimeElevated", runtime]]) {
    assert.match(text, /\$output = New-ElevatedOutput/, name);
    assert.match(text, /\) \+ \$output\.Lines \+ @\(/, name);
    assert.doesNotMatch(text, /ConvertTo-Literal \$(files|outcome)\b/, `${name} names no path in the temporary folder for the administrator to write`);
  }
  for (const file of ["output.txt", "errors.txt", "exit-code.txt", "runtime.txt"]) assert.ok(installer.includes(`(Join-Path \`$elevatedOutput '${file}')`), file);
  assert.ok(installer.includes("Output = (Join-Path $output.Path 'output.txt')"), "read back from there");
  assert.ok(runtime.includes("(Join-Path `$elevatedOutput 'install-runtime.txt')") && runtime.includes("$outcome = Join-Path $output.Path 'install-runtime.txt'"));
  const temp = installer.indexOf("'    $env:TEMP = $elevatedOutput',"), tmp = installer.indexOf("'    $env:TMP = $elevatedOutput')");
  assert.ok(temp > 0 && tmp > temp && tmp < installer.indexOf("$process = Start-Process"), "install.mjs's temporary folder is the elevated one");
});

// install.sh with stand-ins for node and curl on PATH: nothing is downloaded
// or installed, and the launcher it writes is what is checked.
const unixOnly = { skip: !["linux", "darwin"].includes(process.platform) && "install.sh runs on macOS and Linux" };

// #816: Node.js 24 is the minimum. Node.js is never installed for you: the
// script names the version needed and where to get it, and downloads nothing.
test("install.sh stops on Node.js 22 and says which version is needed", unixOnly, (t) => {
  const directory = folder(t);
  const stubs = join(directory, "stubs");
  mkdirSync(stubs);
  writeFileSync(join(stubs, "node"), "#!/usr/bin/env bash\nif [[ ${1:-} == -p ]]; then echo 22.13.0; fi\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(stubs, "curl"), `#!/usr/bin/env bash\necho called > "${join(directory, "curl-called")}"\nexit 1\n`, { mode: 0o755 });
  const result = spawnSync("bash", [new URL("../site/public/install.sh", import.meta.url).pathname], { cwd: directory, encoding: "utf8",
    env: { PATH: `${stubs}:${process.env.PATH}`, HOME: directory, EDITH_INSTALL_DIR: join(directory, "edith"), EDITH_BIN_DIR: join(directory, "bin") } });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /Orion needs Node\.js 24 or newer \(found 22\.13\.0\)\./);
  assert.match(result.stdout + result.stderr, /https:\/\/nodejs\.org|brew install node/);
  assert.equal(existsSync(join(directory, "curl-called")), false, "nothing is downloaded");
  assert.equal(existsSync(join(directory, "bin", "edith")), false);
});

test("install.sh writes absolute paths into the edith command when given relative folders", unixOnly, (t) => {
  const directory = folder(t);
  const stubs = join(directory, "stubs");
  mkdirSync(stubs);
  writeFileSync(join(stubs, "node"), "#!/usr/bin/env bash\nif [[ ${1:-} == -p ]]; then echo 24.11.0; fi\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(stubs, "curl"), "#!/usr/bin/env bash\nwhile (( $# )); do if [[ $1 == -o ]]; then : > \"$2\"; fi; shift; done\n", { mode: 0o755 });
  const result = spawnSync("bash", [new URL("../site/public/install.sh", import.meta.url).pathname], { cwd: directory, encoding: "utf8",
    env: { PATH: `${stubs}:${process.env.PATH}`, HOME: directory, EDITH_INSTALL_DIR: "./edith", EDITH_BIN_DIR: "bin" } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const launcher = readFileSync(join(directory, "bin", "edith"), "utf8");
  assert.ok(launcher.includes(`exec ${join(stubs, "node")} ${join(directory, "edith", "src", "main.js")} "$@"`), launcher);
  assert.match(result.stdout, /Orion is installed\./);
});

for (const host of everyPowerShell()) {
test(`install.ps1 downloads the installer where the network refuses curl (${host.image})`, windowsOnly, async (t) => {
  const { output } = await runInstallPs1(t, host, (agent) => (/curl/i.test(agent) ? REFUSED : STUB));
  assert.match(output, /STAND-IN RAN --dir .*EDITH --channel stable/);
  assert.doesNotMatch(output, /block-body/);
});

test(`install.ps1 says in a few lines when the network refuses the download, and runs nothing (${host.image})`, windowsOnly, async (t) => {
  const refused = await runInstallPs1(t, host, () => REFUSED);
  assert.notEqual(refused.status, 0);
  assert.match(refused.output, /could not download http:\/\/127\.0\.0\.1:\d+\/install\.mjs/i);
  assert.match(refused.output, /403/);
  assert.match(refused.output, /Website Blocked/);
  assert.match(refused.output, /ask IT to allow/i);
  assert.doesNotMatch(refused.output, /block-body|STAND-IN RAN/);
  // A block page sent as a normal answer (HTTP 200) is not run as the installer.
  const page = await runInstallPs1(t, host, () => ({ status: 200, page: true, body: BLOCK_PAGE }));
  assert.notEqual(page.status, 0);
  assert.match(page.output, /instead of the installer/i);
  assert.doesNotMatch(page.output, /block-body|SyntaxError|STAND-IN RAN/);
});
}

// --- The live demo ----------------------------------------------------------

const recording = JSON.parse(readFileSync(new URL("../site/demo/recorded.json", import.meta.url), "utf8"));

test("the demo rejects local paths in serialized JSON regardless of slash direction or case", () => {
  const local = { home: "D:\\Profiles\\Pat", user: "fixture-login", temp: "D:\\Build Temp", fixture: "E:\\runs\\demo-123" };
  const check = value => assertRecordingPrivate(JSON.stringify({ value }), local);
  for (const value of [
    "D:\\Profiles\\Pat\\inbox.txt", "d:/profiles/PAT/inbox.txt", "file:///D:/Build Temp/name",
    "D:\\Build Temp\\folder", "E:/runs/demo-123/file", "C:/Users/AnotherPerson/Documents",
    "C:\\Users\\Other\\Desktop", "C:/Users/Alexander", local.user, "site-fixture",
  ]) {
    assert.throws(() => check(value), error => /local details/.test(error.message) && !error.message.includes(value));
  }
  assert.doesNotThrow(() => check(["C:\\Users\\alex\\Documents", "C:/Users/alex/Downloads", "C:\\Users\\Public\\file"]));
});

test("the demo recording covers every scenario and holds no local details", () => {
  for (const scenario of SCENARIOS) {
    for (const branch of scenario.branches ?? [null]) {
      const recorded = recording.scenarios.find((item) => item.id === scenario.id && item.branch === branch);
      assert.ok(recorded, `${scenario.id} ${branch ?? ""} is recorded`);
      assert.equal(recorded.request, scenario.request, `${scenario.id} was recorded from the current request; run npm run site:record`);
      assert.equal(recorded.events.at(-1).event.type === "finished" || recorded.events.some(({ event }) => event.type === "finished"), true);
    }
  }
  const text = JSON.stringify(recording);
  assert.doesNotMatch(text, /[A-Z]:\\\\Users\\\\(?!alex\\\\|alex")/i, "only the demo user's home appears");
  assert.doesNotMatch(text, /127\.0\.0\.1|AppData|\\\\Temp\\\\/);
});

// Replays every scenario through the backend into the renderer's own store.
async function play(text, answer) {
  const timers = new Set();
  const backend = createDemoBackend(recording, { schedule: (fn) => { const timer = setImmediate(() => { timers.delete(timer); fn(); }); timers.add(timer); return timer; }, cancel: clearImmediate });
  const api = backend.api;
  let store = createStore();
  api.chats.onEvent((event) => { store = receiveEvents(store, [event]); });
  const { activeChatId } = await api.ready();
  store = receiveEvents(store, [{ type: "chats:status", ...(await api.chats.list()) }]);
  store = hydrate(store, activeChatId, await api.chats.snapshot(activeChatId));
  await api.chats.submit(activeChatId, text);
  for (let i = 0; i < 20_000 && backend.isWorking(); i++) {
    const prompt = store.chats[activeChatId].prompt;
    if (prompt && !answer) break;
    if (prompt) await api.chats.answer(activeChatId, prompt.id, answer);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { store: () => store, chat: store.chats[activeChatId], api, backend };
}

test("demo shortcuts open the selected bot’s Tasks and Help without replaying a request", async () => {
  const { api } = createDemoBackend(recording);
  const { activeChatId: chatId } = await api.ready();
  const before = await api.chats.snapshot(chatId);
  const events = [];
  api.chats.onEvent(event => events.push(event));
  for (const command of ["/schedule", "/help", "/docs scheduling"]) await api.chats.submit(chatId, command);
  assert.deepEqual(events, [
    { type: "open-schedule", chatId },
    { type: "open-help", chatId, topic: "commands", query: "" },
    { type: "open-help", chatId, topic: null, query: "scheduling" },
  ]);
  assert.deepEqual(await api.chats.snapshot(chatId), before);
  await assert.rejects(api.chats.submit(chatId, "/schedule remove 1"), /unavailable in the demo/);
});

test("every demo scenario replays into the renderer's store and finishes", async () => {
  for (const scenario of SCENARIOS) {
    const { chat, store: current, api } = await play(scenario.request, "approve");
    const store = current();
    assert.equal(chat.busy, false, `${scenario.id} finished`);
    assert.equal(chat.prompt, null);
    const turn = Object.values(chat.turns).at(-1);
    assert.ok(turn.finishedAt, `${scenario.id} turn closed`);
    const history = await api.chats.changes(chat.id);
    assert.equal(Boolean(turn.hasActions), history.actions.length > 0, "the replay shows receipts when available");
    assert.deepEqual(history.files, [], "a recording cannot offer a real Undo");
    assert.equal(chat.entries.find((entry) => entry.role === "YOU").text, scenario.request);
    assert.ok(chat.entries.some((entry) => isReplyRole(entry.role) && entry.text.length > 20), `${scenario.id} answered`);
    assert.ok(chat.entries.filter((entry) => entry.role === "STEP").every((step) => step.status === "done"), `${scenario.id} steps done`);
    assert.equal(store.list[0].status, "idle");
  }
});

test("a demo approval follows the user's choice", async () => {
  const request = SCENARIOS.find((item) => item.id === "cleanup").request;
  const waiting = await play(request);
  // Not answered: the run waits at the approval.
  assert.equal(waiting.chat.prompt?.kind, "confirm");
  assert.equal(waiting.store().list[0].status, "awaiting_approval");
  assert.equal(await waiting.api.chats.answer(waiting.chat.id, waiting.chat.prompt.id, null), true);
  for (let i = 0; i < 20_000 && waiting.backend.isWorking(); i++) await new Promise((resolve) => setImmediate(resolve));
  const denied = waiting.store().chats[waiting.chat.id];
  assert.match(denied.entries.findLast((entry) => isReplyRole(entry.role)).text, /Nothing was deleted/);
  assert.equal(denied.entries.find((entry) => entry.role === "STEP").status, "failed");
  const approved = await play(request, "approve");
  assert.match(approved.chat.entries.findLast((entry) => isReplyRole(entry.role)).text, /Deleted/);
  assert.notDeepEqual((await waiting.api.chats.changes(denied.id)).actions.map(row => row.state),
    (await approved.api.chats.changes(approved.chat.id)).actions.map(row => row.state), "receipts follow the approval choice");
});

test("a demo bot opens one chat of its own", async () => {
  const { api } = createDemoBackend(recording);
  await api.ready();
  const [bot] = (await api.bots.view()).bots;
  const opened = await api.bots.chat(bot.id);
  assert.equal(opened.botId, bot.id);
  assert.equal(opened.title, bot.name);
  assert.equal((await api.bots.chat(bot.id)).id, opened.id);
  const view = await api.chats.list();
  assert.equal(view.activeChatId, opened.id);
  assert.equal(view.chats.filter((chat) => chat.botId === bot.id).length, 1);
  assert.equal(view.chats.filter((chat) => chat.botId === null).length, 1, "the demo's first chat is an ordinary one");
  await assert.rejects(api.bots.chat("ffffffff"), /no longer exists/);
});

test("a demo side question fills the side panel and leaves the conversation alone", async () => {
  const { store, api, chat } = await play("What's the weather in Lisbon?");
  const side = () => store().chats[chat.id].side;
  const entries = store().chats[chat.id].entries.length;
  assert.equal(await api.chats.sideQuestion(chat.id, "  What is this?  "), true);
  for (let i = 0; i < 20_000 && side()?.status !== "done"; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(side(), { id: 1, question: "What is this?", text: SIDE_ANSWER, status: "done", error: "" });
  assert.equal(store().chats[chat.id].entries.length, entries);
  assert.equal((await api.chats.snapshot(chat.id)).events.some((event) => event.type === "side"), false, "not replayed");
  // Closing the panel stops an answer still streaming.
  await api.chats.sideQuestion(chat.id, "Again?");
  assert.equal(await api.chats.dismissSide(chat.id, 2), true);
  for (let i = 0; i < 200; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(side(), { id: 2, question: "Again?", text: "", status: "answering", error: "" });
  await assert.rejects(api.chats.sideQuestion(chat.id, "  "), /Type a question/);
});

test("the demo answers requests it has no recording for, and refuses what it cannot do", async () => {
  const { chat, api } = await play("What's the weather in Lisbon?");
  assert.match(chat.entries.findLast((entry) => entry.role === "ORION").text, /replays a few recorded tasks/);
  await assert.rejects(api.saveMemory({ name: "x" }), /demo/);
  await assert.rejects(api.learning.undo("x"), /demo/);
  assert.equal(matchScenario("please remember my seat preference")?.id, "remember");
  assert.equal(matchScenario("hello"), null);
  assert.equal(titleFor("a".repeat(80)).length, 60);
  assert.equal(typeof readOnlyFallback({}).then, "undefined", "the API is not mistaken for a promise");
  assert.equal(shiftDates({ at: "2026-01-01T00:00:00.000Z", name: "x" }, DAY).at, "2026-01-02T00:00:00.000Z");
});

// The damaged-file notices (#778) are part of the renderer the demo bundles;
// the demo's pages get the fields they are drawn from, as the app gives
// them, and nothing in the demo is damaged, so neither notice shows.
test("the demo’s conversation storage and bot views get the app's damaged-file notice fields, with nothing to report", async () => {
  const { unreadableSessionsText } = await import("../src/unreadable-sessions.js");
  const { scheduleFileNoticeText } = await import("../src/desktop/renderer/schedule-view.js");
  const { api } = createDemoBackend(recording);
  const storage = await api.historyStorage();
  assert.deepEqual(Object.keys(storage.unreadable).sort(), ["count", "folder"]);
  assert.equal(unreadableSessionsText(storage.unreadable), "");
  assert.equal(unreadableSessionsText({ ...storage.unreadable, count: 2 }), "2 conversations could not be read (kept in sessions/unreadable)");
  for (const view of [await api.schedule(), await api.bots.view()]) {
    assert.ok("fileNotice" in view.scheduler, "recorded from the app");
    assert.equal(scheduleFileNoticeText(view.scheduler.fileNotice), "");
  }
});

// The home page's demo buttons name the recorded scenarios by id (#577).
test("every demo button on the home page names a scenario, and every scenario has a button", () => {
  const page = readFileSync(new URL("../site/public/index.html", import.meta.url), "utf8");
  const buttons = [...page.matchAll(/data-scenario="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual([...buttons].sort(), SCENARIOS.map((scenario) => scenario.id).sort());
});

// The website goes live with 27.1 (#999): it describes what 27.1 does, not 6.4.
test("the landing page describes Orion bots, scopes, commands and supported platforms", () => {
  const page = readFileSync(new URL("../site/public/index.html", import.meta.url), "utf8");
  const script = readFileSync(new URL("../site/public/site.js", import.meta.url), "utf8");
  for (const text of [page, script]) {
    assert.doesNotMatch(text, /desktop apps|your apps|one exact window/i, "27.1 does not control desktop apps (#828)");
    assert.doesNotMatch(text, /Node\.js 22/, "the installers need Node.js 24");
    assert.doesNotMatch(text, /(?:the|an) (?:<code>)?edith(?:<\/code>)? command/i, "the command is orion, with edith beside it");
  }
  assert.doesNotMatch(page + script, /wingman/i);
  assert.match(page, /<title>Orion /);
  assert.match(page, /Schedules by bot/);
  assert.match(page, /All bots run under your computer account/);
  assert.doesNotMatch(page, /Ask, Auto or Plan/);
  assert.doesNotMatch(page, /Asks first|Plans first/);
  assert.match(page, /Orion works on its own/);
  assert.match(page, /Node\.js 24 or newer/);
  assert.match(page, /<code>orion<\/code> command/);
});

// 27.1 keeps its data in ~/.orion (#765). The recording's only ~/.edith is
// text a built-in skill itself says.
test("the demo uses the Orion identity and data folder", async () => {
  const text = JSON.stringify(recording);
  assert.doesNotMatch(text, /wingman/i);
  assert.doesNotMatch(text, /\\\\\.edith\\\\/, "no C:\\Users\\alex\\.edith path");
  const skills = readdirSync(new URL("../src/skills/", import.meta.url)).filter((name) => name.endsWith(".md"))
    .map((name) => readFileSync(new URL(`../src/skills/${name}`, import.meta.url), "utf8")).join("\n");
  for (const [mention] of JSON.stringify(recording).matchAll(/[^"\\]{0,40}~\/\.edith[^"\\]{0,20}/g)) {
    assert.ok(skills.includes(mention), `a ~/.edith that no built-in skill says: ${mention}`);
  }
  assert.match(text, /\\\\alex\\\\\.orion\\\\config/);
  const { api } = createDemoBackend(recording);
  assert.equal((await api.customTools()).folder, "~/.orion/tools");
});
