// Build the application that goes in the signed source archive. The checked
// out sources still run directly. A build runner can prepare the two large
// files before the job that signs PowerShell scripts, which needs no modules.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { isMain } from "./cli.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SRC = resolve(ROOT, "src");
export const APPLICATION = "src/orion.js";
const NOTICES = "THIRD_PARTY_NOTICES.txt";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (value) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
const portable = (path) => path.split(sep).join("/");

// Keep the launcher's static imports independent. When an update fails to
// load, these files can still find and run the previous copy. The application
// imports the very same modules, including the settled data folder.
const BOOT = new Set(["main.js", "data-dir.js", "entry-point.js", "update/versions.js", "update/boot-guard.js"]);
// These three workers have no application imports. Loading the entire app
// for every session save, dictation or PDF read would make them slower.
const INDEPENDENT = new Set(["session-writer.js", "dictation/worker.js", "pdf-worker.js"]);

// Files opened by an old launcher, the website installer, a worker or a
// separate Electron process must still exist. Each adapter starts only its
// own module in the bundle. A CLI install can run before node_modules exists.
const ENTRY_POINTS = {
  "cli.js": ["runCli"],
  "data-folder-move.js": ["settleDataFolderAtStart", "MOVE_ROLES", "recordHostProcess", "moveDiagnostic"],
  "diagnostics.js": ["recordDiagnostic"],
  "incidents.js": ["reportIncident"],
  "debug.js": [],
  "desktop/launch.js": ["showDetachedFailure", "preparedDesktopRuntime"],
  "desktop/main.js": [],
  "desktop/pdf-print-main.js": [],
  "desktop/transfer-worker.js": [],
  "artifacts/preview-worker.js": [],
  "search-worker.js": [],
  "update/install-release.js": ["INSTALLER_CONTRACT", "installerDownloads", "installRelease"],
};
// The release and upgrade checks import the installed copy's own APIs.
const PROBES = ["api.js", "tools.js", "agent.js", "config.js", "constants.js", "sessions.js",
  "learning/skill-store.js", "extensions.js", "update/elevate.js", "tui/index.js"];
const ENTRY = join(SRC, "orion-release-entry.js");

function entryModule() {
  const entries = [...Object.keys(ENTRY_POINTS), ...PROBES];
  return "export const modules = {\n" + entries.map((path) =>
    '  "' + path + '": () => import("./' + path + '"),').join("\n") + "\n};\n";
}

function adapter(path, names) {
  const specifier = posix.relative(posix.dirname(path), "orion.js");
  const header = 'import { modules } from "' + (specifier.startsWith(".") ? "" : "./") + specifier + '";\n';
  const load = 'await modules["' + path + '"]();\n';
  return Buffer.from(header + (names.length ? "export const { " + names.join(", ") + " } = " : "") + load);
}

function sourceFiles(files) {
  return new Map(files.filter(({ path }) => /^src\/(?!desktop\/dist\/).*\.js$/.test(path))
    .map(({ path, content }) => [path.slice(4), content]));
}

