// Safe changes: what a snapshot records and what a rollback restores
// (src/changes.js, src/changes-powershell.js). Registry tests use throwaway
// HKCU:\Software\EDITH-Test-<random> keys. Firewall rules, services and
// scheduled tasks are never created or changed: their generated programs run
// against stand-in cmdlets, and the real system is only read.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const fixture = mkdtempSync(join(tmpdir(), "edith-change-snapshots-"));
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
const originalEnv = { ...process.env };
const originalCwd = process.cwd();
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;

const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const changes = await import("../src/changes.js");

const windows = process.platform === "win32";
const skipWindows = windows ? false : "safe changes are Windows-only";
const run = (script) => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
const testKeys = [];
function newKey() {
  const key = `HKCU:\\Software\\EDITH-Test-${randomBytes(4).toString("hex")}`;
  testKeys.push(key);
  return key;
}

before(() => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n");
});

after(() => {
  if (windows) for (const key of testKeys) run(`Remove-Item -LiteralPath '${key}' -Recurse -Force -ErrorAction SilentlyContinue`);
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

async function planned(plan) {
  const result = await changes.planChange(plan);
  assert.equal(result.error, undefined, JSON.stringify(result));
  return result.id;
}

const recordFile = (id, ...parts) => join(home, ".edith", "changes", id, ...parts);
const readJson = (path) => JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));

// ---------------------------------------------------------------------------
// Registry paths: "/" inside a key name

test("a registry path keeps a / that is part of a key name", () => {
  const normalize = changes.normalizeRegistryPath;
  assert.deepEqual(normalize("HKLM:\\SYSTEM\\CurrentControlSet\\Control\\SecurityProviders\\SCHANNEL\\Ciphers\\RC4 128/128"), {
    hive: "HKLM", subkey: "SYSTEM\\CurrentControlSet\\Control\\SecurityProviders\\SCHANNEL\\Ciphers\\RC4 128/128",
    reg_path: "HKLM\\SYSTEM\\CurrentControlSet\\Control\\SecurityProviders\\SCHANNEL\\Ciphers\\RC4 128/128",
  });
  assert.equal(normalize("HKEY_CLASSES_ROOT\\MIME\\Database\\Content Type\\application/json").subkey, "MIME\\Database\\Content Type\\application/json");
  assert.equal(normalize("Registry::HKEY_CURRENT_USER\\Software\\A/B\\").subkey, "Software\\A/B");
  // A path written with no backslash at all uses "/" as its separator.
  assert.equal(normalize("HKEY_LOCAL_MACHINE/SOFTWARE/Policies/X/").reg_path, "HKLM\\SOFTWARE\\Policies\\X");
  assert.equal(normalize("HKCU:/Software/X").reg_path, "HKCU\\Software\\X");
});

test("a key whose name contains / is snapshotted and restored, not a different key", { skip: skipWindows }, async () => {
  const parent = newKey();
  const subkey = `${parent.replace("HKCU:\\", "")}\\RC4 128/128`;
  const key = `${parent}\\RC4 128/128`;
  const dotnet = (body) => run(`$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${subkey}'); try { ${body} } finally { $k.Close() }`);
  assert.equal(dotnet("$k.SetValue('Enabled', 1, 'DWord')").status, 0);
  const enabled = () => dotnet("$k.GetValue('Enabled')").stdout.trim();

  const id = await planned({ title: "Disable RC4", reason: "test", targets: [{ type: "registry", path: key }],
    apply_script: `$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${subkey}'); $k.SetValue('Enabled', 0, 'DWord'); $k.Close()`,
    verify_script: `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${subkey}'); if ($k.GetValue('Enabled') -eq 0) { exit 0 } else { exit 1 }` });
  const applied = await changes.applyChange({ id });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.equal(readJson(recordFile(id, "before", "t0-registry.json")).exists, true, "the before snapshot found the key");
  assert.deepEqual(applied.diff.targets[0].details, [{ field: "[(key)] Enabled", before: "DWord: 1", after: "DWord: 0" }]);
  assert.equal(enabled(), "0");

  const rolled = await changes.rollbackChange({ id });
  assert.equal(rolled.status, "rolled_back", JSON.stringify(rolled));
  assert.equal(enabled(), "1", "the value is back");
  // Read through .NET: PowerShell's registry provider cannot tell "/" from "\".
  const subkeys = run(`$p = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${parent.replace("HKCU:\\", "")}'); $p.GetSubKeyNames() -join '|'; $p.Close()`).stdout.trim();
  assert.equal(subkeys, "RC4 128/128", "no RC4 128\\128 key was made");
});
