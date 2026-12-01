// The committed renderer builds (src/desktop/dist and site/public/demo) carry
// a manifest of what they were built from: the hash of every source file in
// the module graph, the version of every npm package bundled, and the build
// tools' versions. test/build-inputs.test.js recomputes it from the checkout
// and the lockfile, so `npm test` fails on a stale build without running Vite.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const MANIFEST_VERSION = 1;
// Files that shape every build without being part of its module graph (the
// build's own Vite config is added to these).
export const BUILD_FILES = ['scripts/build-inputs.js'];
// Tools whose version changes the output; the bundled packages come from the graph.
export const BUILD_TOOLS = ['vite', 'rolldown'];

// Line endings are normalized: .gitattributes makes checkouts LF, and a
// stray CRLF copy must not read as a different source.
export function hashFile(file) {
  const text = fs.readFileSync(file).toString('latin1').replace(/\r\n/g, '\n');
  return createHash('sha256').update(text, 'latin1').digest('hex');
}

function toPosix(file) {
  return file.split(path.sep).join('/');
}

// "node_modules/@scope/name/lib/x.js" -> "@scope/name"; null outside node_modules.
export function packageOf(relativeFile) {
  const parts = toPosix(relativeFile).split('/');
  const at = parts.lastIndexOf('node_modules');
  if (at < 0) return null;
  const name = parts[at + 1];
  return name?.startsWith('@') ? `${name}/${parts[at + 2]}` : name;
}

export function lockedVersions(root = PROJECT_ROOT) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  return name => lock.packages?.[`node_modules/${name}`]?.version ?? null;
}

// Module ids as Rollup reports them: absolute paths, possibly with a query,
// plus virtual modules (\0...) that have no file.
export function sourceFilesOf(moduleIds, root = PROJECT_ROOT) {
  const files = new Set();
  for (const id of moduleIds) {
    if (!id || id.startsWith('\0')) continue;
    const file = id.split('?')[0];
    if (!path.isAbsolute(file) || !fs.existsSync(file)) continue;
    const relative = toPosix(path.relative(root, file));
    if (relative.startsWith('../')) continue;
    files.add(relative);
  }
  return [...files].sort();
}

export function describeInputs(relativeFiles, root = PROJECT_ROOT) {
  return describeFiles([...relativeFiles, ...BUILD_FILES], root);
}

function describeFiles(relativeFiles, root) {
  const versionOf = lockedVersions(root);
  const sources = {};
  const packages = {};
  for (const file of new Set(relativeFiles)) {
    const name = packageOf(file);
    if (name) packages[name] = versionOf(name);
    else sources[file] = hashFile(path.join(root, file));
  }
  for (const tool of BUILD_TOOLS) packages[tool] = versionOf(tool);
  return { sources: sortKeys(sources), packages: sortKeys(packages) };
}

export function describeOutputs(outDir) {
  const outputs = {};
  for (const file of listFiles(outDir)) outputs[file] = hashFile(path.join(outDir, file));
  return outputs;
}

function listFiles(dir, prefix = '') {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...listFiles(path.join(dir, entry.name), relative));
    else files.push(relative);
  }
  return files.sort();
}

function sortKeys(object) {
  return Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// Assets referenced with new URL(..., import.meta.url) are emitted without
// entering the module graph; the transform hook still sees every file read.
export function buildInputsPlugin({ manifest }) {
  const seen = new Set();
  let outDir, configFile;
  return {
    name: 'wingman-build-inputs',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
      configFile = config.configFile;
    },
    transform(code, id) {
      seen.add(id);
      for (const match of code.matchAll(/new URL\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g)) {
        seen.add(path.resolve(path.dirname(id.split('?')[0]), match[1]));
      }
      return null;
    },
    writeBundle() {
      const ids = [...seen, ...this.getModuleIds(), configFile];
      const manifestPath = path.join(PROJECT_ROOT, manifest);
      const record = {
        version: MANIFEST_VERSION,
        note: 'Written by the build (scripts/build-inputs.js). Checked by test/build-inputs.test.js.',
        output: toPosix(path.relative(PROJECT_ROOT, outDir)),
        ...describeInputs(sourceFilesOf(ids)),
        outputs: describeOutputs(outDir),
      };
      fs.writeFileSync(manifestPath, `${JSON.stringify(record, null, 2)}\n`);
    },
  };
}

// What no longer matches a manifest written by the build: [] when the
// committed output is what `npm run build` would make from this checkout.
export function staleBuildReasons(manifest, root = PROJECT_ROOT) {
  const record = JSON.parse(fs.readFileSync(path.join(root, manifest), 'utf8'));
  if (record.version !== MANIFEST_VERSION) return [`${manifest} has version ${record.version}, not ${MANIFEST_VERSION}`];
  const reasons = [];
  for (const [file, hash] of Object.entries(record.sources)) {
    const absolute = path.join(root, file);
    if (!fs.existsSync(absolute)) reasons.push(`${file} was removed`);
    else if (hashFile(absolute) !== hash) reasons.push(`${file} changed`);
  }
  const versionOf = lockedVersions(root);
  for (const [name, version] of Object.entries(record.packages)) {
    const locked = versionOf(name);
    if (locked !== version) reasons.push(`${name} is ${locked ?? 'not installed'} in package-lock.json, built with ${version}`);
  }
  const outDir = path.join(root, record.output);
  const actual = fs.existsSync(outDir) ? describeOutputs(outDir) : {};
  for (const [file, hash] of Object.entries(record.outputs)) {
    if (!(file in actual)) reasons.push(`${record.output}/${file} is missing`);
    else if (actual[file] !== hash) reasons.push(`${record.output}/${file} is not the file the build wrote`);
  }
  for (const file of Object.keys(actual)) {
    if (!(file in record.outputs)) reasons.push(`${record.output}/${file} is not from the last build`);
  }
  return reasons;
}