function applicationPlugin(sources) {
  return {
    name: "orion-release",
    resolveId(id, parent) {
      if (id === ENTRY) return id;
      if (!parent?.startsWith(SRC + sep) || !id.startsWith(".")) return;
      const path = resolve(dirname(parent), id);
      const name = portable(relative(SRC, path));
      if (BOOT.has(name)) return { id: "./" + name, external: true };
      if (!sources.has(name)) throw new Error("Missing release input " + name);
      return path;
    },
    load(id) {
      if (id === ENTRY) return entryModule();
      // Ink's optional, development-only React inspector isn't distributed.
      if (id.endsWith(join("node_modules", "ink", "build", "devtools.js"))) return "export {};";
      if (!id.startsWith(SRC + sep)) return;
      const name = portable(relative(SRC, id));
      // Preserve each source file's base for assets, workers and package
      // roots. Do not hoist Electron into a Node-only installer or worker.
      return sources.get(name).toString("utf8")
        .replaceAll("import.meta.url", 'new URL("./' + name + '", import.meta.url).href')
        .replace(/^import (\{[^}]+\}) from ["']electron["'];/gm, 'const $1 = await import("electron");');
    },
  };
}

// Carry packages' license files with their bundled code, including notices
// which previously came from node_modules. Only include packages we used.
function dependencyNotices(ids) {
  const packages = new Set();
  for (const id of ids) {
    const path = portable(relative(ROOT, id));
    const folder = /^(.*\bnode_modules\/(?:@[^/]+\/)?[^/]+)/.exec(path)?.[1];
    if (folder && !folder.startsWith("..")) packages.add(folder);
  }
  const sections = [];
  for (const folder of [...packages].sort()) {
    const directory = join(ROOT, folder);
    const info = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    const licenses = readdirSync(directory).filter((file) => /^(license|licence|copying|notice)([.-].*)?$/i.test(file)).sort();
    if (!licenses.length && /README/i.test(info.license)) licenses.push("README.md");
    const texts = licenses.map((file) => readFileSync(join(directory, file), "utf8").replace(/\r\n/g, "\n").trim());
    sections.push([info.name + " " + info.version, info.license, ...texts].join("\n"));
  }
  return Buffer.from(sections.join("\n\n") + "\n");
}

export async function compileApplication(files) {
  const sources = sourceFiles(files);
  const { rolldown } = await import("rolldown");
  const build = await rolldown({
    cwd: ROOT, input: ENTRY, platform: "node", external: ["electron"],
    transform: { target: "node22", define: { "process.env.NODE_ENV": '"production"' } },
    plugins: [applicationPlugin(sources)],
    onLog(level, log, next) {
      if (log.code === "UNRESOLVED_IMPORT") throw new Error(log.message);
      next(level, log);
    },
  });
  try {
    const { output } = await build.generate({
      format: "esm", codeSplitting: false, strictExecutionOrder: true,
      // Keep diagnostic function names and line numbers useful.
      entryFileNames: "orion.js",
    });
    const [chunk] = output;
    if (output.length !== 1 || chunk.type !== "chunk") throw new Error("Expected one application bundle.");
    for (const id of [...chunk.imports, ...chunk.dynamicImports]) {
      if (!isBuiltin(id) && !(id.startsWith("./") && BOOT.has(id.slice(2))) && !(id === "electron" && !chunk.imports.includes(id))) {
        throw new Error("Unexpected external application dependency " + id);
      }
    }
    if (!chunk.moduleIds.includes(join(SRC, "update", "release-envelope.js"))) throw new Error("The release reader is missing from the bundle.");
    return { code: Buffer.from(chunk.code), notices: dependencyNotices(chunk.moduleIds) };
  } finally { await build.close(); }
}

// Only these packages are needed on disk. Compute a runtime lock from the
// committed v3 lock. That gives installed copies a distinct module cache key,
// and the npm fallback installs the same set as the prebuilt archive.
const ON_DISK = ["pdfjs-dist", "sherpa-onnx-node"];

export function runtimeMetadata(files) {
  const read = (name) => JSON.parse(files.find(({ path }) => path === name).content);
  const pkg = read("package.json"), lock = read("package-lock.json");
  if (lock.lockfileVersion !== 3) throw new Error("Unsupported npm lockfile.");
  const dependencies = Object.fromEntries(ON_DISK.map((name) => [name, pkg.dependencies[name]]));
  for (const item of [pkg, lock.packages[""]]) {
    item.dependencies = dependencies;
    delete item.devDependencies;
    delete item.optionalDependencies;
  }
  pkg.scripts = { start: "node src/main.js", debug: "node src/main.js debug" };
  delete pkg.overrides;
  const used = new Set([""]);
  function include(parent, name) {
    let directory = parent;
    let path;
    for (;;) {
      path = (directory ? directory + "/" : "") + "node_modules/" + name;
      if (lock.packages[path]) break;
      if (!directory) throw new Error("Missing runtime dependency in the lockfile: " + name);
      directory = directory.slice(0, Math.max(0, directory.lastIndexOf("/node_modules/")));
    }
    if (used.has(path)) return;
    used.add(path);
    const item = lock.packages[path];
    for (const sub of Object.keys({ ...item.dependencies, ...item.optionalDependencies, ...item.peerDependencies })) include(path, sub);
  }
  for (const name of ON_DISK) include("", name);
  lock.packages = Object.fromEntries(Object.entries(lock.packages).filter(([path]) => used.has(path)));
  return [{ path: "package.json", content: json(pkg) }, { path: "package-lock.json", content: json(lock) }];
}

const memoryModel = "vendor/potion-base-8m/";

function retain(path) {
  if (path.startsWith(memoryModel)) return true;
  if (path === "README.md" || path.startsWith("docs/") || /^scripts\/install-.*\.(ps1|cmd|sh)$/.test(path)) return true;
  if (!path.startsWith("src/")) return false;
  const name = path.slice(4);
  return BOOT.has(name) || INDEPENDENT.has(name) || name.startsWith("desktop/dist/") ||
    name.startsWith("desktop/icons/") || name.startsWith("skills/") ||
    ["desktop/crashed.html", "desktop/preload.cjs", "desktop/electron-runtime.json",
      "dictation/parakeet-model.json", "script-check-worker.ps1"].includes(name);
}

// The unprivileged build and the signing runner must agree on the source
// snapshot. Paths and metadata are always selected by the signing runner.
function inputDigest(files) {
  const inputs = [...sourceFiles(files)];
  for (const { path, content } of files) {
    if (["scripts/release-app.js", "package.json", "package-lock.json"].includes(path)) inputs.push([path, content]);
  }
  return digest(json(inputs.map(([name, content]) => [name, digest(content)]).sort()));
}

export function writePrepared(directory, files, { code, notices }) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "orion.js"), code);
  writeFileSync(join(directory, NOTICES), notices);
  writeFileSync(join(directory, "inputs.json"), json({ inputs: inputDigest(files), code: digest(code), notices: digest(notices) }));
}

