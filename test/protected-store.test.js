// The DPAPI stores' PowerShell (src/protected-store.js, src/graph/token-store.js)
// runs in Windows PowerShell 5.1 and PowerShell 7 alike. Checked by text and
// with a stand-in child here; the real calls need Windows.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACL_FUNCTION, runWithStdin } from "../src/protected-store.js";
import { createTokenStore } from "../src/graph/token-store.js";
import { powerShellPath } from "../src/windows-system.js";

// Records each start and answers like a script that failed, without running anything.
function recordingSpawn(calls) {
  return (executable, args, options) => {
    calls.push({ executable, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {};
    setImmediate(() => { child.stdout.end(); child.stderr.end("not run in this test"); child.emit("close", 1); });
    return child;
  };
}

const scriptOf = (call) => Buffer.from(call.args[call.args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");

test("the ACL helper uses the instance method in 5.1 and FileSystemAclExtensions in PowerShell 7", () => {
  assert.match(ACL_FUNCTION, /if \(\$item\.PSObject\.Methods\['SetAccessControl'\]\) \{ \$item\.SetAccessControl\(\$acl\) \}/);
  assert.match(ACL_FUNCTION, /\[System\.IO\.FileSystemAclExtensions\]::SetAccessControl\(\$item, \$acl\)/);
  assert.match(ACL_FUNCTION, /Add-Type -AssemblyName System\.IO\.FileSystem\.AccessControl/);
  assert.doesNotMatch(ACL_FUNCTION, /\(Get-Item [^\n]*\)\.SetAccessControl/);
});

test("a store's PowerShell is the resolver's, started by full path without Wingman's keys", async () => {
  const calls = [];
  const saved = process.env.API_KEY;
  process.env.API_KEY = "sk-fixture-not-a-secret";
  try {
    const result = await runWithStdin("Write-Output x", "{}", { spawnProcess: recordingSpawn(calls) });
    assert.equal(result.code, 1);
  } finally { if (saved === undefined) delete process.env.API_KEY; else process.env.API_KEY = saved; }
  assert.equal(calls[0].executable, powerShellPath());
  assert.equal(calls[0].options.env.API_KEY, undefined);
  assert.equal(calls[0].options.env.POWERSHELL_TELEMETRY_OPTOUT, "1");
  assert.equal(calls[0].options.env.POWERSHELL_UPDATECHECK, "Off");
});

test("the Microsoft 365 store loads ProtectedData in either edition, with the same DPAPI call both ways", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "edith-token-store-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const calls = [];
  const store = createTokenStore({ directory, platform: "win32", spawnProcess: recordingSpawn(calls) });
  const record = { cloud: "Global", tenant: "common", client_id: "c", scope: "s", refresh_token: "r", account: { username: "u", name: "n" }, permissions: [] };
  await assert.rejects(store.save(record), /could not be saved/);
  const protect = scriptOf(calls[0]);
  for (const text of [
    "Add-Type -AssemblyName System.Security.Cryptography.ProtectedData",
    "Add-Type -AssemblyName System.Security }",
    "Import-EdithProtectedData\n",
    "[Security.Cryptography.ProtectedData]::Protect($plain, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
  ]) assert.ok(protect.includes(text), text);
  // Only after the PowerShell 7 assembly is not found is 5.1's tried.
  assert.ok(protect.indexOf("System.Security.Cryptography.ProtectedData }") < protect.indexOf("AssemblyName System.Security }"));
});
