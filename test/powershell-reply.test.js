// The admin pack's one PowerShell reply format (src/powershell-reply.js).
import test from "node:test";
import assert from "node:assert/strict";
import { REPLY_MARK, psReplyStatement, readReply, hasReply } from "../src/powershell-reply.js";
import { powerShellHost } from "../src/windows-system.js";
import { spawnPowerShellSync } from "./powershells.js";

// The PowerShell Wingman starts here (CI's fallback step runs this file with
// PowerShell 7 hidden, so Windows PowerShell 5.1 is covered too).
const host = powerShellHost();
const unavailable = process.platform !== "win32" ? "Windows only" : !host.installed && `no ${host.label}`;

test("the last reply line wins, and only a line that starts with the mark counts", () => {
  const stdout = [
    "script output",
    `${REPLY_MARK}{"ok":false,"error":"printed by the script"}`,
    `not a reply ${REPLY_MARK}{"ok":"inline"}`,
    `${REPLY_MARK}{"ok":true,"result":[1,2]}`,
    "",
  ].join("\r\n");
  assert.deepEqual(readReply(stdout), { value: { ok: true, result: [1, 2] } });
  assert.equal(hasReply(stdout), true);
  assert.deepEqual(readReply("no reply here\n"), { missing: true });
  assert.equal(hasReply(`text ${REPLY_MARK}{}`), false);
  assert.deepEqual(readReply(`${REPLY_MARK}{"ok":tr`), { unreadable: '{"ok":tr' });
  assert.deepEqual(readReply(undefined), { missing: true });
});

test("a PowerShell program's reply comes back exact, after output without a newline", { skip: unavailable, timeout: 60_000 }, () => {
  const script = [
    "[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false",
    `[Console]::Out.Write('no newline ${REPLY_MARK}{"fake":true}')`,
    `$value = @{ ok = $true; text = 'John' + [char]0x2019 + 's "Files" $(x) ' + [char]0xFC; list = @(1); nested = @{ a = @{ b = @{ c = 'deep' } } } }`,
    psReplyStatement("$value"),
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const run = spawnPowerShellSync(host, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { encoding: "utf8" });
  const reply = readReply(run.stdout);
  assert.ok(reply.value, `${run.stdout} ${run.stderr}`);
  assert.deepEqual(reply.value, { ok: true, text: "John’s \"Files\" $(x) ü", list: [1], nested: { a: { b: { c: "deep" } } } });
});
