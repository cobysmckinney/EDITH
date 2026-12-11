// The probes health checks, host facts and safe changes share
// (src/windows-probes.js): one copy each, every caller keeping its labels.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PENDING_REBOOT_SOURCES, pendingRebootReasons, LOCAL_ADMIN_MEMBERS } from "../src/windows-probes.js";
import * as health from "../src/health.js";
import { FACTS_SCRIPT, collectFacts } from "../src/host-facts.js";

const windows = process.platform === "win32";
const SRC = fileURLToPath(new URL("../src/", import.meta.url));

test("the admin pack has one copy of each probe", () => {
  const copies = (pattern) => readdirSync(SRC).filter((name) => name.endsWith(".js"))
    .filter((name) => pattern.test(readFileSync(join(SRC, name), "utf8"))).sort();
  assert.deepEqual(copies(/RebootPending/), ["windows-probes.js"]);
  assert.deepEqual(copies(/S-1-5-32-544/), ["windows-probes.js"]);
  // ps-session.js is core (run_shell), not the admin pack, so it keeps its own token check.
  assert.deepEqual(copies(/WindowsBuiltInRole\]::Administrator/), ["ps-session.js", "windows-probes.js"]);
});

test("each caller keeps the pending-reboot labels it always stored", () => {
  const uptime = health.BUILTIN_CHECKS.find((check) => check.name === "uptime_reboot").script;
  for (const label of ["'component_based_servicing'", "'windows_update'", "'pending_file_rename'"]) assert.ok(uptime.includes(label), label);
  for (const label of ["'component servicing'", "'windows update'", "'file rename'"]) assert.ok(FACTS_SCRIPT.includes(label), label);
  assert.throws(() => pendingRebootReasons({ windows_update: "x" }), /needs a label for component_based_servicing, pending_file_rename/);
  const quoted = pendingRebootReasons(Object.fromEntries(PENDING_REBOOT_SOURCES.map((source) => [source, "it's"])));
  assert.equal(quoted.split("'it''s'").length - 1, 3, "labels are PowerShell literals");
});

test("PowerShell 7 reads the Administrators group through the WinNT provider, never through the compatibility layer", () => {
  // Get-LocalGroupMember may load through the Windows PowerShell compatibility layer (powershell.exe).
  assert.match(LOCAL_ADMIN_MEMBERS, /if \(\$PSVersionTable\.PSEdition -ne 'Core'\) \{\s*try \{ \$edithList = @\(Get-LocalGroupMember/);
  assert.match(LOCAL_ADMIN_MEMBERS, /if \(-not \$edithRead\) \{[\s\S]*\[ADSI\]\("WinNT:/);
});

test("health checks and host facts read the same reboot reasons and administrators on this machine", { skip: !windows, timeout: 240_000 }, async () => {
  const run = await health.runHealthChecks({ checks: ["uptime_reboot", "local_admins"] });
  const gathered = await collectFacts();
  assert.equal(gathered.error, undefined, gathered.error);
  const byName = Object.fromEntries(run.results.map((result) => [result.name, result]));
  const toFacts = { component_based_servicing: "component servicing", windows_update: "windows update", pending_file_rename: "file rename" };
  assert.deepEqual(gathered.facts.pending_reboot_reasons, byName.uptime_reboot.metrics.pending_reasons.map((reason) => toFacts[reason]));
  assert.equal(gathered.facts.pending_reboot, byName.uptime_reboot.metrics.reboot_pending);
  if (byName.local_admins.status === "ok") {
    assert.deepEqual([...gathered.facts.local_admins].sort(), [...byName.local_admins.items].sort());
    assert.ok(gathered.facts.local_admins.length > 0, "a workstation has at least one administrator");
  }
});
