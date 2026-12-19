import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspaceDisk } from "../scripts/workspace-disk.js";
import { temporaryFolder } from "./helpers/fixture-home.js";

function checkout(t) {
  const root = temporaryFolder("orion-workspace-disk-", t);
  const modules = join(root, "node_modules");
  const packages = {};
  writeFileSync(join(root, ".git"), "worktree");
  function install(name, { version = "1", locked = true, optional = true } = {}) {
    const path = join(modules, name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "package.json"), JSON.stringify({ name, version }));
    writeFileSync(join(path, "file.map"), "developer source map");
    if (locked) packages["node_modules/" + name] = { version: "1", optional };
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ name: "orion", packages }));
    return path;
  }
  return { root, modules, install };
}

test("the workspace report only removes matching optional binaries on explicit request", t => {
  const { root, modules, install } = checkout(t);
  const binaries = ["@anthropic-ai/claude-agent-sdk-win32-x64", "@napi-rs/canvas", "@napi-rs/canvas-win32-x64-msvc"];
  for (const name of binaries) install(name);
  const keep = [
    install("@anthropic-ai/claude-agent-sdk"), install("@anthropic-ai/sdk"), install("pdfjs-dist"),
    install("@napi-rs/canvas-other", { locked: false }), install("@napi-rs/canvas-test", { optional: false }),
    install("@anthropic-ai/claude-agent-sdk-linux-x64", { version: "local" }),
  ];
  const cache = join(root, "release/cache");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "keep.zip"), "cache");
  const before = workspaceDisk(root);
  assert.deepEqual(before.removed, []);
  assert.deepEqual(before.unused.map(({ name }) => name).sort(), binaries);
  assert.equal(before.folders.find(({ name }) => name === "release").bytes, 5);
  for (const name of binaries) assert.ok(existsSync(join(modules, name)));
  assert.throws(() => workspaceDisk(root, ["--prune-unused", "../anything"]), /Usage/);
  const run = workspaceDisk(root, ["--prune-unused"]);
  assert.deepEqual(run.removed.sort(), binaries);
  for (const name of binaries) assert.ok(!existsSync(join(modules, name)));
  for (const folder of keep) assert.equal(readFileSync(join(folder, "file.map"), "utf8"), "developer source map");
  assert.equal(readFileSync(join(cache, "keep.zip"), "utf8"), "cache");
  const after = workspaceDisk(root, ["--prune-unused"]);
  assert.deepEqual(after.removed, []);
  assert.equal(before.folders[0].bytes - after.folders[0].bytes, before.unused.reduce((sum, item) => sum + item.bytes, 0));
});

test("the workspace command ignores linked packages and output folders and refuses installed copies", t => {
  const other = temporaryFolder("orion-other-checkout-", t);
  assert.throws(() => workspaceDisk(other, ["--prune-unused"]), /source checkout/);
  const { root, modules, install } = checkout(t);
  const binary = "@anthropic-ai/claude-agent-sdk-win32-x64";
  const target = join(other, "tools");
  mkdirSync(target);
  writeFileSync(join(target, "package.json"), JSON.stringify({ name: binary, version: "1" }));
  const link = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(other, join(root, "eval"), link);
  mkdirSync(join(other, "results"));
  install("@anthropic-ai/claude-agent-sdk");
  symlinkSync(target, join(modules, binary), link);
  writeFileSync(join(root, "package-lock.json"), JSON.stringify({
    name: "orion", packages: { ["node_modules/" + binary]: { optional: true, version: "1" } },
  }));
  const report = workspaceDisk(root, ["--prune-unused"]);
  assert.deepEqual(report.removed, []);
  assert.deepEqual(report.folders.map(({ name }) => name), ["node_modules"]);
  assert.ok(existsSync(join(modules, binary, "package.json")));
  assert.ok(existsSync(join(target, "package.json")));
});
