// Exercise the actual distribution away from the checkout. Module resolution
// in the temporary install cannot silently fall back to the repo's packages.
import test, { before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { fixtureHome } from "./helpers/fixture-home.js";
import { releaseFiles } from "./installer-release.js";
import { APPLICATION, compileApplication, distributionFiles, readPrepared, workingFiles, writePrepared } from "../scripts/release-app.js";
import { loadInstalledCopy } from "../scripts/verify-install.js";
import { generateReleaseKeyPair } from "../src/update/signing.js";
import { lockFingerprint } from "../src/update/updater.js";

const { root, home } = fixtureHome("app-release");
const copy = join(root, "application with spaces #1");
const prepared = join(root, "compiled");
const load = (path) => import(pathToFileURL(join(copy, path)).href);
let inputs, app, shipped;

before(async () => {
  inputs = workingFiles();
  app = await compileApplication(inputs);
  writePrepared(prepared, inputs, app);
  shipped = distributionFiles(inputs, readPrepared(prepared, inputs));
  for (const { path, content } of shipped) {
    const target = join(copy, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
});

test("the source archive contains one application bundle, its launcher, worker entries and assets", () => {
  const paths = shipped.map(({ path }) => path);
  assert.deepEqual(paths.filter((path) => path === APPLICATION), [APPLICATION]);
  assert.equal(new Set(paths).size, paths.length);
  for (const path of ["src/main.js", "src/update/boot-guard.js", "src/update/versions.js", "src/desktop/launch.js",
    "src/desktop/dist/index.html", "src/desktop/dist/assets/index.js", "src/desktop/dist/assets/pcm-capture-worklet.js",
    "src/desktop/preload.cjs", "src/desktop/crashed.html", "src/desktop/icons/orion.ico", "src/desktop/electron-runtime.json",
    "src/script-check-worker.ps1", "src/skills/browser-research.md", "src/dictation/parakeet-model.json", "src/dictation/worker.js",
    "src/desktop/pdf-print-main.js", "src/pdf-worker.js", "src/artifacts/preview-worker.js", "src/session-writer.js", "scripts/install-orion.ps1", "README.md"]) {
    assert.ok(paths.includes(path), path);
  }
  assert.ok(!paths.some((path) => /^(?:site\/|eval\/|src\/desktop\/renderer\/|src\/agent\/|node_modules\/)/.test(path)));
  assert.ok(paths.filter((path) => /\.[mc]?js$/.test(path)).length < 30);
  for (const file of ["embeddings.bin", "README.md", "LICENSE-bert", "LICENSE-bge", "LICENSE-model2vec"]) {
    const asset = "vendor/potion-base-8m/" + file;
    assert.deepEqual(readFileSync(join(copy, asset)), readFileSync(new URL("../" + asset, import.meta.url)));
  }
  assert.match(String(app.notices), /openai [\d.]+/);
  assert.match(String(app.notices), /@anthropic-ai\/claude-agent-sdk [\d.]+/);
  assert.ok(!String(app.code).includes(root));
});

test("staging rejects a changed source snapshot and damaged output", () => {
  const changed = inputs.map((file) => file.path === "src/cli.js" ? { ...file, content: Buffer.from("different") } : file);
  assert.throws(() => readPrepared(prepared, changed), /stale or incomplete/);
  writeFileSync(join(prepared, "orion.js"), "incomplete");
  assert.throws(() => readPrepared(prepared, inputs), /stale or incomplete/);
});

test("the installed lock has a distinct cache key and omits bundled packages", () => {
  const path = join(copy, "package-lock.json");
  const lock = JSON.parse(readFileSync(path, "utf8"));
  const pkg = JSON.parse(readFileSync(join(copy, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["pdfjs-dist", "sherpa-onnx-node"]);
  assert.deepEqual(lock.packages[""].dependencies, pkg.dependencies);
  assert.equal(lock.packages["node_modules/openai"], undefined);
  assert.equal(lock.packages["node_modules/rolldown"], undefined);
  assert.ok(lock.packages["node_modules/sherpa-onnx-win-x64"]);
  assert.notEqual(lockFingerprint(path), lockFingerprint("package-lock.json"));
});

test("the bundle shares the launcher's settled data directory and resolves assets from the install", async () => {
  const folder = await load("src/data-dir.js");
  const { modules } = await load(APPLICATION);
  const move = await load("src/data-folder-move.js");
  assert.equal(typeof move.settleDataFolderAtStart, "function");
  const expected = join(home, "chosen-data");
  process.env.ORION_HOME = expected;
  try {
    assert.equal(folder.settleDataDir(), expected);
    const constants = await modules["constants.js"]();
    assert.equal(constants.CONFIG_DIR, expected);
    assert.equal(constants.PACKAGE_ROOT, copy);
    assert.equal((await modules["desktop/launch.js"]()).defaultManifestPath, join(copy, "src", "desktop", "electron-runtime.json"));
  } finally { delete process.env.ORION_HOME; }
});

test("installer, bare launcher and full engine load without checkout modules or Electron APIs", async () => {
  assert.equal(existsSync(join(copy, "node_modules")), false);
  const installer = await load("src/update/install-release.js");
  assert.equal(installer.INSTALLER_CONTRACT, 1);
  assert.equal(typeof installer.installRelease, "function");
  const main = await load("src/main.js");
  assert.equal(typeof main.run, "function");
  assert.equal(typeof (await load("src/cli.js")).runCli, "function");
  loadInstalledCopy(copy);
  for (const mode of ["--version", "--help"]) {
    const result = spawnSync(process.execPath, [join(copy, "src", "main.js"), mode], {
      cwd: root, encoding: "utf8", windowsHide: true, timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Orion/);
  }
});

test("the bundled installer verifies the signed archive before installing its runtime dependencies", async () => {
  const { installRelease } = await load("src/update/install-release.js");
  const keys = generateReleaseKeyPair();
  const files = Object.fromEntries(shipped.map(({ path, content }) => [path, content]));
  const served = releaseFiles(files, { keys });
  const archive = Object.keys(served).find((path) => path.startsWith("source/"));
  const base = "https://fixture.invalid/", directory = join(root, "new install");
  const downloads = {
    async download(url) {
      const bytes = served[url.slice(base.length)];
      if (!bytes) throw Object.assign(new Error("No envelope"), { notFound: true });
      return bytes;
    },
    async downloadFile(url, path) {
      assert.equal(url, base + archive);
      writeFileSync(path, served[archive]);
    },
  };
  let installs = 0;
  const install = async (folder) => {
    installs++;
    assert.ok(readFileSync(join(folder, APPLICATION)).equals(app.code));
    assert.equal(lockFingerprint(join(folder, "package-lock.json")), lockFingerprint(join(copy, "package-lock.json")));
    mkdirSync(join(folder, "node_modules"));
  };
  const options = { directory, installed: false, base, publicKeys: [keys.publicKey], downloads, install, prepareRuntime: null };
  const bytes = served[archive];
  served[archive] = bytes.subarray(1);
  await assert.rejects(installRelease(options), /checksum/);
  assert.equal(installs, 0);
  assert.equal(existsSync(directory), false);
  served[archive] = bytes;
  const result = await installRelease(options);
  assert.equal(result.status, "installed");
  assert.equal(installs, 1);
  assert.ok(readFileSync(join(directory, APPLICATION)).equals(app.code));
});

test("the installed preview worker can read a workbook without the checkout's modules", async () => {
  const { buildXlsx, normalizeSheets } = await import("../src/documents/xlsx-writer.js");
  const path = join(root, "preview.xlsx");
  writeFileSync(path, buildXlsx(normalizeSheets([{ rows: [["<installer>"]] }])));
  const worker = new Worker(join(copy, "src", "artifacts", "preview-worker.js"), { workerData: { kind: "xlsx", path } });
  try {
    const [result] = await once(worker, "message");
    assert.equal(result.problem, undefined);
    assert.match(Buffer.from(result.body).toString(), /&lt;installer&gt;/);
  } finally { await worker.terminate(); }
});

test("bundled search and transfer run in their own workers", async () => {
  const { modules } = await load(APPLICATION);
  const sample = join(root, "sample.txt");
  writeFileSync(sample, "ordinary text\nneedle\n");
  const search = await modules["search-worker.js"]();
  const found = await search.boundedSearchFilesTool({ path: sample, pattern: "needle" });
  assert.equal(found.error, undefined, found.error);
  assert.equal(found.matches[0].line, 2);
  const worker = new Worker(join(copy, "src", "desktop", "transfer-worker.js"), { workerData: { kind: "invalid" } });
  try {
    const [result] = await once(worker, "message");
    assert.match(result.error, /Unknown transfer action/);
  } finally { await worker.terminate(); }
});
