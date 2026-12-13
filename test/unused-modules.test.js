import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeUnusedModules } from "../src/update/unused-modules.js";
import { installModules } from "../src/update/updater.js";

const root = new URL("../", import.meta.url);

function nodeModulesWith(names) {
  const folder = mkdtempSync(join(tmpdir(), "wingman-unused-"));
  for (const name of names) {
    mkdirSync(join(folder, "node_modules", name), { recursive: true });
    writeFileSync(join(folder, "node_modules", name, "package.json"), "{}");
  }
  return folder;
}

// #811: Claude Code is the user's own install, so the dependencies archive
// and npm ci leave out the SDK's bundled copies of it.
test("Claude Code's bundled binaries are removed; the SDK and everything else stay", () => {
  const folder = nodeModulesWith(["@anthropic-ai/claude-agent-sdk", "@anthropic-ai/claude-agent-sdk-win32-x64",
    "@anthropic-ai/claude-agent-sdk-linux-x64-musl", "@anthropic-ai/sdk", "openai"]);
  try {
    const modules = join(folder, "node_modules");
    assert.deepEqual(removeUnusedModules(modules).sort(),
      ["@anthropic-ai/claude-agent-sdk-linux-x64-musl", "@anthropic-ai/claude-agent-sdk-win32-x64"]);
    for (const kept of ["@anthropic-ai/claude-agent-sdk", "@anthropic-ai/sdk", "openai"]) assert.ok(existsSync(join(modules, kept)), kept);
    assert.deepEqual(removeUnusedModules(modules), []);
    assert.deepEqual(removeUnusedModules(join(folder, "missing")), []);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("npm ci for an update leaves out Claude Code's bundled binaries", async () => {
  const folder = nodeModulesWith(["@anthropic-ai/claude-agent-sdk", "@anthropic-ai/claude-agent-sdk-win32-x64"]);
  try {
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
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

// The SDK is optional: Wingman installs and runs without it, and a lockfile
// that lists it as optional is a new fingerprint, so no archive built before
// #811 (with the binaries) is reused.
test("the Claude Agent SDK is an optional dependency", () => {
  const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  assert.ok(manifest.optionalDependencies?.["@anthropic-ai/claude-agent-sdk"]);
  assert.equal(manifest.dependencies["@anthropic-ai/claude-agent-sdk"], undefined);
});