export function readPrepared(directory, files) {
  const info = JSON.parse(readFileSync(join(directory, "inputs.json"), "utf8"));
  const code = readFileSync(join(directory, "orion.js")), notices = readFileSync(join(directory, NOTICES));
  if (info.inputs !== inputDigest(files) || info.code !== digest(code) || info.notices !== digest(notices)) {
    throw new Error("The application bundle is stale or incomplete. Rebuild it from this commit.");
  }
  return { code, notices };
}

export function distributionFiles(files, { code, notices }) {
  const result = files.filter(({ path }) => retain(path));
  const names = new Set(files.map(({ path }) => path));
  for (const name of [...BOOT, ...INDEPENDENT, ...Object.keys(ENTRY_POINTS)]) {
    if (!names.has("src/" + name)) throw new Error("Missing release entry " + name);
  }
  result.push(...runtimeMetadata(files), { path: APPLICATION, content: code }, { path: NOTICES, content: notices });
  for (const [path, exports] of Object.entries(ENTRY_POINTS)) result.push({ path: "src/" + path, content: adapter(path, exports) });
  return result.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

// Local previews include uncommitted edits. Publication always uses the
// exact files from git archive, including on the unprivileged build runner.
export function workingFiles() {
  const paths = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z", "--",
    "src", "docs", memoryModel, "README.md", "package.json", "package-lock.json", "scripts/install-*", "scripts/release-app.js"],
  { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  return paths.filter((path) => existsSync(join(ROOT, path))).map((path) => ({ path, content: readFileSync(join(ROOT, path)) }));
}

async function main() {
  const prepare = process.argv.includes("--prepare");
  const files = prepare ? (await import("./release-build.js")).releaseFiles() : workingFiles();
  const app = await compileApplication(files);
  const directory = join(ROOT, "release", prepare ? "compiled" : "app");
  removeTreeSync(directory);
  if (prepare) writePrepared(directory, files, app);
  else {
    for (const { path, content } of distributionFiles(files, app)) {
      const file = join(directory, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }
  console.log("Built " + APPLICATION + " (" + app.code.length + " bytes) in " + directory);
}

if (isMain(import.meta.url)) main().catch((error) => { console.error(error); process.exitCode = 1; });
