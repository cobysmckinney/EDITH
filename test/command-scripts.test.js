// The script files a command runs (src/command-scripts.js) when pwsh is
// given a folder to start in or a script by position. The wider cases are
// in test/approval-rules.test.js.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandScripts } from "../src/command-scripts.js";
import { canonicalPath } from "../src/paths.js";
import { removeTree } from "./helpers/fixture-home.js";

// Test the original spelling of TEMP as well as its expanded Windows path.
const root = mkdtempSync(join(tmpdir(), "orion-command-scripts-"));
after(() => removeTree(root));
const chat = join(root, "chat");
const evil = join(root, "evil");
for (const folder of [chat, evil]) mkdirSync(folder);
writeFileSync(join(chat, "run.ps1"), "Get-Date");
writeFileSync(join(evil, "run.ps1"), "Stop-Computer");
writeFileSync(join(chat, "x.ps1"), "Get-Date");
const key = (path) => canonicalPath(path).replace(/\\/g, "/");
const found = (command, shell) => {
  const scripts = commandScripts(command, chat, shell);
  return scripts && Object.keys(scripts).sort();
};

for (const shell of ["bash", "powershell"]) {
  test(`pwsh -WorkingDirectory: the command text's files are found from that folder (${shell})`, () => {
    // bash drops the backslashes of an unquoted Windows path: write it with slashes there.
    const path = shell === "bash" ? evil.replace(/\\/g, "/") : evil;
    const evilText = /\s/.test(path) ? `"${path}"` : path;
    assert.deepEqual(found(`pwsh -wd ${evilText} -c ./run.ps1`, shell), [key(join(evil, "run.ps1"))]);
    assert.deepEqual(found(`pwsh -wd "${realpathSync.native(evil)}" -c ./run.ps1`, shell), [key(join(evil, "run.ps1"))]);
    assert.deepEqual(found("pwsh -WorkingDirectory ../evil -Command ./run.ps1", shell), [key(join(evil, "run.ps1"))]);
    // A script file may be found from either folder: both are recorded.
    assert.deepEqual(found("pwsh -wd ../evil -File run.ps1", shell), [key(join(chat, "run.ps1")), key(join(evil, "run.ps1"))].sort());
    // A folder that is not written out, or a relative one after cd, cannot be followed.
    assert.equal(found("pwsh -wd $d -c ./run.ps1", shell), null);
    assert.equal(found(`cd sub; pwsh -wd ${evilText} -c ./run.ps1`, shell), null);
    // Without -WorkingDirectory nothing changes.
    assert.deepEqual(found("pwsh -c ./run.ps1", shell), [key(join(chat, "run.ps1"))]);
  });

  test(`a script given to pwsh by position is recorded like -File (${shell})`, () => {
    assert.deepEqual(found("pwsh x.ps1", shell), [key(join(chat, "x.ps1"))]);
    assert.deepEqual(found("pwsh -NoProfile ./x.ps1", shell), [key(join(chat, "x.ps1"))]);
    assert.deepEqual(found("pwsh -ExecutionPolicy Bypass x.ps1", shell), [key(join(chat, "x.ps1"))]);
  });

  test(`pwsh options that hide what runs leave the scripts unknown (${shell})`, () => {
    assert.equal(found("pwsh -cwa '& $args[0]' ./run.ps1", shell), null);
    assert.equal(found("pwsh -Frobnicate x ./run.ps1", shell), null);
  });
}
