import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeUnusedFiles, removeUnusedModules, trimPdfDistribution, unusedModuleNames } from "../src/update/unused-modules.js";
import { installModules } from "../src/update/updater.js";
import { temporaryFolder } from "./helpers/fixture-home.js";

const root = new URL("../", import.meta.url);

function nodeModulesWith(t, names) {
  const folder = temporaryFolder("orion-unused-", t);
  for (const name of names) {
    mkdirSync(join(folder, "node_modules", name), { recursive: true });
    writeFileSync(join(folder, "node_modules", name, "package.json"), "{}");
  }
  return folder;
}

// #811: Claude Code is the user's own install, so the dependencies archive
// and npm ci leave out the SDK's bundled copies of it.
test("Claude Code's bundled binaries are removed; the SDK and everything else stay", t => {
  const folder = nodeModulesWith(t, ["@anthropic-ai/claude-agent-sdk", "@anthropic-ai/claude-agent-sdk-win32-x64",
    "@anthropic-ai/claude-agent-sdk-linux-x64-musl", "@anthropic-ai/sdk", "openai"]);
  const modules = join(folder, "node_modules");
  assert.deepEqual(removeUnusedModules(modules).sort(),
    ["@anthropic-ai/claude-agent-sdk-linux-x64-musl", "@anthropic-ai/claude-agent-sdk-win32-x64"]);
  for (const kept of ["@anthropic-ai/claude-agent-sdk", "@anthropic-ai/sdk", "openai"]) assert.ok(existsSync(join(modules, kept)), kept);
  assert.deepEqual(removeUnusedModules(modules), []);
  assert.deepEqual(removeUnusedModules(join(folder, "missing")), []);
});

// pdfjs-dist asks for @napi-rs/canvas only to draw pages; Orion reads text.
test("the canvas packages are removed", t => {
  const folder = nodeModulesWith(t, ["@napi-rs/canvas", "@napi-rs/canvas-win32-x64-msvc", "pdfjs-dist"]);
  const modules = join(folder, "node_modules");
  assert.deepEqual(removeUnusedModules(modules).sort(), ["@napi-rs/canvas", "@napi-rs/canvas-win32-x64-msvc"]);
  assert.ok(existsSync(join(modules, "pdfjs-dist")));
});

test("the reviewed PDF.js distribution keeps its text reader, worker and license", t => {
  const folder = nodeModulesWith(t, ["pdfjs-dist"]);
  const modules = join(folder, "node_modules"), pdf = join(modules, "pdfjs-dist");
  const build = join(pdf, "legacy", "build");
  mkdirSync(build, { recursive: true });
  mkdirSync(join(pdf, "web"));
  writeFileSync(join(pdf, "LICENSE"), "Apache");
  for (const name of ["pdf.mjs", "pdf.worker.mjs", "pdf.min.mjs"]) writeFileSync(join(build, name), name);
  trimPdfDistribution(modules);
  assert.ok(existsSync(join(pdf, "web")), "unknown packages stay complete");
  writeFileSync(join(pdf, "package.json"), JSON.stringify({ name: "pdfjs-dist", version: "6.5.438" }));
  trimPdfDistribution(modules);
  assert.ok(!existsSync(join(pdf, "web")));
  assert.ok(!existsSync(join(build, "pdf.min.mjs")));
  for (const file of ["LICENSE", "legacy/build/pdf.mjs", "legacy/build/pdf.worker.mjs"]) assert.ok(existsSync(join(pdf, file)));
});

test("dependency cleanup leaves a shared node_modules and linked package scopes alone", t => {
  const folder = nodeModulesWith(t, ["@napi-rs/canvas"]);
  const shared = join(folder, "node_modules");
  const keep = join(shared, "@napi-rs/canvas/keep.map");
  writeFileSync(keep, "other checkout");
  const rootLink = join(folder, "root-link"), modules = join(folder, "local");
  const linkKind = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(shared, rootLink, linkKind);
  mkdirSync(modules);
  symlinkSync(join(shared, "@napi-rs"), join(modules, "@napi-rs"), linkKind);
  for (const path of [rootLink, modules]) {
    assert.deepEqual(unusedModuleNames(path), []);
    assert.deepEqual(removeUnusedModules(path), []);
    assert.equal(removeUnusedFiles(path), 0);
    assert.equal(readFileSync(keep, "utf8"), "other checkout");
  }
});

test("source maps and TypeScript files are removed; what Node.js loads stays", t => {
  const folder = nodeModulesWith(t, ["openai/src", "openai/lib"]);
  const modules = join(folder, "node_modules");
  const gone = ["openai/index.js.map", "openai/index.d.ts", "openai/index.d.mts", "openai/lib/a.d.cts", "openai/src/a.ts", "openai/src/b.mts"];
  const kept = ["openai/index.js", "openai/index.mjs", "openai/lib/a.cjs", "openai/package.json", "openai/data.json", "openai/lib/b.node", "openai/tsconfig.json"];
  for (const name of [...gone, ...kept]) writeFileSync(join(modules, name), "x");
  assert.equal(removeUnusedFiles(modules), gone.length);
  for (const name of gone) assert.ok(!existsSync(join(modules, name)), name);
  for (const name of kept) assert.ok(existsSync(join(modules, name)), name);
  assert.equal(removeUnusedFiles(modules), 0);
  assert.equal(removeUnusedFiles(join(folder, "missing")), 0);
});

test("npm ci for an update leaves out Claude Code's bundled binaries", async t => {
  const folder = nodeModulesWith(t, ["@anthropic-ai/claude-agent-sdk", "@anthropic-ai/claude-agent-sdk-win32-x64"]);
  const node = join(folder, "bin", "node");
  mkdirSync(join(folder, "bin", "node_modules", "npm", "bin"), { recursive: true });
  writeFileSync(join(folder, "bin", "node_modules", "npm", "bin", "npm-cli.js"), "");
  const run = () => {
    const child = { once(event, callback) { if (event === "close") setImmediate(() => callback(0)); return child; } };
    return child;
  };
  await installModules(folder, node, run);
  assert.ok(existsSync(join(folder, "node_modules", "@anthropic-ai", "claude-agent-sdk")));
  assert.ok(!existsSync(join(folder, "node_modules", "@anthropic-ai", "claude-agent-sdk-win32-x64")));
});

// The SDK is optional: Orion installs and runs without it, and a lockfile
// that lists it as optional is a new fingerprint, so no archive built before
// #811 (with the binaries) is reused.
test("the Claude Agent SDK is an optional dependency", () => {
  const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  assert.ok(manifest.optionalDependencies?.["@anthropic-ai/claude-agent-sdk"]);
  assert.equal(manifest.dependencies["@anthropic-ai/claude-agent-sdk"], undefined);
});
