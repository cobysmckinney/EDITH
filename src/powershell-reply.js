// The one reply format of the admin pack's PowerShell programs (safe-change
// programs, the UAC launcher, script_test's framework and Pester runs): the
// program prints its result as one line
//
//   EDITH-REPLY:<compressed JSON>
//
// on stdout, after anything else it printed, and Wingman reads the last such
// line. Text printed earlier (a script's own output, or a line that only
// looks like a reply) never wins over the program's own last line.
//
// Results too large for stdout (event logs, check batches, run_remote's
// per-host results) are written to a result.json file instead: see
// src/powershell-json.js and the WinRM transport in src/remote.js.
export const REPLY_MARK = "EDITH-REPLY:";

// A PowerShell statement that prints `expression`'s value as the reply line.
// The line starts on a fresh line, so output written without a newline
// before it cannot hide the mark.
export function psReplyStatement(expression, { depth = 8 } = {}) {
  return `[Console]::Out.Write([Environment]::NewLine + '${REPLY_MARK}' + (ConvertTo-Json -InputObject (${expression}) -Depth ${depth} -Compress) + [Environment]::NewLine)`;
}

function lastReplyLine(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].startsWith(REPLY_MARK)) return lines[index].slice(REPLY_MARK.length);
  }
  return null;
}

export const hasReply = (stdout) => lastReplyLine(stdout) !== null;

// { value } for the last reply line, { missing: true } when there is none,
// or { unreadable: text } when that line is not JSON.
export function readReply(stdout) {
  const line = lastReplyLine(stdout);
  if (line === null) return { missing: true };
  try { return { value: JSON.parse(line) }; } catch { return { unreadable: line.slice(0, 300) }; }
}

// Every readable reply line, in order: a program that replies once per item
// (src/changes-powershell.js targetsProgram). Lines that are not JSON are
// left out.
export function readReplies(stdout) {
  return String(stdout ?? "").split(/\r?\n/).filter((line) => line.startsWith(REPLY_MARK)).flatMap((line) => {
    try { return [JSON.parse(line.slice(REPLY_MARK.length))]; } catch { return []; }
  });
}
