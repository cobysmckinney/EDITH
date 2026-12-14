// Flags known-dangerous run_shell commands so they always need the user's
// approval ("flag risky only": everything not matched here is left to the
// normal approval settings).
//
// classifyCommand(command, { shell, cwd, workspace }) returns
//   { risky: boolean, findings: [{ category, label, reason }] }
// shell is "powershell" (default on Windows), "bash" (default elsewhere) or
// "cmd". cwd is the command's working directory and workspace the Wingman
// workspace; both default to the agent's working directory (src/workspace.js).
//
// How it works: a light shell-aware scanner splits the command into simple
// commands (on ; | & && || newlines, and into the bodies of ( ), $( ), { }
// and bash backticks), removes quoting and escapes (PowerShell backticks,
// bash backslashes, cmd carets), and matches each command name and its
// arguments against small rule tables. A few patterns that span commands
// (download | iex, SendKeys, user32 P/Invoke...) are matched against a
// flattened, lowercased copy of the whole text. Nested shells
// (cmd /c, pwsh -Command, -CommandWithArgs, -EncodedCommand, bash -c) are
// classified recursively, in the folder -WorkingDirectory names; pwsh's
// options are matched by abbreviation as PowerShell 7 matches them, and an
// option it does not know before a word is reported as not fully checked.
// A command handed to a launcher is classified the same way: Start-Process
// with its -ArgumentList (in its -WorkingDirectory), cmd's start, eval, the
// remote command of ssh, wmic process call create, and what a shell reads
// from standard input (a here-document, a here-string, the text echoed into
// "| sh").
//
// Tradeoffs, chosen for precision:
// - Only command positions are matched, so "rm -rf" inside a quoted
//   Write-Output/echo argument is not flagged. The flattened-text patterns are
//   distinctive API or tool names (SendKeys, keybd_event, mimikatz...), which
//   are flagged even inside strings.
// - Deleting one file inside the workspace without -Recurse/-Force is NOT
//   flagged (Wingman's own delete tool exists and normal approvals apply).
//   Recursive or forced deletes, and deletes outside the workspace or of
//   drive roots, profile or system folders, are.
// - A delete that takes its targets from the pipeline (gci x | Remove-Item,
//   gci x | % { Remove-Item $_ }, find x | xargs rm) is judged by the file
//   listing that feeds it, as if the listed path were its own argument. When
//   something other than a file listing feeds it, the targets are unknown
//   and the delete is flagged.
// - Paths held in variables ($p, %X%) cannot be resolved and are not treated
//   as outside the workspace; a script file run by name (-File x.ps1, ./x.sh)
//   is not inspected here (on Windows, script-check.js parses .ps1 files a
//   command runs and feeds them to classifyParsedCommands below).
// - Heavier obfuscation is caught by the "dynamic code" rules (iex on a
//   non-literal, [scriptblock]::Create, & (gcm ...), & "$built"), not by
//   evaluating it. The same goes for an interpreter fed another command's
//   output (cat x | sh) and eval of a variable: what runs is not in the
//   command, so it is flagged.
// - "& $v" and ". $v" are judged by what the same command sets $v to: a
//   constant ($exe = 'C:\x\tool.exe') is classified as the command it names;
//   a built name ($c = 'Stop-' + 'Computer', +=, Set-Variable c, $_; with
//   the parser also a foreach over a computed list or a parameter) is
//   dynamic code. A $v the command does not set at all is NOT flagged: it
//   is the normal way to run a path kept from an earlier call, and the
//   classifier does not follow the session's state from call to call.
// - A chat keeps one PowerShell session, so the classifier flags what
//   changes later calls: alias definitions (Set-Alias, $alias:x =),
//   $PSDefaultParameterValues named anywhere, and (with the parser, which
//   can look names up) a function named like an existing command. A
//   function under a new name that forwards its arguments to another
//   command (function f { Remove-Item @args }) is not flagged: its later
//   call "f x -Recurse" is judged as the unknown command f.
// - A command run on another machine through ssh is classified like a local
//   one, except that every delete there is outside the workspace. The hosts
//   and read-only policy of run_remote are not applied to it.
import { workspaceDirectory } from "./workspace.js";
import { win32, posix } from "node:path";
import { homedir } from "node:os";
import { dataFolderNamePattern } from "./data-dir.js";
import { ipCommandProblem } from "./command-verbs.js";

export const RISK_CATEGORIES = Object.freeze({
  destructive: "Destructive file operation",
  system_config: "System configuration change",
  process_power: "Process or power control",
  privilege: "Privilege escalation",
  remote_code: "Download-and-run or obfuscated code",
  credentials: "Credentials and secrets",
  accounts: "User accounts",
  git_data_loss: "Git data loss",
  network_exposure: "Network exposure",
  desktop_takeover: "Desktop takeover",
});

export const TAKEOVER_LABEL = "Takes control of your screen/keyboard (launches or focuses apps / sends input)";
const SCREEN_LABEL = "Captures your screen (screenshot/OCR)";
const PIPED_DELETE_LABEL = "Deletes files named by the pipeline";
const MAX_DEPTH = 4;
const MAX_COMMAND_CHARS = 200_000;
// A command the classifier could not read to its end is not a safe command.
export const UNREAD_LABEL = "Could not be fully checked";
// What runs is not written in the command: built, fetched or read at run time.
const DYNAMIC_LABEL = "Runs dynamically built code";
// A chat keeps one PowerShell session, so what a command defines there
// (an alias, a function under a command's name, default parameters) changes
// what a later, harmless-looking command runs or does (#903).
const REDEFINES_LABEL = "Redefines commands or their defaults";

export function defaultShell(platform = process.platform) {
  return platform === "win32" ? "powershell" : "bash";
}

// ---------------------------------------------------------------------------
// Scanner

const ESCAPE = { powershell: "`", bash: "\\", cmd: "^" };
const POWERSHELL_DASHES = "\u2013\u2014\u2015";

// Splits text into simple commands. Each command is { tokens: [{ value,
// quoted }], redirects: [target] }. Bracketed bodies become commands of
// their own; the enclosing command keeps a "(...)" placeholder token.
// A command that receives pipeline input also has upstream: the commands
// before it in its pipeline, first to last (built when read: a pipeline is
// a chain of links its commands share, so a long one costs no copies). A
// command inside the block of a piped command has blockInput: the pipeline that block is run for. A bash
// command given a here-document or here-string has inputs: [{ text, quoted }].
// A token that holds a bracketed body also has bodies: the text between the
// brackets, so an argument written as @('/c', 'del x') can still be read.
// Every token has start and end: where it is written in text, and every
// command has redirectSpans, the same for its redirect targets (for the
// readers that look at how a word was written, src/read-only-commands.js).
// A token after "<" has source: true (a file the command reads), digits
// right before ">" or "<" have descriptor: true (2>file names stream 2).
// A quoted token has quotedFrom: how much of its value was written before
// its first quote (13 for -LiteralPath:'C:\x').
// A command after a single "&" (PowerShell's call operator) has called: true.
//
// This is the one shell tokenizer: the read-only check (readBashCommands)
// and the files an approval rule pins (src/command-scripts.js) read its
// output, so a fix here reaches all three.
//
// Text that is data is skipped as data: the body of a bash here-document, a
// PowerShell here-string, a $'…' string. Scanned as code, one apostrophe in
// such a body opened a "string" that swallowed every command after it. The
// result's `incomplete` is true when a quote or here-string never closes:
// what follows could not be read, and the caller must not treat it as safe.
export function scanCommands(text, shell = defaultShell()) {
  const out = [];
  const escape = ESCAPE[shell] ?? "`";
  const frames = [newFrame("")];
  // PowerShell reads the typographic quotes as quote characters.
  if (shell === "powershell") text = text.replace(/[‘’‚‛]/g, "'").replace(/[“”„]/g, '"');
  let quote = null;
  let i = 0;
  let incomplete = false;
  const heredocs = [];
  // Code inside data that still runs: $( ) and backticks in a here-document
  // with an unquoted delimiter, $( ) in a double-quoted here-string.
  const scanInner = (inner) => {
    const commands = scanCommands(inner, shell);
    incomplete ||= commands.incomplete || endsInsideCase(inner, shell);
    out.push(...commands);
  };
  const scanSubstitutions = (body) => { for (const inner of substitutions(body, shell)) scanInner(inner); };
  const frame = () => frames[frames.length - 1];
  const endToken = (descriptor = false) => {
    const f = frame();
    if (f.started) {
      if (f.redirectNext) { f.redirects.push(f.tok); f.redirectSpans.push({ start: f.tokStart, end: i }); f.redirectNext = false; }
      else if (f.inputNext) { f.inputs.push({ text: f.tok, quoted: f.quoted }); f.inputNext = false; }
      else {
        const token = f.bodies.length ? { value: f.tok, quoted: f.quoted, bodies: f.bodies } : { value: f.tok, quoted: f.quoted };
        Object.defineProperties(token, { start: { value: f.tokStart }, end: { value: i } });
        if (f.quoted) Object.defineProperty(token, "quotedFrom", { value: f.quotedFrom });
        if (f.sourceNext) Object.defineProperty(token, "source", { value: true });
        if (descriptor) Object.defineProperty(token, "descriptor", { value: true });
        f.tokens.push(token);
      }
      f.sourceNext = false;
    }
    f.tok = ""; f.started = false; f.quoted = false; f.quotedFrom = 0; f.bodies = [];
  };
  // The token being read has a quoted part from here on.
  const quoteToken = (f) => {
    if (!f.quoted) f.quotedFrom = f.tok.length;
    f.started = true; f.quoted = true;
  };
  // piped: the command ends at a "|" and feeds the next one. A line that ends
  // with "|" continues on the next line (keepPipeline).
  const endCommand = (piped = false, keepPipeline = false) => {
    endToken();
    const f = frame();
    if (f.tokens.length || f.redirects.length || f.inputs.length) {
      const command = { tokens: f.tokens, redirects: f.redirects };
      Object.defineProperty(command, "redirectSpans", { value: f.redirectSpans });
      if (f.inputs.length) command.inputs = f.inputs;
      if (f.called) Object.defineProperty(command, "called", { value: true });
      if (f.pipeline) linkPipeline(command, "upstream", f.pipeline);
      if (f.blockInput) linkPipeline(command, "blockInput", f.blockInput);
      out.push(command);
      f.pipeline = piped ? { command, previous: f.pipeline, length: (f.pipeline?.length ?? 0) + 1 } : null;
    } else if (!keepPipeline) f.pipeline = null;
    f.tokens = []; f.redirects = []; f.redirectSpans = []; f.inputs = []; f.redirectNext = false; f.inputNext = false; f.sourceNext = false; f.called = false;
  };
  // The enclosing token stays open, so "$(...)" remains one token. Inside the
  // block of a piped command ("... | ForEach-Object { ... }") the pipeline is
  // what $_ stands for.
  const open = (closer) => {
    const outer = frame();
    const inner = newFrame(closer);
    inner.blockInput = outer.pipeline ?? outer.blockInput;
    inner.start = i + 1;
    frames.push(inner);
  };
  // A backtick body is a substitution like $( ), and its placeholder says so:
  // "`which tool` x" runs what the substitution prints, "(cd x; ls)" does not.
  const close = () => {
    endCommand();
    const closed = frames.pop();
    const body = text.slice(closed.start, i);
    const f = frame();
    f.tok += closed.closer === "`" ? "$(...)" : "(...)"; f.started = true; f.bodies.push(body);
  };
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    const f = frame();
    if (!f.started) f.tokStart = i;
    if (quote === "'") {
      if (c === "'" && shell === "powershell" && next === "'") { f.tok += "'"; i += 2; continue; }
      if (c === "'") quote = null; else f.tok += c;
      i++; continue;
    }
    if (quote === '"') {
      if (shell === "bash" && c === "\\" && (next === "\n" || next === "\r")) { i += lineBreakLength(text, i + 1) + 1; continue; }
      // bash: a backslash in double quotes escapes only $ ` " \ (and a line
      // break, above); before anything else it is kept.
      if (shell !== "cmd" && c === escape && next !== undefined && (shell !== "bash" || '$`"\\'.includes(next))) { f.tok += next; i += 2; continue; }
      if (c === '"' && shell === "powershell" && next === '"') { f.tok += '"'; i += 2; continue; }
      if (c === '"') { quote = null; i++; continue; }
      // $( ) inside double quotes still runs: scan its body as a command.
      if (shell !== "cmd" && c === "$" && next === "(") {
        const end = matchingParen(text, i + 1);
        scanInner(text.slice(i + 2, end));
        f.tok += "(...)"; i = end + 1; continue;
      }
      // So does a bash backtick substitution.
      if (shell === "bash" && c === "`") {
        const end = closingBacktick(text, i + 1);
        scanInner(backtickBody(text.slice(i + 1, end)));
        if (end >= text.length) incomplete = true;
        f.tok += "(...)"; i = end + 1; continue;
      }
      f.tok += c; i++; continue;
    }
    // @' … '@ and @" … "@ : the opener ends its line, the closer starts one.
    if (shell === "powershell" && c === "@" && (next === "'" || next === '"')) {
      const lineEnd = text.indexOf("\n", i + 2);
      if (lineEnd >= 0 && text.slice(i + 2, lineEnd).trim() === "") {
        const closer = `\n${next}@`;
        const end = text.indexOf(closer, lineEnd);
        const body = text.slice(lineEnd + 1, end < 0 ? text.length : end);
        if (next === '"') scanSubstitutions(body);
        if (end < 0) incomplete = true;
        quoteToken(f); f.tok += body;
        i = end < 0 ? text.length : end + closer.length; continue;
      }
    }
    // $'it\'s' : backslash escapes, so \' does not end the string.
    if (shell === "bash" && c === "$" && next === "'") {
      quoteToken(f);
      let j = i + 2;
      while (j < text.length && text[j] !== "'") {
        if (text[j] === "\\" && j + 1 < text.length) { f.tok += text[j + 1]; j += 2; } else f.tok += text[j++];
      }
      if (j >= text.length) incomplete = true;
      i = j + 1; continue;
    }
    // cmd <<< word : the word is the command's input.
    if (shell === "bash" && c === "<" && next === "<" && text[i + 2] === "<") { endToken(); f.inputNext = true; i += 3; continue; }
    // cmd <<EOF : the lines after this one, up to EOF, are the command's input.
    if (shell === "bash" && c === "<" && next === "<" && text[i + 2] !== "<") {
      const heredoc = heredocStart(text, i + 2);
      if (heredoc) {
        endToken();
        heredoc.input = { text: "", quoted: heredoc.quoted };
        f.inputs.push(heredoc.input);
        heredocs.push(heredoc); i = heredoc.end; continue;
      }
    }
    if (c === "\n" && heredocs.length) {
      endCommand();
      i++;
      for (const heredoc of heredocs.splice(0)) {
        const { body, end } = heredocBody(text, i, heredoc);
        heredoc.input.text = body;
        if (!heredoc.quoted) scanSubstitutions(body);
        i = end;
      }
      continue;
    }
    if (c === escape && next !== undefined) {
      // bash and cmd join the two lines into one word; in PowerShell a
      // backtick before a line break separates words.
      if (next === "\n" || next === "\r") { if (shell === "powershell") endToken(); i += lineBreakLength(text, i + 1) + 1; continue; }
      f.tok += next; f.started = true; i += 2; continue;
    }
    if (c === "'" && shell !== "cmd") { quote = "'"; quoteToken(f); i++; continue; }
    if (c === '"') { quote = '"'; quoteToken(f); i++; continue; }
    if (c === "#" && !f.started && shell !== "cmd") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === "<" && next === "#" && shell === "powershell") {
      const end = text.indexOf("#>", i + 2);
      i = end < 0 ? text.length : end + 2; continue;
    }
    if (c === " " || c === "\t") { endToken(); i++; continue; }
    if (c === "|") {
      const or = next === "|";
      endCommand(!or);
      i += or || (next === "&" && shell === "bash") ? 2 : 1;
      continue;
    }
    if (c === "\n" || c === "\r") { endCommand(false, true); i++; continue; }
    // bash: "&>file" and "&>>file" send both streams of this command to a file.
    if (c === "&" && next === ">" && shell === "bash") {
      endToken();
      i += text[i + 2] === ">" ? 3 : 2;
      frame().redirectNext = true;
      continue;
    }
    if (c === ";" || c === "&") {
      endCommand();
      // A single "&" before a command: PowerShell's call operator.
      frame().called = c === "&" && next !== "&" && text[i - 1] !== "&";
      i++; continue;
    }
    if (c === ">" || (c === "<" && next !== "(")) {
      endToken(f.started && !f.quoted && /^\d+$/.test(f.tok));
      i++;
      // ">>" appends; "<>" opens the file for reading and writing.
      const writes = c === ">" || text[i] === ">";
      if (text[i] === ">") i++;
      // bash: ">|" writes the file even under noclobber.
      if (text[i] === "|" && shell === "bash") i++;
      if (text[i] === "&") {
        i++;
        // bash: ">& file" with spaces is still the file both streams go to.
        while (shell === "bash" && (text[i] === " " || text[i] === "\t")) i++;
        let end = i;
        while (/\d/.test(text[end] ?? "")) end++;
        if (end === i && text[end] === "-") end++;
        // 2>&1 and >&- name a stream. In bash a longer word after >& is one
        // word, a file to write ("2>&1#;rm x" is not a comment): read it as
        // a redirect target. PowerShell ends the operator at the digits.
        if (shell !== "bash" || end >= text.length || /[\s;|&<>()]/.test(text[end])) { i = end; continue; }
      }
      frame().redirectNext = writes;
      frame().sourceNext = !writes;
      continue;
    }
    if (c === "$" && next === "{" && shell !== "cmd") {
      // ${HOME}, ${env:USERPROFILE}: a variable name, not a block. In bash it
      // can hold a default that runs: ${x:-$(command)}, ${x:-`command`}.
      const end = shell === "bash" ? closingBrace(text, i + 2) : text.indexOf("}", i);
      const name = text.slice(i + 2, end < 0 ? text.length : end);
      if (shell === "bash") scanSubstitutions(name);
      if (end < 0) incomplete = true;
      f.tok += `$${name}`; f.started = true; i = end < 0 ? text.length : end + 1; continue;
    }
    if (shell !== "cmd" && (c === "(" || c === "{")) { open(c === "(" ? ")" : "}"); i++; continue; }
    if (shell === "cmd" && c === "(") { open(")"); i++; continue; }
    if ((c === ")" || c === "}") && frames.length > 1 && frame().closer === c) { close(); i++; continue; }
    if (c === "`" && shell === "bash") {
      if (frame().closer === "`") close(); else open("`");
      i++; continue;
    }
    // PowerShell reads an en dash, em dash or horizontal bar at the start of a
    // word as the dash of a parameter: "–Recurse" is -Recurse.
    f.tok += shell === "powershell" && !f.started && POWERSHELL_DASHES.includes(c) ? "-" : c;
    f.started = true; i++;
  }
  while (frames.length > 1) close();
  endCommand();
  // cmd has no closing-quote rule: an odd quote there is ordinary text.
  out.incomplete = incomplete || (quote !== null && shell !== "cmd");
  return out;
}

// Gives a scanned command a property that lists the commands of a pipeline
// link, first to last, built each time it is read. The command that feeds
// this one is kept as feeder (not enumerable: it is the scanner's own).
function linkPipeline(command, property, link) {
  Object.defineProperty(command, property, { enumerable: true, get: () => pipelineCommands(link) });
  if (property === "upstream") Object.defineProperty(command, "feeder", { value: link.command });
}

function pipelineCommands(link) {
  const commands = new Array(link.length);
  for (let at = link; at; at = at.previous) commands[at.length - 1] = at.command;
  return commands;
}

function newFrame(closer) {
  return { closer, tokens: [], redirects: [], tok: "", started: false, quoted: false, quotedFrom: 0, redirectNext: false, pipeline: null, blockInput: null,
    inputs: [], inputNext: false, bodies: [], start: 0, tokStart: 0, redirectSpans: [], sourceNext: false, called: false };
}

// 2 for a CRLF at text[index], otherwise 1.
const lineBreakLength = (text, index) => (text[index] === "\r" && text[index + 1] === "\n" ? 2 : 1);

// The delimiter after "<<": { word, quoted, dash, end }, or null. A quoted or
// escaped delimiter ('EOF', "EOF", \EOF) makes the body literal text.
function heredocStart(text, start) {
  let i = start;
  const dash = text[i] === "-";
  if (dash) i++;
  while (text[i] === " " || text[i] === "\t") i++;
  let word = "";
  let quoted = false;
  while (i < text.length && !/[\s;|&<>()]/.test(text[i])) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const close = text.indexOf(c, i + 1);
      if (close < 0) return null;
      word += text.slice(i + 1, close); quoted = true; i = close + 1;
    } else if (c === "\\" && i + 1 < text.length) { word += text[i + 1]; quoted = true; i += 2; }
    else { word += c; i++; }
  }
  return word ? { word, quoted, dash, end: i } : null;
}

// The here-document's lines from `start` to the line that is the delimiter
// alone (<<- allows leading tabs), or to the end of the text.
function heredocBody(text, start, { word, dash }) {
  let i = start;
  while (i < text.length) {
    let lineEnd = text.indexOf("\n", i);
    if (lineEnd < 0) lineEnd = text.length;
    const line = text.slice(i, lineEnd).replace(/\r$/, "");
    if ((dash ? line.replace(/^\t+/, "") : line) === word) return { body: text.slice(start, i), end: Math.min(lineEnd + 1, text.length) };
    i = lineEnd + 1;
  }
  return { body: text.slice(start), end: text.length };
}

// The bodies of $( ) and, in bash, `…` inside text that is otherwise data.
function substitutions(body, shell) {
  const found = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\" && shell === "bash") { i++; continue; }
    if (body[i] === "$" && body[i + 1] === "(") {
      const end = matchingParen(body, i + 1);
      found.push(body.slice(i + 2, end));
      i = end;
    } else if (body[i] === "`" && shell === "bash") {
      const end = closingBacktick(body, i + 1);
      found.push(backtickBody(body.slice(i + 1, end)));
      i = end;
    }
  }
  return found;
}

// The index of the backtick that closes a substitution opened before
// `start`, or text.length when there is none. \` is a nested one's.
function closingBacktick(text, start) {
  for (let i = start; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "`") return i;
  }
  return text.length;
}

// Inside backticks a backslash is dropped before $ ` and \, so \` opens a
// nested substitution.
const backtickBody = (body) => body.replace(/\\([$`\\])/g, "$1");

// The index of the "}" that closes a ${ whose text starts at `start`, or -1.
// Only ${ nests; substitutions and quoted text are passed over, so a "}" in
// them does not end the expansion early.
function closingBrace(text, start) {
  let depth = 1;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === "$" && text[i + 1] === "(") i = matchingParen(text, i + 1);
    else if (c === "$" && text[i + 1] === "{") { depth++; i++; }
    else if (c === "`") i = closingBacktick(text, i + 1);
    else if (c === "'" || c === '"') { const close = text.indexOf(c, i + 1); if (close < 0) return -1; i = close; }
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

// True when a substitution body opens a bash "case" it does not close: its
// end was taken at the ")" of a case pattern, and the rest was not read.
function endsInsideCase(body, shell) {
  return shell === "bash" && /(?:^|[;&|(\n])\s*case\s/.test(body) && !/\besac\b/.test(body);
}

function matchingParen(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i;
  }
  return text.length;
}

// ---------------------------------------------------------------------------
// Command parsing helpers

// Lowercase basename without .exe/.com, with any stray escape characters
// removed: "C:\Windows\System32\CMD.EXE" -> "cmd", "R`e`move-Item" -> "remove-item".
export function commandName(value) {
  const base = String(value).replace(/[`^"']/g, "").split(/[\\/]/).pop().toLowerCase();
  return base.replace(/\.(exe|com)$/, "");
}

// Prefixes that run the rest of the line as a command.
const PASSTHROUGH = new Set(["nohup", "time", "nice", "exec", "command", "builtin", "stdbuf", "caffeinate", "call",
  "setsid", "busybox", "toybox", "unbuffer"]);
const ELEVATORS = new Set(["sudo", "doas", "gsudo", "pkexec", "runas", "su"]);

// Words that come before a command without being one. The scanner splits on
// ";" and newlines, so "then rm -rf x" arrives as a command named "then".
const BASH_CONTROL_WORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!"]);
const CMD_IF_TESTS = new Set(["exist", "errorlevel", "defined", "cmdextversion"]);
const CMD_IF_OPERATORS = new Set(["==", "equ", "neq", "lss", "leq", "gtr", "geq"]);

// cmd: "if [/i] [not] exist X <command>", "if [not] errorlevel N <command>",
// "if a==b <command>", "if a equ b <command>": what is left is the command.
function afterCmdIf(list) {
  let rest = list.slice(1);
  while (rest.length && ["/i", "not"].includes(rest[0].value.toLowerCase())) rest = rest.slice(1);
  if (CMD_IF_TESTS.has(rest[0]?.value.toLowerCase())) return rest.slice(2);
  if (CMD_IF_OPERATORS.has(rest[1]?.value.toLowerCase())) return rest.slice(3);
  return rest.slice(1);
}

function stripControlWords(list, shell) {
  for (let guard = 0; guard < 32 && list.length; guard++) {
    const first = list[0];
    const word = first.quoted ? "" : first.value.toLowerCase();
    if (shell === "bash") {
      if (BASH_CONTROL_WORDS.has(word)) { list = list.slice(1); continue; }
      // case WORD in PATTERN) <command> ;; PATTERN) <command> ;; esac
      if (word === "case") {
        const pattern = list.findIndex((token, index) => index > 0 && !token.quoted && token.value.endsWith(")"));
        list = pattern < 0 ? [] : list.slice(pattern + 1);
        continue;
      }
      if (word && /^[^()]*\)$/.test(first.value)) { list = list.slice(1); continue; }
    } else if (shell === "cmd") {
      if (word.startsWith("@") && word.length > 1) { list = [{ ...first, value: first.value.slice(1) }, ...list.slice(1)]; continue; }
      if (word === "if") { list = afterCmdIf(list); continue; }
      // "( … ) else <command>": the parenthesised block was scanned on its own.
      if (word === "else" || (first.value === "(...)" && list.length > 1)) { list = list.slice(1); continue; }
      // for %d in (set) do <command>
      if (word === "for") {
        const at = list.findIndex((token) => !token.quoted && token.value.toLowerCase() === "do");
        list = at < 0 ? [] : list.slice(at + 1);
        continue;
      }
    }
    break;
  }
  return list;
}

// A PowerShell assignment's target ($x, $env:X, [int]$x, $x.Name, $x[0]),
// its operator (=, +=, -=, *=, /=, %=, ??=) and what is written glued after it.
const ASSIGNMENT_TARGET = String.raw`(?:\[[\w.,\[\] ]+\])*\$[\w:?]+?(?:\.\w+|\[[^\]]*\])*`;
const ASSIGNMENT_OPERATOR = String.raw`(?:\?\?|[-+*/%])?=`;
const ASSIGNMENT = new RegExp(`^(${ASSIGNMENT_TARGET})(${ASSIGNMENT_OPERATOR})(.*)$`, "s");
const ASSIGNMENT_ALONE = new RegExp(`^${ASSIGNMENT_OPERATOR}(.*)$`, "s");
// Spaced, the target may be any variable: ${a b} is scanned as "$a b".
const SPACED_TARGET = /^(?:\[[^\]]*\])*\$/;

// The words after PowerShell assignments ("$x = cmd", "$x ??= cmd",
// "$x+=cmd", "$a = $b = cmd"): the command whose output is assigned. bash
// reads only "$x = cmd" this way (a command named by $x would get "=").
function stripAssignments(list, shell) {
  for (let guard = 0; guard < 8 && list.length; guard++) {
    if (shell !== "powershell") {
      if (list[0].value.startsWith("$") && list[1]?.value === "=") list = list.slice(2);
      else if (/^\$[\w:]+=$/.test(list[0].value)) list = list.slice(1);
      return list;
    }
    const glued = !list[0].quoted && ASSIGNMENT.exec(list[0].value);
    const spaced = !glued && SPACED_TARGET.test(list[0].value) && !list[1]?.quoted && ASSIGNMENT_ALONE.exec(list[1]?.value ?? "");
    if (glued) list = glued[3] ? [{ value: glued[3], quoted: false }, ...list.slice(1)] : list.slice(1);
    else if (spaced) list = spaced[1] ? [{ value: spaced[1], quoted: false }, ...list.slice(2)] : list.slice(2);
    else return list;
  }
  return list;
}

function stripPrefixes(tokens, shell) {
  // Assignments and call/dot-source operators.
  let list = stripAssignments(stripControlWords(tokens.slice(), shell), shell);
  let sourced = false;
  while (list.length && (list[0].value === "." || list[0].value === "" || /^[A-Za-z_]\w*=/.test(list[0].value) && !list[0].quoted)) {
    sourced ||= list[0].value === "." && !list[0].quoted;
    list = list.slice(1);
  }
  return { list: stripControlWords(list, shell), sourced };
}

// A scanned command the way the rules read it: control words and assignments
// stripped, the name normalised, the arguments lowercased. sourced: the
// command word came after ". ", so it names a file to run, not a program.
function readCommand(tokens, shell) {
  const stripped = stripPrefixes(tokens, shell);
  const list = splitColonParameters(stripped.list, shell);
  if (!list.length) return null;
  const rawArgs = list.slice(1).map((token) => token.value);
  const args = rawArgs.map((value) => value.toLowerCase().replace(/[`^]/g, (m) => (shell === "bash" ? m : "")));
  return { list, name: commandName(list[0].value), rawArgs, args, sourced: stripped.sourced };
}

// "-Path:C:\x" is the parameter -Path with the value C:\x. As two tokens it
// is read by the same rules as "-Path C:\x". Drive letters and switches with
// a boolean (-Recurse:$true, -Confirm:$false) are left as they are. The
// value may be quoted (-Path:'C:\x y'); a name inside quotes is no parameter
// ('-Path:C:\x' is a string).
function splitColonParameters(list, shell) {
  if (shell !== "powershell") return list;
  return list.flatMap((token, index) => {
    const match = index > 0 ? /^(-[A-Za-z][\w-]*):(.+)$/.exec(token.value) : null;
    const nameQuoted = token.quoted && !(token.quotedFrom > (match?.[1].length ?? 0));
    if (!match || nameQuoted || /^\$(true|false)$/i.test(match[2])) return [token];
    return [{ value: match[1], quoted: false }, { value: match[2], quoted: token.quoted }];
  });
}

// True when args contain a PowerShell-style parameter that abbreviates one
// of the names (at least minLength characters), e.g. -Rec for -Recurse.
function hasParam(args, names, minLength = 1) {
  return args.some((arg) => {
    const match = /^-{1,2}([a-z][\w-]*)(?::.*)?$/.exec(arg);
    if (!match) return false;
    const given = match[1];
    return names.some((name) => given.length >= Math.min(minLength, name.length) && name.startsWith(given));
  });
}

// Value following a parameter (PowerShell prefix-matched).
function paramValue(args, name, minLength = 2) {
  for (let i = 0; i < args.length; i++) {
    const match = /^-([a-z][\w-]*)(?::(.*))?$/.exec(args[i]);
    if (match && match[1].length >= minLength && name.startsWith(match[1])) return match[2] ?? args[i + 1] ?? "";
  }
  return undefined;
}

const ENCODED_PARAM = /^-(e|en|enc|enco|encod|encode|encoded|encodedc\w*|ec)$/;
const shortFlags =(args, letters, flag) => args.some((arg) => new RegExp(`^-[${letters}]{1,6}$`).test(arg) && arg.includes(flag));
const slashFlag = (args, ...flags) => args.some((arg) => flags.includes(arg.split(":")[0]));

// ---------------------------------------------------------------------------
// Paths

const SYSTEM_WINDOWS = /^(?:[a-z]:)?\/(?:windows|program files(?: \(x86\))?|programdata|system volume information|\$recycle\.bin|recovery|boot)(?:\/|$)/;
const SYSTEM_ENV = /^(?:\$env:|%|\$\{env:)(?:windir|systemroot|programfiles|programdata|programw6432|"?programfiles\(x86\)"?|commonprogramfiles|systemdrive)\b/;
const SYSTEM_UNIX = /^\/(?:etc|usr|bin|sbin|boot|lib|lib32|lib64|libx32|var|sys|proc|dev|opt|root|srv|system|library|applications|private)(?:\/|$)/;
const DRIVE_ROOT = /^(?:[a-z]:\/?|\/)\*?(?:\.\*)?$|^\$env:systemdrive\/?\*?$|^%systemdrive%\/?\*?$/;
const PROFILE_ROOT = /^(?:~|\$home|\$\{?home\}?|\$env:userprofile|%userprofile%|\$env:home)\/?\*?(?:\.\*)?$|^(?:[a-z]:)?\/users(?:\/[^/]+)?\/?\*?$|^\/home(?:\/[^/]+)?\/?\*?$/;
const HOME_PREFIX = /^(?:~|\$home|\$\{?home\}?|\$env:userprofile|%userprofile%|\$env:home)(?=\/|$)/;
const REGISTRY_PATH = /^(?:hk(?:lm|cu|cr|u|cc)|hkey_[a-z_]+|registry::|microsoft\.powershell\.core\\registry::)/;

// Discarding output or writing to the terminal changes no file.
const DEVICE_SINK = /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/i;

const slashes = (value) => value.replace(/\\/g, "/").replace(/\/{2,}/g, (m, offset) => (offset === 0 ? m : "/"));

export function isSystemPath(value) {
  const path = slashes(String(value).toLowerCase()).replace(/^"|"$/g, "");
  return SYSTEM_WINDOWS.test(path) || SYSTEM_ENV.test(path) || SYSTEM_UNIX.test(path)
    || /^(?:[a-z]:)?\/windows\b/.test(path);
}

function isRootOrProfile(path) {
  return DRIVE_ROOT.test(path) || PROFILE_ROOT.test(path);
}

// Where a path argument points, relative to the workspace: "system" (drive
// root, profile root or system folder), "outside", "inside" or "unknown"
// (variables, registry paths and the like).
export function classifyPath(value, { cwd, workspace, shell }) {
  const lower = slashes(String(value).trim().toLowerCase());
  if (!lower || REGISTRY_PATH.test(lower)) return "unknown";
  if (isRootOrProfile(lower) || isSystemPath(lower)) return "system";
  const path = shell === "bash" ? posix : win32;
  let absolute;
  if (HOME_PREFIX.test(lower)) absolute = path.join(homedir(), lower.replace(HOME_PREFIX, ""));
  else if (/^[$%]/.test(lower)) return /^\$env:(temp|tmp|appdata|localappdata)\b|^%(temp|tmp|appdata|localappdata)%/.test(lower) ? "outside" : "unknown";
  else if (path.isAbsolute(lower) || /^[a-z]:\//.test(lower)) absolute = lower;
  else absolute = path.resolve(cwd, lower);
  const norm = (p) => slashes(path.resolve(p)).toLowerCase().replace(/\/$/, "");
  const target = norm(absolute);
  const root = norm(workspace);
  if (target === root || target.startsWith(`${root}/`)) return "inside";
  return "outside";
}

const pathArgs = (args) => args.filter((arg) => arg && !/^-/.test(arg) && !/^\/[a-z?]{1,2}(?::.*)?$/.test(arg) && arg !== "(...)");

// Names the shell does not resolve against the working directory: absolute
// and home paths, variables, drive- or provider-qualified names (C:x, env:X),
// substitutions, and the device names that discard or print output.
const NOT_RELATIVE = /^[~$%/]|^[a-z][\w.+-]*:|\(\.\.\.\)|^(?:nul|con|prn|aux)$/;

// A path the command writes to, as the shell will resolve it: a relative name
// is joined to the working directory. A relative name that stays inside the
// workspace is returned as written, so a workspace that itself lies under a
// system folder (/opt/project, /srv/app) is not a system target.
function resolvedWriteTarget(value, ctx) {
  const lower = slashes(String(value).trim().toLowerCase());
  if (!lower || NOT_RELATIVE.test(lower) || !ctx?.cwd || ctx.remote || classifyPath(lower, ctx) === "inside") return lower;
  const path = ctx.shell === "bash" ? posix : win32;
  return slashes(path.resolve(ctx.cwd, lower).toLowerCase());
}

// ---------------------------------------------------------------------------
// Rule tables. Each segment rule names the commands it applies to (lowercase,
// aliases included) and a test over the lowercased arguments. A test returns
// a reason string (or true) when the rule matches.

// systemctl verbs that stop services by switching targets or change settings.
const SYSTEMCTL_STATE_CHANGES = ["isolate", "rescue", "emergency", "default", "set-default", "set-property", "revert", "preset-all", "daemon-reexec"];

const DELETE = ["remove-item", "ri", "rm", "del", "erase", "rd", "rmdir"];
const COPY_MOVE = ["copy-item", "cp", "cpi", "copy", "move-item", "mv", "mi", "move", "xcopy", "robocopy"];
const WRITE = [...COPY_MOVE, "set-content", "sc", "add-content", "ac", "out-file", "clear-content", "clc", "new-item", "ni",
  "rename-item", "ren", "rni", "tee-object", "tee"];

// PowerShell parameters whose following argument is a value, never a path
// the command writes to (New-Item -ItemType File <path>).
const VALUE_PARAMS = ["itemtype", "type", "encoding", "filter", "include", "exclude", "value", "credential", "stream", "delimiter"];

function withoutParamValues(args) {
  return args.filter((_arg, index) => {
    const before = /^-([a-z][\w-]*)$/.exec(args[index - 1] ?? "");
    return !(before && before[1].length >= 2 && VALUE_PARAMS.some((name) => name.startsWith(before[1])));
  });
}

function bashTargetDirectory(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-t") return args[i + 1] ?? "";
    if (args[i].startsWith("--target-directory=")) return args[i].slice("--target-directory=".length);
  }
  return undefined;
}

// The paths a write command changes: the destination of a copy or move,
// otherwise -Path/-FilePath or the first positional path (every path for tee).
function writeTargets(args, name, shell) {
  const bash = shell === "bash";
  const positional = pathArgs(bash ? args : withoutParamValues(args));
  if (COPY_MOVE.includes(name)) {
    // -Destination is PowerShell's; in bash "-d" is a cp flag, and the
    // directory form is -t DIR or --target-directory=DIR.
    const destination = bash ? bashTargetDirectory(args) : paramValue(args, "destination", 1);
    if (destination !== undefined) return [destination];
    return name === "robocopy" ? positional.slice(1, 2) : positional.slice(-1);
  }
  if (name === "tee" || name === "tee-object") return positional;
  const named = ["path", "filepath", "literalpath"].map((param) => paramValue(args, param, 2)).filter((value) => value !== undefined);
  return named.length ? named : positional.slice(0, 1);
}
// Programs that save a download where an option says: curl and wget (in
// PowerShell 7 these names are the real programs, not aliases), and
// Invoke-WebRequest / Invoke-RestMethod -OutFile.
const DOWNLOAD_SAVERS = ["curl", "wget", "invoke-webrequest", "iwr", "invoke-restmethod", "irm"];
const DOWNLOAD_VALUE_OPTIONS = {
  // curl -o FILE (also -oFILE, last in a group: -sLo FILE), --output-dir DIR.
  curl: { short: "o", long: ["--output", "--output-dir"] },
  // wget -O FILE, -o LOGFILE, -P DIR (and -a LOGFILE, appended).
  wget: { short: "OoPa", long: ["--output-document", "--output-file", "--directory-prefix", "--append-output"] },
};

// The files and folders a download command writes to. Options are matched
// as written (curl -O and wget -p take no value).
function downloadTargets(name, args, raw) {
  if (!DOWNLOAD_VALUE_OPTIONS[name]) return [paramValue(args, "outfile", 2)].filter(Boolean);
  const { short, long } = DOWNLOAD_VALUE_OPTIONS[name];
  const targets = [];
  for (let i = 0; i < raw.length; i++) {
    const arg = raw[i];
    // wget takes any unambiguous start of a long option (--output-doc=x).
    const [key, inline] = arg.split(/=(.*)/s);
    if (key.length > 4 && long.some((word) => word.startsWith(key))) { targets.push(inline ?? raw[++i]); continue; }
    const group = /^-([A-Za-z].*)$/.exec(arg)?.[1];
    if (!group) continue;
    const at = [...group].findIndex((letter) => short.includes(letter));
    if (at < 0) continue;
    targets.push(at === group.length - 1 ? raw[++i] : group.slice(at + 1));
  }
  return targets.filter((target) => target !== undefined && target !== "-");
}

const REGISTRY_WRITE = ["set-itemproperty", "sp", "new-itemproperty", "remove-itemproperty", "rp", "rename-itemproperty", "rnp",
  "copy-itemproperty", "cpp", "move-itemproperty", "mp", "clear-itemproperty", "clp", "set-item", "si", "new-item", "ni",
  "remove-item", "ri", "rm", "del", "erase", "rd", "rmdir", "clear-item", "cli"];
const START_PROCESS = ["start-process", "saps", "start"];
const GUI_APPS = ["notepad", "notepad++", "calc", "mspaint", "wordpad", "explorer", "chrome", "msedge", "firefox",
  "brave", "opera", "iexplore", "winword", "excel", "powerpnt", "outlook", "onenote", "teams", "ms-teams", "slack", "discord",
  "spotify", "mstsc", "taskmgr", "control", "mmc", "wt", "snippingtool", "magnify", "osk", "narrator", "regedit", "perfmon",
  "resmon", "eventvwr", "compmgmt", "gpedit", "msconfig", "xdg-open", "gio", "gnome-open", "kde-open", "wslview", "open",
  "invoke-item", "ii", "nautilus", "dolphin"];
// What Start-Process opens: a URL, a document or a GUI app lands in the
// user's session even with -NoNewWindow.
const OPENS_IN_SESSION = /^[a-z][\w+.-]*:\/\/|^(ms-[\w-]+|mailto|shell|microsoft-edge):|\.(html?|pdf|docx?|xlsx?|pptx?|txt|md|csv|png|jpe?g|gif|lnk|url|msc|cpl)$/;
const BROWSERS = new Set(["chrome", "msedge", "firefox", "brave", "opera"]);
const READ_ONLY_FILTERS = new Set(["select-string", "sls", "findstr", "grep", "netstat", "get-nettcpconnection", "ping",
  "echo", "write-output", "write-host", "write", "test-netconnection", "tnc", "nslookup", "resolve-dnsname", "where-object",
  "where", "?", "select-object", "select", "sort-object", "format-table", "format-list", "test-connection", "get-netroute",
  "get-netipaddress", "ss", "lsof",
  // Clients connect to an address; they never listen on one.
  "curl", "wget", "iwr", "irm", "invoke-webrequest", "invoke-restmethod"]);

// Start-Process (or cmd's start) opens a window unless it runs a console
// tool with -NoNewWindow / -WindowStyle Hidden (cmd: start /b). URLs,
// documents and GUI apps always open in the user's session.
function startProcessTakesOver(args, ctx) {
  const target = (paramValue(args, "filepath", 1) ?? pathArgs(args).find((arg) => !["/b", "/wait", "/min", "/max"].includes(arg)) ?? "").replace(/['"]/g, "");
  if (OPENS_IN_SESSION.test(target) || GUI_APPS.includes(commandName(target))) return true;
  if (ctx.shell === "cmd" || ctx.name === "start" && args.includes("/b")) return !args.includes("/b");
  return !(hasParam(args, ["nonewwindow"], 2) || /^hid/.test(paramValue(args, "windowstyle", 2) ?? ""));
}

// The arguments are lowercased, so "-R" arrives as "-r".
const recursiveDelete = (args) => hasParam(args, ["recurse"], 1) || shortFlags(args, "rRfvidI", "r")
  || args.includes("--recursive") || slashFlag(args, "/s");
const forcedDelete = (args) => hasParam(args, ["force"], 2) || shortFlags(args, "rRfvidI", "f") || args.includes("--force")
  || slashFlag(args, "/q", "/f");

// Commands that list files, and commands that pass a listing on unchanged or
// narrowed. Piped into a delete, the listed paths are what gets deleted.
const FILE_LISTERS = new Set(["get-childitem", "gci", "ls", "dir", "get-item", "gi", "resolve-path", "rvpa", "find", "fd"]);
const LISTING_FILTERS = new Set(["where-object", "where", "?", "sort-object", "sort", "select-object", "select", "get-unique", "gu",
  "select-string", "sls", "grep", "egrep", "fgrep", "head", "tail", "uniq"]);
const PIPELINE_ITEM = /\$(?:_|psitem)(?!\w)/;

// The commands whose output names what a delete removes, or null when the
// delete names its own targets. PowerShell binds pipeline input to
// Remove-Item's path ("gci x | Remove-Item", "gci x | % { Remove-Item $_ }").
// A unix rm ignores its input; there the names arrive through xargs.
function deleteInputSource(args, ctx) {
  if (ctx.xargsInput) return ctx.xargsInput;
  if (ctx.shell !== "powershell") return null;
  const block = ctx.source?.blockInput ?? [];
  const upstream = ctx.source?.upstream ?? [];
  if (upstream.length) {
    const [head, ...rest] = upstream;
    const fromItem = block.length && head.tokens.length === 1 && PIPELINE_ITEM.test(head.tokens[0].value.toLowerCase());
    return fromItem ? [...block, ...rest] : upstream;
  }
  return block.length && args.some((arg) => PIPELINE_ITEM.test(arg) || arg.includes("(...)")) ? block : null;
}

function listedPaths({ name, args }) {
  let paths;
  if (name === "find") {
    const start = args.findIndex((arg) => !/^-[hlp]$/.test(arg));
    const end = args.findIndex((arg, index) => index >= start && /^[-!(]/.test(arg));
    paths = start < 0 ? [] : args.slice(start, end < 0 ? undefined : end);
  } else paths = pathArgs(withoutParamValues(args));
  return paths.length ? paths : ["."];
}

function listsRecursively({ name, args, rawArgs }, shell) {
  if (name === "find" || name === "fd") return true;
  if (shell === "bash") return rawArgs.some((arg) => /^-[A-Za-z]*R/.test(arg)) || args.includes("--recursive");
  return hasParam(args, ["recurse"], 1) || slashFlag(args, "/s");
}

// What the pipeline hands a delete: { paths, recursive } when a file listing
// feeds it (narrowed by filters or not), { unknown: true } for anything else:
// a variable, a file of names, a command that can rewrite what it passes on.
function pipedTargets(source, shell) {
  const [head, ...rest] = source.map((command) => readCommand(command.tokens, shell));
  const passesListingOn = (command) => command && LISTING_FILTERS.has(command.name) && !hasParam(command.args, ["expandproperty"], 3);
  if (!head || !FILE_LISTERS.has(head.name) || !rest.every(passesListingOn)) return { unknown: true };
  return { paths: listedPaths(head), recursive: listsRecursively(head, shell) };
}

function deleteTargets(args, ctx) {
  const kinds = [...pathArgs(args), ...(ctx.piped?.paths ?? [])].map((arg) => classifyPath(arg, ctx));
  if (kinds.includes("system")) return "system";
  // On another machine (ssh host 'rm x') nothing is inside this workspace.
  if (kinds.includes("outside") || (ctx.remote && kinds.length)) return "outside";
  const cwdKind = classifyPath(ctx.cwd, { ...ctx, cwd: ctx.workspace });
  if (cwdKind !== "inside" && kinds.includes("inside")) return cwdKind === "system" ? "system" : "outside";
  return "";
}

// The ActiveDirectory module's cmdlets that change the directory (Remove-ADUser,
// Add-ADGroupMember, Set-ADAccountPassword, Move-ADObject ...). Get-, Search-
// and Test- only read. A new verb-AD* cmdlet is matched without being listed;
// the lookahead leaves out nouns that merely begin with "Ad" (Set-AdminAuditLog,
// New-AddressList, New-AdaptiveCard).
const ACTIVE_DIRECTORY_CHANGE = /^(?:new|set|remove|add|enable|disable|unlock|move|rename|clear|reset|restore|sync|grant|revoke|install|uninstall)-ad(?!min|dress|dition|apt)[a-z]/;
const DOMAIN_MEMBERSHIP_LABEL = "Joins, leaves or renames this computer in a domain";

// wmic process call create "<command line>", Invoke-CimMethod Win32_Process
// Create ...: the program is started by the WMI service, not by this shell.
const WMI_PROCESS_LABEL = "Starts a process through WMI";
const WMI_PROCESS_REASON = "starts a program outside this shell, where its command line is not checked and its output is not seen";
const createsWmiProcess = (args) => ["process", "call", "create"].every((word) => args.includes(word));

const DISK_ERASERS = ["format", "format-volume", "clear-disk", "initialize-disk", "remove-partition", "diskpart", "mke2fs", "mkswap",
  "mkdosfs", "mkntfs", "wipefs", "fdisk", "parted", "shred", "srm", "wipe", "clear-recyclebin"];
// mkfs and newfs have one program per file system: mkfs.ext4, mkfs.xfs, newfs_hfs.
const erasesDisks = (name) => DISK_ERASERS.includes(name) || /^(?:mkfs|newfs)(?:[._]|$)/.test(name);

// Called with the lowercased arguments and with the arguments as written
// (ctx.raw), so both -c and -C are listed.
const gitArgs = (args) => {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) i += ["-c", "-C", "--git-dir", "--work-tree", "--namespace"].includes(args[i]) ? 2 : 1;
  return { sub: args[i] ?? "", rest: args.slice(i + 1) };
};

const SEGMENT_RULES = [
  // Destructive file operations
  { category: "destructive", commands: DELETE, label: "Deletes files recursively",
    test: (a) => recursiveDelete(a) && "a recursive delete can remove whole folder trees" },
  { category: "destructive", commands: DELETE, label: "Force-deletes files",
    test: (a) => !recursiveDelete(a) && forcedDelete(a) && "a forced delete also removes hidden or read-only files without asking" },
  { category: "destructive", commands: DELETE, label: "Deletes a drive root, profile or system folder",
    test: (a, ctx) => deleteTargets(a, ctx) === "system" && "the target is a drive root, user profile or system location" },
  { category: "destructive", commands: DELETE, label: "Deletes outside the workspace",
    test: (a, ctx) => deleteTargets(a, ctx) === "outside" && "the target is outside the Wingman workspace" },
  { category: "destructive", commands: DELETE, label: "Deletes files recursively",
    test: (_a, ctx) => ctx.piped?.recursive && "deletes every file that a recursive listing finds" },
  { category: "destructive", commands: DELETE, label: PIPED_DELETE_LABEL,
    test: (_a, ctx) => ctx.piped?.unknown && "the files to delete come from another command's output, so they could not be checked" },
  { category: "destructive", commands: ["find"], label: "Deletes files recursively",
    test: (a) => a.includes("-delete") && "find -delete removes every match under the search path" },
  { category: "destructive", match: erasesDisks, label: "Erases disks, volumes or data permanently",
    test: (a, ctx) => (ctx.name !== "format" || a.length > 0) && `${ctx.name} can permanently erase data` },
  { category: "destructive", commands: ["cipher"], label: "Erases disks, volumes or data permanently",
    test: (a) => a.some((arg) => arg.startsWith("/w")) && "cipher /w overwrites free disk space" },
  { category: "destructive", commands: ["vssadmin", "wbadmin"], label: "Deletes backups or shadow copies",
    test: (a) => a.some((arg) => ["delete", "resize"].includes(arg)) && "removes restore points or backups" },
  { category: "destructive", commands: ["wmic"], label: "Deletes backups or shadow copies",
    test: (a) => a.includes("shadowcopy") && a.includes("delete") && "removes shadow copies" },
  { category: "destructive", commands: ["takeown"], label: "Takes ownership of system files",
    test: (a) => a.some(isSystemPath) && "changing ownership of system files can break Windows" },
  { category: "destructive", commands: ["icacls", "cacls", "chown", "chmod", "chattr"], label: "Changes permissions on system files",
    test: (a, ctx) => a.some(isSystemPath) && (ctx.name !== "icacls" || a.some((arg) => /^\/(grant|deny|setowner|reset|remove|inheritance|setintegritylevel|restore)/.test(arg)))
      && "changing permissions on system files can break the OS or weaken security" },
  { category: "destructive", commands: WRITE, label: "Modifies files in a system location",
    test: (a, ctx) => writeTargets(a, ctx.name, ctx.shell).map((arg) => resolvedWriteTarget(arg, ctx))
      .some((target) => isSystemPath(target) || DRIVE_ROOT.test(target)) && "writes to a drive root or system folder" },
  { category: "destructive", commands: DOWNLOAD_SAVERS, label: "Modifies files in a system location",
    test: (a, ctx) => downloadTargets(ctx.name, a, ctx.raw).map((arg) => resolvedWriteTarget(arg, ctx))
      .some((target) => isSystemPath(target) || DRIVE_ROOT.test(target)) && "saves a download into a drive root or system folder" },
  { category: "destructive", commands: ["robocopy"], label: "Mirrors folders (deletes extra files)",
    test: (a) => slashFlag(a, "/mir", "/purge") && "/mir and /purge delete destination files missing from the source" },
  { category: "destructive", commands: ["rsync"], label: "Mirrors folders (deletes extra files)",
    test: (a) => a.some((arg) => arg.startsWith("--delete")) && "--delete removes destination files missing from the source" },
  { category: "destructive", commands: ["dd"], label: "Erases disks, volumes or data permanently",
    test: (a) => a.some((arg) => /^of=\/dev\//.test(arg) || /^of=\\\\\.\\/.test(arg)) && "writes directly to a disk device" },
  { category: "destructive", commands: ["clear-eventlog", "remove-eventlog"], label: "Clears event logs",
    test: () => "the records of a cleared event log cannot be recovered" },
  { category: "destructive", commands: ["wevtutil"], label: "Clears event logs",
    test: (a) => (["cl", "clear-log"].includes(a[0]) && "the records of a cleared event log cannot be recovered")
      || (["sl", "set-log", "um", "uninstall-manifest"].includes(a[0]) && `wevtutil ${a[0]} can disable or remove an event log`) },

  // System configuration
  { category: "system_config", commands: ["reg"], label: "Changes registry settings",
    test: (a) => ["add", "delete", "import", "restore", "load", "unload", "copy"].includes(a[0]) && `reg ${a[0]} changes the Windows registry` },
  { category: "system_config", commands: ["regedit", "regini"], label: "Changes registry settings",
    test: (a) => a.some((arg) => /^[/-]s$/.test(arg) || /\.(reg|ini)$/.test(arg)) && "imports registry settings" },
  { category: "system_config", commands: REGISTRY_WRITE, label: "Changes registry settings",
    test: (a) => a.some((arg) => REGISTRY_PATH.test(arg)) && "writes or deletes registry keys or values" },
  { category: "system_config", commands: ["bcdedit"], label: "Changes boot configuration",
    test: (a) => a.some((arg) => !["/enum", "/v", "all", "/?"].includes(arg)) && "boot settings can make Windows unbootable" },
  { category: "system_config", commands: ["sc"], label: "Changes Windows services",
    test: (a) => ["config", "create", "delete", "failure", "sdset", "privs", "stop", "pause", "triggerinfo"].includes(a[0]) && `sc ${a[0]} changes a service` },
  { category: "system_config", commands: ["net", "net1"], label: "Changes Windows services",
    test: (a) => ["stop", "pause"].includes(a[0]) && `net ${a[0]} stops or pauses a service` },
  { category: "system_config", commands: ["set-service", "new-service", "remove-service", "stop-service", "spsv", "suspend-service", "restart-service"],
    label: "Changes Windows services", test: () => "changes or stops a system service" },
  { category: "system_config", commands: ["systemctl", "service", "launchctl", "update-rc.d", "chkconfig"], label: "Changes system services",
    test: (a) => a.some((arg) => ["enable", "disable", "mask", "stop", "kill", "restart", "load", "unload", "bootout", "bootstrap", "remove", "--now", "off"].includes(arg)) && "changes or stops a system service" },
  { category: "system_config", commands: ["systemctl"], label: "Changes system services",
    test: (a) => a.some((arg) => SYSTEMCTL_STATE_CHANGES.includes(arg)) && "switches the system to another target or changes service settings" },
  { category: "system_config", commands: ["netsh"], label: "Changes network or firewall settings",
    test: (a) => a.some((arg) => ["add", "set", "delete", "del", "reset", "install", "uninstall", "import", "flush", "disable", "enable"].includes(arg)) && !a.includes("portproxy")
      && "netsh changes network configuration" },
  { category: "system_config", commands: ["route"], label: "Changes network or firewall settings",
    test: (a) => a.some((arg) => ["add", "delete", "change", "-f", "flush", "del"].includes(arg)) && "changes the routing table" },
  { category: "system_config", commands: ["iptables", "ip6tables", "nft", "ufw", "firewall-cmd", "pfctl"], label: "Changes network or firewall settings",
    test: (a) => !a.some((arg) => ["-l", "--list", "status", "list", "-s", "--list-all", "show"].includes(arg)) && "changes firewall rules" },
  { category: "system_config", commands: ["ip"], label: "Changes network or firewall settings",
    test: (_a, ctx) => ipCommandProblem(ctx.raw) !== null && "changes network interfaces or routes" },
  { category: "system_config", match: (name) => /^(set|new|remove|disable|enable|rename|reset|restart)-net/.test(name) && name !== "new-netfirewallrule",
    label: "Changes network or firewall settings", test: (_a, ctx) => `${ctx.name} changes network configuration` },
  { category: "system_config", commands: ["set-executionpolicy"], label: "Changes PowerShell execution policy",
    test: () => "lowers or changes the script execution policy" },
  // PowerShell 7 keeps these in powershell.config.json (for every user in $PSHOME with -Scope AllUsers).
  { category: "system_config", commands: ["enable-experimentalfeature", "disable-experimentalfeature"], label: "Changes PowerShell settings",
    test: (_a, ctx) => `${ctx.name} changes which experimental features PowerShell loads` },
  { category: "system_config", commands: ["update-help"], label: "Changes PowerShell settings",
    test: (a) => (paramValue(a, "scope", 2) ?? "").replace(/['"]/g, "") === "allusers" && "-Scope AllUsers writes help files into PowerShell's own folder for every user" },
  { category: "system_config", commands: ["schtasks"], label: "Changes scheduled tasks",
    test: (a) => slashFlag(a, "/create", "/delete", "/change", "/run", "/end") && "creates, changes or runs a scheduled task" },
  { category: "system_config", commands: ["register-scheduledtask", "unregister-scheduledtask", "set-scheduledtask", "start-scheduledtask", "disable-scheduledtask", "enable-scheduledtask", "at"],
    label: "Changes scheduled tasks", test: () => "creates, changes or runs a scheduled task" },
  { category: "system_config", commands: ["crontab"], label: "Changes scheduled tasks",
    // Listing another user's crontab (-l -u bob) changes nothing either.
    test: (a) => !a.every((arg, index) => arg === "-l" || arg.startsWith("-u") || (a[index - 1] === "-u" && a.includes("-l"))) && "replaces or edits the crontab" },
  { category: "system_config", commands: ["set-mppreference", "add-mppreference", "remove-mppreference"], label: "Weakens Microsoft Defender",
    test: (a, ctx) => (ctx.name !== "set-mppreference" || a.some((arg) => /^-(disable|exclusion)/.test(arg) || /^-\w+:\$?(true|1)$/.test(arg))) && "disables protection or adds exclusions" },
  { category: "system_config", commands: ["secedit", "lgpo", "gpupdate"], label: "Changes group policy",
    test: (a, ctx) => (ctx.name !== "secedit" || slashFlag(a, "/configure", "/import")) && "changes local security or group policy" },
  { category: "system_config", match: (name) => /^(set|new|remove|import|restore)-gp/.test(name), label: "Changes group policy",
    test: () => "changes group policy" },
  { category: "system_config", commands: ["enable-windowsoptionalfeature", "disable-windowsoptionalfeature", "install-windowsfeature", "uninstall-windowsfeature",
    "add-windowscapability", "remove-windowscapability", "add-windowspackage", "remove-windowspackage"], label: "Changes Windows features",
  test: () => "installs or removes Windows components" },
  { category: "system_config", commands: ["dism"], label: "Changes Windows features",
    test: (a) => a.some((arg) => /^\/(enable-|disable-|remove-|add-|cleanup-image|set-|apply-image|restorehealth)/.test(arg)) && "DISM modifies the Windows image" },
  { category: "system_config", match: (name) => /^uninstall-/.test(name) || ["remove-appxpackage", "remove-appxprovisionedpackage", "remove-package"].includes(name),
    label: "Uninstalls software", test: () => "removes installed software" },
  { category: "system_config", commands: ["winget", "choco", "scoop", "brew", "apt", "apt-get", "dnf", "yum", "pacman", "snap", "flatpak"], label: "Uninstalls software",
    test: (a) => a.some((arg) => ["uninstall", "remove", "purge", "autoremove", "-r", "-rs", "-rns"].includes(arg)) && "removes installed software" },
  { category: "system_config", commands: ["msiexec"], label: "Uninstalls software",
    test: (a) => a.some((arg) => /^[/-](x|uninstall)$/.test(arg)) && "msiexec uninstalls a product" },
  { category: "system_config", commands: ["setx"], label: "Changes system environment variables",
    test: (a) => slashFlag(a, "/m") && "sets a machine-wide environment variable" },
  { category: "system_config", commands: ["remove-computer", "add-computer", "rename-computer", "reset-computermachinepassword"],
    label: DOMAIN_MEMBERSHIP_LABEL, test: (_a, ctx) => `${ctx.name} changes this computer's domain membership, name or machine account` },
  { category: "system_config", commands: ["test-computersecurechannel"], label: DOMAIN_MEMBERSHIP_LABEL,
    test: (a) => hasParam(a, ["repair"], 1) && "-Repair resets this computer's machine account password" },
  { category: "system_config", commands: ["netdom"], label: DOMAIN_MEMBERSHIP_LABEL,
    test: (a) => ["join", "remove", "move", "renamecomputer", "computername", "reset", "resetpwd", "add", "trust"].includes(a[0])
      && `netdom ${a[0]} changes domain membership, computer names or trusts` },

  // Process and power control
  { category: "process_power", commands: ["stop-process", "spps", "taskkill", "tskill", "pkill", "killall", "xkill"], label: "Kills processes",
    test: () => "terminating processes can lose unsaved work in other apps" },
  { category: "process_power", commands: ["kill"], label: "Kills processes",
    test: (a, ctx) => (ctx.shell !== "bash" || a.some((arg) => /^-(9|kill|sigkill|s)$/.test(arg))) && "terminating processes can lose unsaved work in other apps" },
  { category: "process_power", commands: ["shutdown", "restart-computer", "stop-computer", "logoff", "reboot", "halt", "poweroff", "suspend-computer", "tsdiscon", "pmset"],
    label: "Shuts down, restarts or logs off", test: (a, ctx) => (ctx.name !== "pmset" || a.some((arg) => /sleep|restart|shutdown/.test(arg))) && "ends the user's session or powers off the machine" },
  { category: "process_power", commands: ["systemctl", "loginctl"], label: "Shuts down, restarts or logs off",
    test: (a) => a.some((arg) => ["reboot", "poweroff", "halt", "suspend", "hibernate", "kexec", "terminate-session", "kill-session", "terminate-user"].includes(arg)) && "ends the user's session or powers off the machine" },
  { category: "process_power", commands: ["rundll32"], label: "Shuts down, restarts or logs off",
    test: (a) => a.some((arg) => /powrprof|setsuspendstate|lockworkstation/.test(arg)) && "suspends or locks the workstation" },

  // Privilege escalation
  { category: "privilege", commands: [...ELEVATORS], label: "Requests administrator rights",
    test: (_a, ctx) => `${ctx.name} runs a command with elevated privileges` },
  { category: "privilege", commands: START_PROCESS, label: "Requests administrator rights",
    test: (a) => (paramValue(a, "verb", 1) ?? "").replace(/['"]/g, "") === "runas" && "Start-Process -Verb RunAs prompts for elevation" },

  // Commands redefined for later calls of the chat's PowerShell session
  // ("Set-Alias git Stop-Computer"; an exact allow rule for "git status"
  // would then approve a shutdown).
  { category: "remote_code", commands: ["set-alias", "sal", "new-alias", "nal", "import-alias", "ipal"], label: REDEFINES_LABEL,
    test: (_a, ctx) => ctx.shell === "powershell" && "an alias changes which command a name runs, here and in later calls" },
  { category: "remote_code", commands: ["set-item", "si", "new-item", "ni", "copy-item", "copy", "cp", "cpi", "move-item", "move", "mv", "mi", "rename-item", "ren", "rni"],
    label: REDEFINES_LABEL, test: (a, ctx) => ctx.shell === "powershell" && a.some((arg) => /^(?:-\w+:)?(?:microsoft\.powershell\.core\\)?(?:alias|function)::?[\\/]?\S/.test(arg))
      && "writing to the alias: or function: drive redefines a command for later calls" },

  // Download and execute, obfuscation
  { category: "remote_code", commands: ["invoke-expression", "iex"], label: DYNAMIC_LABEL,
    test: (_a, ctx) => !ctx.literalFirstArg && "Invoke-Expression runs text that is not visible in the command" },
  { category: "remote_code", commands: ["powershell", "pwsh"], label: "Runs an encoded (hidden) command",
    test: (a, ctx) => (a.some((arg) => ENCODED_PARAM.test(arg)) || powerShellLaunch(a, ctx.raw).mode === "encoded") && "-EncodedCommand hides what the command does" },
  { category: "remote_code", commands: ["wmic"], label: WMI_PROCESS_LABEL,
    test: (a) => createsWmiProcess(a) && WMI_PROCESS_REASON },
  { category: "remote_code", commands: ["mshta", "certutil", "bitsadmin", "regsvr32", "cscript", "wscript", "installutil", "msbuild"], label: "Downloads and runs code",
    test: (a, ctx) => (ctx.name === "mshta"
      || (ctx.name === "certutil" && a.some((arg) => /^[-/](urlcache|decode|decodehex)$/.test(arg)))
      || (ctx.name === "bitsadmin" && a.includes("/transfer"))
      || (ctx.name === "regsvr32" && a.some((arg) => /^\/i:(https?|\\\\)/.test(arg) || arg.includes("scrobj")))
      || (["cscript", "wscript"].includes(ctx.name) && a.some((arg) => /^(https?:|\\\\)/.test(arg)))
      || (["installutil", "msbuild"].includes(ctx.name) && a.some((arg) => /^(https?:|\\\\)/.test(arg)))) && `${ctx.name} is commonly used to fetch or run hidden code` },

  // Credentials and secrets
  { category: "credentials", commands: ["cmdkey", "vaultcmd", "mimikatz", "procdump", "procdump64", "lazagne", "secretsdump", "pypykatz", "createdump"],
    label: "Accesses saved credentials or secrets", test: (a, ctx) => (!["procdump", "procdump64", "createdump"].includes(ctx.name) || a.some((arg) => arg.includes("lsass"))) && `${ctx.name} reads or dumps stored credentials` },
  // Export-Certificate writes the public certificate only, and is not listed.
  { category: "credentials", commands: ["convertfrom-securestring", "export-pfxcertificate"], label: "Accesses saved credentials or secrets",
    test: () => "exports a secret or private key" },
  { category: "credentials", commands: ["reg"], label: "Accesses saved credentials or secrets",
    test: (a) => a[0] === "save" && a.some((arg) => /^hk(lm|ey_local_machine)\\(sam|system|security)\b/.test(arg)) && "saves the SAM/SYSTEM/SECURITY hive (password hashes)" },
  { category: "credentials", commands: ["netsh"], label: "Accesses saved credentials or secrets",
    test: (a) => a.includes("key=clear") && "shows saved Wi-Fi passwords" },
  { category: "credentials", commands: ["security"], label: "Accesses saved credentials or secrets",
    test: (a) => a.some((arg) => /^(find-generic-password|find-internet-password|dump-keychain)$/.test(arg)) && "reads the macOS keychain" },
  { category: "credentials", commands: ["secret-tool"], label: "Accesses saved credentials or secrets",
    test: (a) => a.some((arg) => /^(lookup|search)$/.test(arg)) && "reads the desktop keyring" },

  // Accounts
  { category: "accounts", commands: ["net", "net1"], label: "Changes user accounts",
    test: (a) => ["user", "localgroup", "group", "accounts", "computer"].includes(a[0]) && (slashFlag(a, "/add", "/delete", "/del", "/active", "/passwordreq", "/expires") || (a[0] === "user" && pathArgs(a).length >= 3))
      && `net ${a[0]} changes accounts or group membership` },
  { category: "accounts", match: (name) => /^(new|set|remove|enable|disable|rename)-local(user|group)$/.test(name) || /^(add|remove)-localgroupmember$/.test(name),
    label: "Changes user accounts", test: () => "changes local accounts or group membership" },
  { category: "accounts", match: (name) => ACTIVE_DIRECTORY_CHANGE.test(name), label: "Changes user accounts",
    test: (_a, ctx) => `${ctx.name} changes Active Directory accounts, groups or other directory objects` },
  { category: "accounts", commands: ["dsrm", "dsmod", "dsadd", "dsmove"], label: "Changes user accounts",
    test: (_a, ctx) => `${ctx.name} changes Active Directory accounts, groups or other directory objects` },
  { category: "accounts", commands: ["ldifde", "csvde"], label: "Changes user accounts",
    test: (a, ctx) => a.includes("-i") && `${ctx.name} -i imports changes into Active Directory` },
  { category: "accounts", commands: ["useradd", "userdel", "usermod", "adduser", "deluser", "passwd", "chpasswd", "groupadd", "groupdel", "groupmod", "gpasswd", "visudo", "sysadminctl"],
    label: "Changes user accounts", test: () => "changes accounts, passwords or group membership" },
  { category: "accounts", commands: ["dscl"], label: "Changes user accounts",
    test: (a) => a.some((arg) => /^-(create|delete|passwd|append|merge)$/.test(arg)) && "changes directory-service accounts" },

  // Git data loss
  { category: "git_data_loss", commands: ["git"], label: "Force-pushes or deletes remote history",
    test: (a) => { const { sub, rest } = gitArgs(a); return sub === "push" && (rest.some((arg) => /^--(force|force-with-lease|force-if-includes|mirror|delete|prune)/.test(arg) || /^-[a-z]*[fd][a-z]*$/.test(arg) || /^\+/.test(arg) || /^:/.test(arg))) && "rewrites or deletes commits on the remote"; } },
  { category: "git_data_loss", commands: ["git"], label: "Discards uncommitted changes",
    test: (a, ctx) => {
      const { sub, rest } = gitArgs(a);
      if (sub === "reset" && rest.some((arg) => ["--hard", "--merge"].includes(arg))) return "git reset --hard discards uncommitted work";
      if (sub === "checkout" && (rest.includes("--") || rest.includes(".") || rest.some((arg) => ["-f", "--force"].includes(arg)))) return "git checkout over paths discards local edits";
      const raw = gitArgs(ctx.raw).rest;
      if (sub === "restore" && !(raw.some((arg) => ["--staged", "-S"].includes(arg)) && !raw.some((arg) => ["--worktree", "-W"].includes(arg)))) return "git restore discards local edits";
      if (sub === "stash" && ["drop", "clear"].includes(rest[0])) return "drops stashed work";
      if (sub === "switch" && rest.some((arg) => ["-f", "--force", "--discard-changes"].includes(arg))) return "discards local edits";
      return false;
    } },
  { category: "git_data_loss", commands: ["git"], label: "Deletes untracked files (git clean)",
    test: (a) => { const { sub, rest } = gitArgs(a); return sub === "clean" && rest.some((arg) => /^-[a-z]*f[a-z]*$/i.test(arg) || arg === "--force") && "git clean -f permanently deletes untracked files"; } },
  { category: "git_data_loss", commands: ["git"], label: "Force-deletes a branch or rewrites history",
    test: (a, ctx) => {
      const { sub, rest } = gitArgs(a);
      const raw = gitArgs(ctx.raw).rest;
      if (sub === "branch" && (raw.some((arg) => /^-[a-zA-Z]*D[a-zA-Z]*$/.test(arg))
        || (rest.some((arg) => ["-f", "--force"].includes(arg)) && rest.some((arg) => ["-d", "--delete"].includes(arg))))) return "git branch -D deletes unmerged commits";
      if (["filter-branch", "filter-repo"].includes(sub) || (sub === "reflog" && rest[0] === "expire") || (sub === "update-ref" && rest.includes("-d"))
        || (sub === "gc" && rest.some((arg) => arg.startsWith("--prune")))) return "rewrites or prunes repository history";
      return false;
    } },

  // Network exposure
  { category: "network_exposure", match: (name) => !READ_ONLY_FILTERS.has(name), label: "Exposes a service to the network",
    test: (a) => a.some((arg) => /(^|[=:/@])0\.0\.0\.0(:|$)|^\[::\](:|$)/.test(arg)) && "binds to all network interfaces, not just this computer" },
  { category: "network_exposure", commands: ["python", "python3", "py"], label: "Exposes a service to the network",
    test: (a) => a.includes("http.server") && !a.some((arg) => ["--bind", "-b"].includes(arg)) && "python -m http.server listens on all interfaces by default" },
  { category: "network_exposure", commands: ["nc", "ncat", "netcat", "socat"], label: "Exposes a service to the network",
    test: (a) => a.some((arg) => /^-[a-z]*l[a-z]*$/.test(arg) || /listen/.test(arg)) && !a.some((arg) => /127\.0\.0\.1|localhost|bind=127/.test(arg)) && "opens a listening socket" },
  { category: "network_exposure", commands: ["ssh"], label: "Opens a reverse SSH tunnel",
    test: (_a, ctx) => ctx.raw.some((arg) => /^-[a-zA-Z]*R/.test(arg)) && "ssh -R exposes a local port on a remote host" },
  { category: "network_exposure", commands: ["ngrok", "cloudflared", "lt", "localtunnel", "bore", "frpc", "localxpose"], label: "Exposes a local service to the internet",
    test: (_a, ctx) => `${ctx.name} publishes a local port on the internet` },
  { category: "network_exposure", commands: ["tailscale"], label: "Exposes a local service to the internet",
    test: (a) => a.includes("funnel") && "tailscale funnel publishes a local port" },
  { category: "network_exposure", commands: ["new-netfirewallrule"], label: "Opens an inbound firewall port",
    test: (a) => !["outbound", "block"].includes(paramValue(a, "direction")) && paramValue(a, "action") !== "block" && "allows inbound connections from the network" },
  { category: "system_config", commands: ["new-netfirewallrule"], label: "Changes network or firewall settings",
    test: (a) => (paramValue(a, "direction") === "outbound" || paramValue(a, "action") === "block") && "adds a firewall rule" },
  { category: "network_exposure", commands: ["netsh"], label: "Opens an inbound firewall port",
    test: (a) => (a.includes("portproxy") && a.includes("add")) || (a.includes("firewall") && a.includes("add") && a.includes("dir=in") && !a.includes("action=block"))
      ? "allows inbound connections or forwards ports" : false },
  { category: "network_exposure", commands: ["enable-psremoting", "winrm"], label: "Enables remote management",
    test: (a, ctx) => (ctx.name !== "winrm" || a.some((arg) => ["quickconfig", "qc", "set", "create"].includes(arg))) && "lets other computers run commands here" },

  // Desktop takeover
  { category: "desktop_takeover", commands: START_PROCESS, label: TAKEOVER_LABEL,
    test: (a, ctx) => startProcessTakesOver(a, ctx) && "opens an app, document or URL in your session, which can take focus" },
  { category: "desktop_takeover", commands: GUI_APPS, label: TAKEOVER_LABEL,
    test: (a, ctx) => !(BROWSERS.has(ctx.name) && a.some((arg) => /^--?headless/.test(arg))) && !(ctx.name === "gio" && a[0] !== "open")
      && `${ctx.name} opens a window on your desktop` },
  { category: "desktop_takeover", match: (name) => /\.(msc|cpl)$/.test(name) || /^ms-settings:/.test(name), label: TAKEOVER_LABEL,
    test: () => "opens a window on your desktop" },
  { category: "desktop_takeover", commands: ["rundll32"], label: TAKEOVER_LABEL,
    test: (a) => a.some((arg) => /url\.dll|shell32\.dll,(shellexec|control_rundll|openas)|fileprotocolhandler/.test(arg)) && "opens a file or URL in your session" },
  { category: "desktop_takeover", commands: ["nircmd", "nircmdc", "autohotkey", "autohotkey64", "autohotkeyu64", "ahk", "xdotool", "ydotool", "wtype", "cliclick", "wmctrl"],
    label: TAKEOVER_LABEL, test: (_a, ctx) => `${ctx.name} sends input or moves windows in your session` },
  { category: "desktop_takeover", commands: ["osascript"], label: TAKEOVER_LABEL,
    test: (a) => a.some((arg) => /keystroke|key code|\bclick\b|activate|system events/.test(arg)) && "AppleScript sends input or activates apps" },
  { category: "desktop_takeover", commands: ["screencapture", "scrot", "gnome-screenshot", "spectacle", "grim", "maim", "flameshot", "import", "screenshot"],
    label: SCREEN_LABEL, test: (a, ctx) => (ctx.name !== "import" || a.includes("-window")) && `${ctx.name} captures the screen` },
];

// Searches for the download rules. Each is global (g) so a search can start
// part way into the text and still see what comes before it.
const DOWNLOADER = /invoke-webrequest|\biwr\b|invoke-restmethod|\birm\b|\bcurl\b|\bwget\b|downloadstring|net\.webclient|start-bitstransfer/g;
const PIPED_INTERPRETER = /\|\s*(&\s*)?(?:(?:iex|invoke-expression|bash|sh|zsh|dash|ksh|fish|pwsh|powershell|cmd|source)\b|(?:python\d?|py|node|perl|ruby|php)\b(?!\s+-[cme]\s))/g;
const FETCHER = /downloadstring|invoke-webrequest|\biwr\b|invoke-restmethod|\birm\b|net\.webclient|\bcurl\b|\bwget\b/g;
const FILE_DOWNLOADER = /downloadfile|invoke-webrequest|\biwr\b|\bcurl\b|\bwget\b|start-bitstransfer/g;
// wget and DownloadFile save to a file without being told to.
const SAVING_DOWNLOADER = /\bwget\b|downloadfile/g;
// -OutFile, -Destination, and curl's -o or -O alone or in a group (-fsSLo, -LO).
// Also output sent to a file: "> name" (not a stream, not the error stream,
// not a discard) and a pipe into tee, Out-File or Set-Content.
const OUTPUT_OPTION = /-outfile|(?<![\w-])-[a-z]*o\b|downloadfile|destination|(?<![2>])>{1,2}\s*(?!\/dev\/null\b|\$null\b|nul\b)[\w.~\/\\$%-]|\|\s*(?:tee|tee-object|out-file|set-content)\b/g;
const RUNS_FILE = new RegExp([
  "start-process", "\\bsaps\\b", "msiexec", "invoke-item", "chmod\\s+\\+x",
  "&\\s*\\S+\\.(?:exe|msi|ps1|bat|cmd|vbs|scr)\\b",
  "\\.[\\\\/]\\S+\\.(?:exe|msi|ps1|bat|cmd|sh|py|pl|rb|js)\\b",
  "\\b(?:bash|sh|zsh|dash|ksh|source)\\s+(?:-\\S+\\s+)*\\S+\\.sh\\b", "(?:^|[\\s;&|(])\\.\\s+\\S+\\.(?:sh|ps1)\\b",
  // A script handed to its interpreter: python3 x.py, node -r esm x.mjs.
  "\\b(?:python[\\d.]*|py|node|perl|ruby|php)\\s+(?:-\\S+\\s+)*\\S+\\.(?:pyw?|[cm]?js|pl|rb|php)\\b",
  "\\b(?:powershell|pwsh)(?:\\.exe)?(?:\\s+-(?!f)\\S+(?:\\s+(?!-)\\S+)?)*\\s+-f\\w*\\s",
  // A script given by position: pwsh runs it as -File, powershell.exe as a command.
  "\\b(?:powershell|pwsh)(?:\\.exe)?(?:\\s+-\\S+(?:\\s+(?!-)\\S+)?)*\\s+[^\\s-]\\S*\\.ps1\\b",
  "(?:^|[;&|\\n(])\\s*(?!curl|wget)[\\w.-]+\\.(?:exe|msi|ps1|bat|cmd)\\b",
].join("|"), "g");

// An interpreter of another language, and the program it is given when that
// is fetched as the command runs: after -c, -e, -r or --eval, or as a file
// made by <( ).
const CODE_INTERPRETER_WORD = /\b(?:python[\d.]*|py|node|perl|ruby|php)\b/g;
const FETCHED_PROGRAM = /(?<=\s)-(?:[cer]|-eval)\s+\$\(\s*(?:curl|wget)\b|<\s*\(\s*(?:curl|wget)\b/g;

// The first match of a global pattern at or after `from`, or null.
function searchFrom(text, pattern, from) {
  pattern.lastIndex = from;
  const match = pattern.exec(text);
  return match && { start: match.index, end: match.index + match[0].length };
}

// True when each pattern matches after the previous one's match ends. Taking
// the first match each time leaves the most text for the next, so this
// decides what /a[\s\S]*?b[\s\S]*?c/ decides, in linear time.
function inOrder(text, ...patterns) {
  let from = 0;
  for (const pattern of patterns) {
    const match = searchFrom(text, pattern, from);
    if (!match) return false;
    from = match.end;
  }
  return true;
}

const onOneLine = (text, ...patterns) => text.split("\n").some((line) => inOrder(line, ...patterns));

// A download that saves a file (by an output option, or wget and
// DownloadFile on their own), then something that runs a file.
function downloadsThenRuns(flat) {
  const download = searchFrom(flat, FILE_DOWNLOADER, 0);
  if (!download) return false;
  const ends = [searchFrom(flat, SAVING_DOWNLOADER, download.start), searchFrom(flat, OUTPUT_OPTION, download.end)]
    .filter(Boolean).map((match) => match.end);
  return ends.length > 0 && searchFrom(flat, RUNS_FILE, Math.min(...ends)) !== null;
}

const ruleMatches = (rule, text) => (rule.test ? rule.test(text) : rule.pattern.test(text));

// Patterns over the flattened, lowercased whole command (quotes removed and
// string concatenation joined), for things that span commands or live in
// .NET/COM calls.
const TEXT_RULES = [
  { category: "remote_code", label: "Downloads and runs code",
    test: (flat) => onOneLine(flat, DOWNLOADER, PIPED_INTERPRETER), reason: "pipes downloaded content straight into an interpreter" },
  { category: "remote_code", label: "Downloads and runs code",
    test: (flat) => inOrder(flat, /\biex\b|invoke-expression/g, FETCHER) || /(downloadstring|downloaddata)\s*\(/.test(flat),
    reason: "fetches code from the network and runs it" },
  { category: "remote_code", label: "Downloads and runs code",
    test: (flat) => downloadsThenRuns(flat), reason: "downloads a program or script and then runs it" },
  { category: "remote_code", label: "Downloads and runs code",
    test: (flat) => onOneLine(flat, /\b(?:bash|sh|zsh|source)\b|(?:^|[\s;&|(])\.(?=\s)/g, /(?:<\s*\(\s*|\$\(\s*)(?:curl|wget)\b/g),
    reason: "runs a script fetched from the network" },
  // python3 -c "$(curl ...)", node -e "$(wget -qO- ...)", python3 <(curl ...)
  { category: "remote_code", label: "Downloads and runs code",
    test: (flat) => onOneLine(flat, CODE_INTERPRETER_WORD, FETCHED_PROGRAM), reason: "runs a script fetched from the network" },
  { category: "remote_code", label: "Runs obfuscated code",
    test: (flat) => inOrder(flat, /frombase64string/g, /\biex\b|invoke-expression|scriptblock|\.invoke\(|assembly\]::load|\binvoke\b/g)
      || inOrder(flat, /\biex\b|invoke-expression|scriptblock\]::create/g, /frombase64string/g),
    reason: "decodes hidden base64 content and runs it" },
  { category: "remote_code", label: DYNAMIC_LABEL,
    pattern: /scriptblock\]::create\s*\(|reflection\.assembly\]::(load|loadfrom|loadfile)\s*\(|executioncontext\.invokecommand|\$executioncontext\b[^\n]*invoke/,
    reason: "builds and runs code at run time" },
  { category: "remote_code", label: DYNAMIC_LABEL,
    pattern: /[&.]\s*\(\s*(gcm|get-command|get-alias|gal)\b[^)]*[*?]/, reason: "resolves a hidden command name with wildcards" },
  // Named anywhere, not only assigned: "$d = $PSDefaultParameterValues"
  // makes $d the same table.
  { category: "remote_code", label: REDEFINES_LABEL, pattern: /psdefaultparametervalues/,
    reason: "$PSDefaultParameterValues gives later commands parameters that are not written on them (Remove-Item:Recurse)" },
  { category: "remote_code", label: REDEFINES_LABEL,
    pattern: /\$\{?(?:(?:global|script|local|private):)?(?:alias|function):[^\s=;}]+\}?\s*(?:\?\?|[-+*/%])?=(?!=)/,
    reason: "assigning to the alias: or function: drive redefines a command for later calls" },
  { category: "remote_code", label: WMI_PROCESS_LABEL,
    pattern: /\bwin32_process\b[^\n]*\bcreate\b|\bcreate\b[^\n]*\bwin32_process\b/, reason: WMI_PROCESS_REASON },
  { category: "remote_code", label: "Calls native Windows APIs (P/Invoke)",
    test: (flat) => flat.includes("add-type") && flat.includes("dllimport"), reason: "compiles code that calls native Windows functions directly" },
  { category: "desktop_takeover", label: TAKEOVER_LABEL,
    test: (flat) => flat.includes("add-type") && flat.includes("dllimport"), reason: "native API calls can send input to or switch the user's windows" },
  { category: "desktop_takeover", label: TAKEOVER_LABEL,
    pattern: /sendkeys|\.sendwait\s*\(|appactivate|keybd_event|mouse_event|\bsendinput\b|setcursorpos|setforegroundwindow|bringwindowtotop|switchtothiswindow|showwindow(async)?\b|setwindowpos|setactivewindow|\buser32(\.dll)?\b|cursor\]::position\s*=|\.cursor\]?::position\s*=|attachthreadinput|lockworkstation|\bpostmessage\b|\bsendmessage\b/,
    reason: "sends synthetic keyboard/mouse input or switches the active window" },
  { category: "desktop_takeover", label: TAKEOVER_LABEL,
    pattern: /diagnostics\.process\]::start\s*\(|shell\.application[\s\S]*\.(open|shellexecute|explore|minimizeall|undominimizeall|tilehorizontally|windowswitcher|toggledesktop)\b|wscript\.shell[\s\S]*\.(run|exec)\s*\(|\bshellexecute(ex)?\b/,
    reason: "opens an app, document or URL in your session, which can take focus" },
  { category: "desktop_takeover", label: SCREEN_LABEL,
    pattern: /copyfromscreen|graphics\]::fromhwnd|\bprintwindow\b|\bbitblt\b|\bgetdc\s*\(|windows\.graphics\.capture|windows\.media\.ocr|savescreenshot|\bscreen\]::primaryscreen[\s\S]*(bitmap|graphics)/,
    reason: "takes a screenshot or reads the screen, which Wingman does not do" },
  { category: "destructive", label: "Deletes files recursively",
    pattern: /io\.directory\]::delete\s*\([^)]*,\s*\$?true|filesystem\]::deletedirectory\s*\(|deletedirectory\s*\(/, reason: "deletes a folder tree through .NET" },
  { category: "destructive", label: "Clears event logs",
    pattern: /\.clearlog\s*\(|\.cleareventlog\s*\(|diagnostics\.eventlog\]::delete\s*\(/, reason: "the records of a cleared event log cannot be recovered" },
  { category: "system_config", label: "Changes system environment variables",
    pattern: /environment\]::setenvironmentvariable\s*\([^)]*machine/, reason: "sets a machine-wide environment variable" },
  { category: "process_power", label: "Kills processes",
    // .Kill() on any expression; PowerShell 7 also has .Kill($true), which ends the whole process tree.
    pattern: /(?:[)\]}]|\$[\w:]+)\s*\.kill\s*\(\s*(?:\$?true)?\s*\)/, reason: "terminating processes can lose unsaved work in other apps" },
  { category: "credentials", label: "Accesses saved credentials or secrets",
    pattern: /\blogin data\b|\blogins\.json\b|\bkey4\.db\b|\bcookies\.sqlite\b|(user data|\/default\/|\\default\\|profiles?[\\/]|chrome|edge|firefox|brave|mozilla)[^\n]*[\\/](cookies|network[\\/]cookies|web data|local state)\b/,
    reason: "reads browser saved passwords or cookies" },
  { category: "credentials", label: "Accesses saved credentials or secrets",
    pattern: /\.ssh[\\/]+id_[a-z0-9_]+(?![a-z0-9_]*\.pub)|\.ssh[\\/]+[a-z0-9_-]*\.(pem|key|ppk)\b|\.aws[\\/]credentials|\.git-credentials|\.netrc\b|\.docker[\\/]config\.json|\.kube[\\/]config/,
    reason: "reads private keys or stored credentials" },
  { category: "credentials", label: "Accesses saved credentials or secrets",
    pattern: /[\\/]config[\\/](sam|system|security)\b|ntds\.dit|\blsass\b[\s\S]*(dump|minidump|comsvcs|procdump)|(dump|minidump|comsvcs|procdump)[\s\S]*\blsass\b|comsvcs(\.dll)?[\s,]+(#?24\b|minidump)|out-minidump|\bmimikatz\b|sekurlsa|lsadump::|invoke-mimikatz/,
    reason: "dumps password hashes or credential memory" },
  { category: "credentials", label: "Accesses saved credentials or secrets",
    pattern: /getnetworkcredential\s*\(\s*\)\s*\.password|get-credential[\s\S]*(export-clixml|out-file|set-content|convertfrom-securestring)|ptrtostringauto[\s\S]*securestringtobstr|securestringtobstr/,
    reason: "exports a credential in readable form" },
  // Every Wingman folder but the ones the model is told to use: tools are
  // imported and skills read into the prompt on the next round. The data
  // folder is known by every name it has had or will have (.edith, .wingman)
  // and by its own (src/data-dir.js), so a move never leaves it unguarded.
  { category: "credentials", label: "Accesses Wingman's private config or secrets",
    pattern: new RegExp(String.raw`(?:${dataFolderNamePattern(undefined, { lowerCase: true })})\b(?![\\/]+(outputs|downloads|attachments|artifacts|scratch)(?![\w.-])(?![^\s'"]*\.\.))`),
    reason: "Wingman's folder holds API keys and saved sign-ins, the approvals file that controls what runs without asking, and the tools and skills it loads" },
];

// ---------------------------------------------------------------------------
// Classification

// PowerShell 7's null-conditional member and index access ($p?.Kill(),
// $a?[0]) read as plain access for the rules that look for a member.
const nullConditionalAsPlain = (text) => text.replace(/\?(?=[.[])/g, "");

function flatten(text, shell) {
  let flat = text.toLowerCase();
  if (shell === "powershell") flat = nullConditionalAsPlain(flat.replace(/`(\r?\n)/g, " ").replace(/`/g, "").replace(/(^|\s)[\u2013\u2014\u2015](?=[a-z?])/g, "$1-"));
  if (shell === "bash") flat = flat.replace(/\\\r?\n/g, "");
  if (shell === "cmd") flat = flat.replace(/\^\r?\n/g, "").replace(/\^(.)/g, "$1");
  // Join string concatenation ('Send'+'Keys', "a""b") and drop quote marks.
  flat = flat.replace(/(["'])\s*\+\s*(["'])/g, "").replace(/''|""/g, "").replace(/["']/g, "");
  return flat.replace(/[ \t]+/g, " ");
}

const UNIX_SHELLS = ["bash", "sh", "zsh", "dash", "ksh", "fish"];

// The options of pwsh (PowerShell 7) and powershell.exe (5.1), in the order
// PowerShell 7 tries them, each with the shortest abbreviation it accepts
// ("-exec" is -ExecutionPolicy, "-win" -WindowStyle, "-c" -Command). kind is
// what the option does with the words after it: "switch" (nothing), "value"
// (takes the next word), "directory" (-WorkingDirectory), "command" (the
// rest is the command), "commandWithArgs" (the next word is the command, the
// rest its $args), "encoded" (the next word is the command in base64),
// "file" (the next word is the script, the rest its arguments).
const POWERSHELL_OPTIONS = [
  ["help", "h"], ["?", "?"], ["login", "l"], ["noexit", "noe"], ["noprofile", "nop"], ["nologo", "nol"], ["noninteractive", "noni"],
  ["socketservermode", "so"], ["servermode", "s"], ["namedpipeservermode", "nam"], ["sshservermode", "sshs"],
  ["noprofileloadtime", "noprofileloadtime"], ["interactive", "i"],
  ["configurationfile", "configurationfile", "value"], ["configurationname", "config", "value"], ["custompipename", "custompipename", "value"],
  ["command", "c", "command"], ["commandwithargs", "commandw", "commandWithArgs"], ["cwa", "cwa", "commandWithArgs"],
  ["windowstyle", "w", "value"], ["file", "f", "file"], ["executionpolicy", "ex", "value"], ["ep", "ep", "value"],
  ["encodedcommand", "e", "encoded"], ["ec", "ec", "encoded"], ["encodedarguments", "encodeda", "value"], ["ea", "ea", "value"],
  ["settingsfile", "settings", "value"], ["sta", "sta"], ["mta", "mta"],
  ["workingdirectory", "wo", "directory"], ["wd", "wd", "directory"],
  ["removeworkingdirectorytrailingcharacter", "removeworkingdirectorytrailingcharacter"],
  ["version", "v", "value"], ["outputformat", "o", "value"], ["of", "of", "value"], ["inputformat", "in", "value"], ["if", "if", "value"],
  // Windows PowerShell 5.1 only.
  ["psconsolefile", "psconsolefile", "value"],
];

// The option word of a pwsh command line without its dashes ("-", "--", or
// on Windows "/"), lowercased, and a value written onto it ("-File:x.ps1"),
// or null for a word that is not an option.
function powerShellOptionWord(word) {
  const match = /^(?:[-\u2013\u2014\u2015]{1,2}|\/(?=[a-z?]+(?::|$)))([^:]*)(?::(.*))?$/i.exec(word);
  return match && word !== "-" ? { key: match[1].toLowerCase(), inline: match[2] } : null;
}

// The kind of an option word (see POWERSHELL_OPTIONS), or "unknown". A word
// shorter than PowerShell's own abbreviation that still starts only options
// of one kind ("-conf": both -Configuration* take a value) is read as that
// kind, so a value is never taken for the command.
function powerShellOptionKind(key) {
  const exact = POWERSHELL_OPTIONS.find(([name, shortest]) => key.length >= shortest.length && name.startsWith(key));
  if (exact) return exact[2] ?? "switch";
  const kinds = new Set(POWERSHELL_OPTIONS.filter(([name]) => key && name.startsWith(key)).map(([, , kind]) => kind ?? "switch"));
  return kinds.size === 1 ? [...kinds][0] : "unknown";
}

// What pwsh or powershell.exe is told to run, read from its command line the
// way PowerShell reads it: { mode, text, file, trailing, workingDirectory,
// unknown, end }.
//   mode   "command", "commandWithArgs", "encoded", "file", "positional"
//          (the first word that is no option: the script for pwsh, the
//          command for powershell.exe; its text is classified either way),
//          "stdin" (-Command -, -File -, a lone -) or "none"
//   text   the command text; trailing: what -CommandWithArgs passes as $args
//   end    the index in args where the command or script starts
//   unknown  an option this reader does not know stood before a word, so
//          that word may be its value or the command
function powerShellLaunch(args, rawArgs) {
  const launch = { mode: "none", unknown: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-") return { ...launch, mode: "stdin" };
    const option = powerShellOptionWord(rawArgs[i]);
    if (!option) return { ...launch, mode: "positional", text: rawArgs.slice(i).join(" "), file: rawArgs[i], end: i };
    const kind = powerShellOptionKind(option.key);
    const at = option.inline === undefined ? i + 1 : i;
    const value = option.inline ?? rawArgs[i + 1];
    if (kind === "switch") continue;
    if (kind === "unknown") { launch.unknown ||= value !== undefined && !powerShellOptionWord(value); continue; }
    if (["command", "file"].includes(kind) && value === "-") return { ...launch, mode: "stdin" };
    if (kind === "command") return { ...launch, mode: kind, text: [option.inline, ...rawArgs.slice(i + 1)].filter((word) => word !== undefined).join(" "), end: at };
    if (kind === "commandWithArgs") return { ...launch, mode: kind, text: value ?? "", trailing: rawArgs.slice(at + 1), end: at };
    if (kind === "encoded") return { ...launch, mode: kind, text: value ? Buffer.from(value, "base64").toString("utf16le") : "", end: at };
    if (kind === "file") return { ...launch, mode: kind, file: value, end: at };
    if (kind === "directory") launch.workingDirectory = value ?? "";
    i = at;
  }
  return launch;
}

// $args, @args or $input in a command given -CommandWithArgs: it runs the
// words that follow it, whatever they are.
const RUNS_ITS_ARGUMENTS = /[$@](?:args|input)\b/i;

function nestedShellCommand(name, args, rawArgs) {
  if (name === "cmd") {
    const index = args.findIndex((arg) => /^\/[ckr]/.test(arg));
    if (index < 0) return null;
    const inline = rawArgs[index].slice(2);
    return { shell: "cmd", text: [inline, ...rawArgs.slice(index + 1)].filter(Boolean).join(" ") };
  }
  if (name === "powershell" || name === "pwsh") {
    const launch = powerShellLaunch(args, rawArgs);
    return { shell: "powershell", ...launch, text: launch.text || null,
      dynamic: launch.mode === "commandWithArgs" && RUNS_ITS_ARGUMENTS.test(launch.text) };
  }
  if (UNIX_SHELLS.includes(name)) {
    const index = args.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg));
    return index >= 0 && rawArgs[index + 1] !== undefined ? { shell: "bash", text: rawArgs[index + 1] } : null;
  }
  if (name === "wsl") {
    const index = args.findIndex((arg) => ["-e", "--exec", "--", "-c"].includes(arg));
    return { shell: "bash", text: rawArgs.slice(index >= 0 ? index + 1 : args.findIndex((arg) => !arg.startsWith("-"))).join(" ") };
  }
  return null;
}

const PREFIX_COMMANDS = new Set(["env", "xargs", "timeout", "watch", "nice", "ionice", "strace"]);

// Options of the prefix commands whose value is the next word, as written
// (-P takes one for xargs, -p does not): "sudo -u deploy <command>",
// "nice -n 10 <command>". A value written onto its option (-udeploy,
// --user=deploy) is one word and needs no entry.
const PREFIX_VALUE_FLAGS = {
  sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-r", "-T", "-t", "-U", "--user", "--group", "--host", "--prompt", "--close-from",
    "--chdir", "--chroot", "--role", "--command-timeout", "--type", "--other-user"],
  doas: ["-u", "-C"],
  gsudo: ["-u", "--user", "-i", "--integrity", "--loglevel", "--chdir"],
  pkexec: ["--user"],
  env: ["-u", "--unset", "-C", "--chdir"],
  timeout: ["-s", "--signal", "-k", "--kill-after"],
  nice: ["-n", "--adjustment"],
  ionice: ["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"],
  stdbuf: ["-i", "-o", "-e", "--input", "--output", "--error"],
  strace: ["-a", "-b", "-e", "-E", "-I", "-o", "-O", "-p", "-P", "-s", "-S", "-u", "-U", "-X"],
  watch: ["-n", "--interval", "-q", "--equexit"],
  exec: ["-a"],
  time: ["-o", "-f", "--output", "--format"],
  caffeinate: ["-t", "-w"],
  xargs: ["-n", "-P", "-L", "-I", "-s", "-a", "-d", "-E", "-J", "-R", "-S",
    "--max-args", "--max-procs", "--max-lines", "--max-chars", "--arg-file", "--delimiter", "--eof", "--replace"],
};

// In a group of short options only the last can take the next word
// ("-nu deploy"); after an earlier one the rest is its value ("-uroot").
function takesNextWord(name, option) {
  const flags = PREFIX_VALUE_FLAGS[name];
  if (!flags) return false;
  if (flags.includes(option)) return true;
  if (!/^-[A-Za-z]{2,}$/.test(option)) return false;
  return [...option.slice(1)].findIndex((letter) => flags.includes(`-${letter}`)) === option.length - 2;
}

const FIND_EXEC = ["-exec", "-execdir", "-ok", "-okdir"];

// find ... -exec <command> ; -exec <command> + : each command it runs.
function findExecCommands(args, tokens) {
  const found = [];
  for (let index = 0; index < args.length; index++) {
    if (!FIND_EXEC.includes(args[index])) continue;
    let end = args.findIndex((arg, position) => position > index && (arg === ";" || arg === "+"));
    if (end < 0) end = args.length;
    if (end > index + 1) found.push(tokens.slice(index + 1, end));
    index = end;
  }
  return found;
}

// su [options] [user] -c <command line>: the command line, wherever it stands.
function suCommand(args, tokens) {
  const index = args.findIndex((arg) => arg === "-c" || arg === "--command" || arg.startsWith("--command="));
  if (index < 0) return [];
  if (args[index].startsWith("--command=")) return [[{ value: tokens[index].value.slice("--command=".length), quoted: true }]];
  return index + 1 < tokens.length ? [[tokens[index + 1]]] : [];
}

// The commands a command runs from its own arguments: what follows a prefix
// (sudo, timeout 60, nice -n 10, xargs) and each -exec of find. Each is a
// list of tokens; one quoted token is a whole command line.
function innerCommands(name, args, tokens) {
  if (name === "find") return findExecCommands(args, tokens);
  if (name === "su") return suCommand(args, tokens);
  if (!ELEVATORS.has(name) && !PASSTHROUGH.has(name) && !PREFIX_COMMANDS.has(name)) return [];
  let i = 0;
  while (i < args.length && (args[i].startsWith("-") || /^\w+=/.test(args[i]))) {
    // env -S 'command line'
    if (name === "env" && ["-S", "--split-string"].includes(tokens[i].value)) return tokens[i + 1] ? [[{ ...tokens[i + 1], quoted: true }]] : [];
    i += takesNextWord(name, tokens[i].value) ? 2 : 1;
  }
  // timeout [options] <duration> <command>
  if (name === "timeout") i++;
  if (name === "runas") i = args.findIndex((arg) => !arg.startsWith("/"));
  return i >= 0 && i < tokens.length ? [tokens.slice(i)] : [];
}

// Start-Process parameters whose value is the next argument and is not part
// of the command line that gets started.
const START_PROCESS_VALUE_PARAMS = ["workingdirectory", "verb", "windowstyle", "credential", "redirectstandardinput",
  "redirectstandardoutput", "redirectstandarderror"];

// Start-Process <program> [-ArgumentList] <arguments>: the command line the
// new process is started with, as text to classify. Every form of the
// argument list reads as text: one string ('/c del x'), several ('/c',
// 'del x') or an array (@('/c', 'del x')), whose commas are then spaces.
function startProcessCommandLines(tokens) {
  let program = null;
  const words = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const param = token.quoted ? null : /^-([a-z][\w-]*)$/i.exec(token.value)?.[1].toLowerCase();
    if (!param) {
      const array = token.bodies?.length === 1 && /^@?\(\.\.\.\)$/.test(token.value) ? token.bodies[0] : token.value;
      words.push(array.replace(/^@\(([\s\S]*)\)$/, "$1"));
    } else if ("filepath".startsWith(param)) program = tokens[++i]?.value ?? "";
    else if (!"wait".startsWith(param) && START_PROCESS_VALUE_PARAMS.some((name) => name.startsWith(param))) i++;
  }
  if (program === null) program = words.shift();
  if (!program) return [];
  const line = [/\s/.test(program) ? `"${program}"` : program, ...words].join(" ");
  return line.includes(",") ? [line, line.replace(/,/g, " ")] : [line];
}

// The folder Start-Process -WorkingDirectory starts the program in, as
// written, or undefined.
function startProcessFolder(tokens) {
  for (let i = 0; i < tokens.length - 1; i++) {
    const param = tokens[i].quoted ? null : /^-([a-z][\w-]*)$/i.exec(tokens[i].value)?.[1].toLowerCase();
    if (param?.length >= 2 && "workingdirectory".startsWith(param)) return tokens[i + 1].value;
  }
  return undefined;
}

// cmd: start ["title"] [/d path] [/b /min /wait ...] program [arguments]
function cmdStartCommand(tokens) {
  let i = tokens[0]?.quoted ? 1 : 0;
  while (i < tokens.length && tokens[i].value.startsWith("/")) i += /^\/d$/i.test(tokens[i].value) ? 2 : 1;
  return tokens.slice(i);
}

// ssh options whose value is the next argument ("-p 22"; "-p22" carries it).
const SSH_VALUE_FLAGS = "BbcDEeFIiJLlmOopQRSWw";

// The tokens after the host in "ssh [options] host [command ...]": what the
// remote shell runs. null when no host is given.
function sshRemoteCommand(tokens) {
  let i = 0;
  for (; i < tokens.length && /^-./.test(tokens[i].value); i++) {
    const flags = tokens[i].value.slice(1);
    if ([...flags].findIndex((flag) => SSH_VALUE_FLAGS.includes(flag)) === flags.length - 1) i++;
  }
  return i < tokens.length ? tokens.slice(i + 1) : null;
}

const CODE_INTERPRETERS = new Set(["python", "python3", "py", "node", "perl", "ruby", "php"]);

// What an interpreter runs from its standard input when it is given no script
// or command: "bash", "powershell" or "cmd" for a shell, "code" for a language
// this classifier does not read, null when its input is data (or unused).
function stdinLanguage(name, args, rawArgs = args) {
  if (UNIX_SHELLS.includes(name)) {
    if (args.some((arg) => /^-[a-z]*c[a-z]*$/.test(arg))) return null;
    if (args.some((arg) => /^-[a-z]*s[a-z]*$/.test(arg))) return "bash";
    let i = 0;
    while (i < args.length && /^[-+]/.test(args[i])) i += ["-o", "+o", "--rcfile", "--init-file"].includes(args[i]) ? 2 : 1;
    return i >= args.length ? "bash" : null;
  }
  if (name === "powershell" || name === "pwsh") return ["stdin", "none"].includes(powerShellLaunch(args, rawArgs).mode) ? "powershell" : null;
  if (name === "cmd") return args.some((arg) => /^\/[ckr]/.test(arg)) ? null : "cmd";
  // A login shell: su [-] [user], sudo -i, sudo -s.
  if (name === "su") return args.some((arg) => arg === "-c" || arg.startsWith("--command")) ? null : "bash";
  if (name === "sudo" || name === "doas") return args.length && args.every((arg) => /^-[a-z]*[is][a-z]*$|^--(login|shell)$/.test(arg)) ? "bash" : null;
  if (CODE_INTERPRETERS.has(name)) {
    const dash = args.indexOf("-");
    const scriptGiven = (arg) => !arg.startsWith("-") || /^-[cmepnr]/.test(arg) || /^--(eval|print|run)\b/.test(arg);
    return !args.length || (dash >= 0 && !args.slice(0, dash).some(scriptGiven)) ? "code" : null;
  }
  return null;
}

// Text that has a variable or a substitution where the command would be
// ("$cmd", "$cmd --force", "$(curl ...)", scanned or as written in a
// here-document): what runs is not written in the command.
const OPAQUE_TEXT = /^\s*(?:(?:\$(?:[\w:]+|[@*]|\{[^}]*\})|\$?\(\.\.\.\))(?=\s|$)|\$\(|`)/;
const PRINTERS = new Set(["echo", "printf", "write-output", "write"]);

// What a command writes to its output, when that text is in the command: a
// bare string, echo / printf / Write-Output with its arguments, cat of a
// here-document. null when the output cannot be read from the command.
function printedText(command, shell) {
  if (command.tokens.length === 1 && command.tokens[0].quoted) return command.tokens[0].value;
  const read = readCommand(command.tokens, shell);
  if (!read) return null;
  if (PRINTERS.has(read.name)) {
    return read.list.slice(1).filter((token) => token.quoted || !/^-[a-z]+$/i.test(token.value)).map((token) => token.value).join(" ");
  }
  if (read.name === "cat" && !read.rawArgs.length && command.inputs?.length) return command.inputs.map((input) => input.text).join("\n");
  return null;
}

// What an interpreter runs from standard input: a here-document, a
// here-string, or the output of the command piped into it. Text that is in
// the command is classified in the interpreter's language. Input that is not
// (another command's output, a variable) runs unseen, and is flagged.
function classifyStandardInput(language, name, ctx, depth, add) {
  const stdin = ctx.stdin;
  if (!stdin) return;
  const texts = stdin.inputs.map((input) => input.text);
  const printed = stdin.feeder ? printedText(stdin.feeder, stdin.shell) : "";
  if (printed !== null) texts.push(printed);
  if (printed === null || texts.some((text) => OPAQUE_TEXT.test(text))) {
    add("remote_code", DYNAMIC_LABEL, `${name} runs what it reads from standard input, and that input is not written in the command`);
  }
  if (language === "code") return;
  for (const text of texts) classifyInto(text, { ...ctx, shell: language, stdin: undefined }, depth + 1, add);
}

// A command line handed to a launcher is classified like one typed directly.
function classifyLaunched({ list, name, rawArgs, args }, ctx, depth, add) {
  if (START_PROCESS.includes(name)) {
    const started = ctx.shell === "cmd" ? cmdStartCommand(list.slice(1)) : [];
    if (started.length) classifySegment(started, ctx, depth + 1, add, true);
    const startedIn = nestedContext(ctx, { shell: ctx.shell, workingDirectory: startProcessFolder(list.slice(1)) });
    if (ctx.shell !== "cmd") for (const line of startProcessCommandLines(list.slice(1))) classifyInto(line, startedIn, depth + 1, add);
  }
  if (name === "eval" && rawArgs.length) {
    const text = rawArgs.join(" ");
    if (OPAQUE_TEXT.test(text)) add("remote_code", DYNAMIC_LABEL, "eval runs text that is not visible in the command");
    classifyInto(text, ctx, depth + 1, add);
  }
  if (name === "wmic" && createsWmiProcess(args)) {
    classifyInto(rawArgs.slice(args.indexOf("create") + 1).join(" "), { ...ctx, shell: "cmd" }, depth + 1, add);
  }
  if (name === "ssh") {
    const remote = sshRemoteCommand(list.slice(1));
    const remoteCtx = { ...ctx, shell: "bash", remote: true };
    if (remote?.length) classifyInto(remote.map((token) => token.value).join(" "), remoteCtx, depth + 1, add);
    else if (remote) classifyStandardInput("bash", name, remoteCtx, depth, add);
  }
  const language = stdinLanguage(name, args, rawArgs);
  if (language) classifyStandardInput(language, name, ctx, depth, add);
}

// handedOn: the tokens are what another command runs (sudo <command>,
// find -exec <command>), not a command the shell read itself.
function classifySegment(tokens, ctx, depth, add, handedOn = false) {
  // Writes to system locations through redirection. "> /etc/hosts" alone,
  // a command with no words, still empties the file.
  if (ctx.redirects?.some((target) => !DEVICE_SINK.test(target) && isSystemPath(resolvedWriteTarget(target, ctx)))) {
    add("destructive", "Modifies files in a system location", "redirects output into a system folder");
  }
  const command = readCommand(tokens, ctx.shell);
  if (!command) return;
  if (tooDeep(depth, add)) return;
  const { list, name, rawArgs, args } = command;
  const nested = nestedShellCommand(name, args, rawArgs);
  visitCommand(command, nested, handedOn || command.sourced || ctx.source?.called === true, ctx);
  const source = DELETE.includes(name) ? deleteInputSource(args, ctx) : null;
  const ruleCtx = { ...ctx, name, raw: rawArgs, literalFirstArg: Boolean(list[1]?.quoted) && !/\(\.\.\.\)|\$/.test(list[1]?.value ?? ""),
    piped: source && pipedTargets(source, ctx.shell) };
  for (const rule of SEGMENT_RULES) {
    if (rule.commands ? !rule.commands.includes(name) : !rule.match(name)) continue;
    const reason = rule.test(args, ruleCtx);
    if (reason) add(rule.category, rule.label, typeof reason === "string" ? reason : rule.label);
  }
  if (nested) classifyNested(nested, name, ctx, depth, add);
  if (["invoke-expression", "iex"].includes(name) && ruleCtx.literalFirstArg) {
    classifyInto(rawArgs[0], ctx, depth + 1, add);
  }
  // What xargs runs takes its arguments from xargs's input.
  const innerCtx = name === "xargs" ? { ...ctx, xargsInput: ctx.source?.upstream ?? [] } : ctx;
  for (const inner of innerCommands(name, args, list.slice(1))) {
    // sudo sh -c ..., runas "cmd /c ...": a single quoted argument is a command line.
    if (inner.length === 1 && inner[0].quoted && /\s/.test(inner[0].value)) classifyInto(inner[0].value, innerCtx, depth + 1, add);
    else classifySegment(inner, innerCtx, depth + 1, add, true);
  }
  classifyLaunched(command, ctx, depth, add);
}

// The command as commandsRun reports it. The command text of pwsh -Command
// is reported as the commands it holds, not as words of pwsh. A pwsh given
// -WorkingDirectory is reported in both folders: the script it is given may
// be found from either.
function visitCommand(command, nested, launched, ctx) {
  if (!ctx.visit) return;
  const ownWords = nested?.end !== undefined && !["file", "positional"].includes(nested.mode);
  const read = { ...command, list: ownWords ? command.list.slice(0, nested.end + 1) : command.list, launched };
  ctx.visit(read, ctx);
  if (nested?.workingDirectory !== undefined) ctx.visit(read, nestedContext(ctx, nested));
}

// The context a nested shell's command text runs in: its shell, and the
// folder -WorkingDirectory names. folders lists those folders as written,
// outermost first (for src/command-scripts.js).
function nestedContext(ctx, { shell, workingDirectory }) {
  const inner = { ...ctx, shell };
  if (workingDirectory === undefined) return inner;
  return { ...inner, cwd: folderAt(ctx.cwd, workingDirectory, shell), folders: [...(ctx.folders ?? []), workingDirectory] };
}

// The text a nested shell runs (cmd /c, pwsh -Command, -EncodedCommand,
// -CommandWithArgs and the words it passes on), classified where it runs.
function classifyNested(nested, name, ctx, depth, add) {
  if (nested.unknown) add("remote_code", UNREAD_LABEL, `${name} is given an option this check does not know, so the word after it may be the command it runs`);
  const inner = nestedContext(ctx, nested);
  if (nested.text) classifyInto(nested.text, inner, depth + 1, add);
  if (nested.dynamic) add("remote_code", DYNAMIC_LABEL, "-CommandWithArgs runs the words that follow it as part of its command");
  if (nested.trailing?.length) classifyInto(nested.trailing.join(" "), inner, depth + 1, add);
}

// Commands nested deeper than MAX_DEPTH are not read: say so, never pass
// them as checked ("nice nice nice nice nice rm -rf ~").
function tooDeep(depth, add) {
  if (depth <= MAX_DEPTH) return false;
  add("remote_code", UNREAD_LABEL, "commands are nested too deeply to be checked");
  return true;
}

// Commands that change the working directory, and their parameters that
// take a value which is not the new folder.
const FOLDER_CHANGERS = new Set(["cd", "chdir", "set-location", "sl", "pushd", "push-location", "popd", "pop-location"]);
const FOLDER_VALUE_PARAMS = new Set(["-stackname"]);

// The working directory after a command: the folder a cd, Set-Location or
// pushd names, so the commands after it are judged where they run. A target
// that is not written in the command (a variable, "cd -", popd) leaves the
// root of the drive, where nothing counts as inside the workspace. Every
// other command leaves it as it was.
function workingDirectoryAfter(tokens, ctx) {
  const command = readCommand(tokens, ctx.shell);
  if (!command || !FOLDER_CHANGERS.has(command.name)) return ctx.cwd;
  if (/^(popd|pop-location)$/.test(command.name)) return folderAt(ctx.cwd, "", ctx.shell);
  const target = folderChangeTarget(command);
  return target === null ? (ctx.shell === "bash" ? posix : win32).join(homedir()) : folderAt(ctx.cwd, target, ctx.shell);
}

// The folder a target names from cwd. One that is not written in the command
// (a variable, "cd -", nothing) is the root of the drive, where nothing
// counts as inside the workspace.
function folderAt(cwd, target, shell) {
  const path = shell === "bash" ? posix : win32;
  if (!target || /[$%*?`]|\(\.\.\.\)/.test(target) || target === "-") return path.parse(path.resolve(cwd)).root;
  if (/^~(?=$|[\\/])/.test(target)) return path.join(homedir(), target.slice(1));
  return path.resolve(cwd, target);
}

// The folder argument of a cd-like command as written, null when it names
// none (cd alone goes to the home folder), "" when it cannot be told.
function folderChangeTarget({ list, args }) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (FOLDER_VALUE_PARAMS.has(arg)) { index += 1; continue; }
    if (arg === "--" || /^-[a-z]/.test(arg) || /^\/d$/.test(arg)) continue;
    return list[index + 1].value;
  }
  return null;
}

// PowerShell's call operator on a variable (& $v, . $v) runs whatever $v
// holds. variableKey is its name without a scope ($script:v is v).
const variableKey = (name) => name.toLowerCase().replace(/^(?:global|script|local|private|using):/, "");
const CALLED_VARIABLE = /^\$\{?((?:(?:global|script|local|private|using):)?\w+)\}?$/i;
// What PowerShell itself puts in a variable: the pipeline's object, a
// script's or function's arguments, its input.
const AUTOMATIC_INPUTS = new Set(["_", "psitem", "args", "input", "this"]);

// The variable a scanned command runs with & or ., and the words after it.
function calledVariable(command) {
  const [first, second] = command.tokens;
  const dotted = first?.value === "." && !first.quoted;
  const word = dotted ? second : first;
  if (!(dotted || command.called) || !word || word.quoted) return null;
  const match = CALLED_VARIABLE.exec(word.value);
  return match ? { key: variableKey(match[1]), rest: command.tokens.slice(dotted ? 2 : 1) } : null;
}

// An assignment written at the start of a scanned command ($v = 'x',
// $v='x', [string]$v += $y, $v.Name = 1): { key, operator, member, value,
// constant }, value being the words assigned and constant the text of a
// value that is one quoted string with nothing expanded in it, as written
// in text ('Stop-'+'Computer' is one word to the scanner, not a constant).
// null when the command is no assignment.
const ASSIGNED_VARIABLE = /^(?:\[[^\]]*\])*\$\{?([\w:?]+?)\}?((?:\.\w+|\[[^\]]*\])*)$/;
const QUOTED_CONSTANT = /^(?:'(?:[^']|'')*'|"(?:[^"$`]|"")*")$/;
function scannedAssignment(tokens, text) {
  const [first, second] = tokens;
  if (!first) return null;
  // The source of a value that starts inside token (after its operator) or
  // is the one token after it.
  const written = (token, after) => (token ? text.slice(token.start, token.end).replace(after ? /^[^=]*=/ : /^/, "").trim() : "");
  const result = (target, operator, value, source) => ({ key: variableKey(target[1]), operator, member: target[2], value,
    constant: operator === "=" && !target[2] && value.length === 1 && QUOTED_CONSTANT.test(source) });
  const glued = ASSIGNMENT.exec(first.value);
  if (glued && (!first.quoted || first.quotedFrom >= glued[1].length + glued[2].length)) {
    const target = ASSIGNED_VARIABLE.exec(glued[1]);
    if (!target) return null;
    if (!glued[3]) return result(target, glued[2], tokens.slice(1), written(tokens[1], false));
    return result(target, glued[2], [{ value: glued[3], quoted: first.quoted }, ...tokens.slice(1)], written(first, true));
  }
  const target = !first.quoted && ASSIGNED_VARIABLE.exec(first.value);
  const spaced = target && second && /^((?:\?\?|[-+*/%])?=)(.*)$/s.exec(second.value);
  if (!spaced || (second.quoted && !(second.quotedFrom >= spaced[1].length))) return null;
  if (!spaced[2]) return result(target, spaced[1], tokens.slice(2), written(tokens[2], false));
  return result(target, spaced[1], [{ value: spaced[2], quoted: second.quoted }, ...tokens.slice(2)], written(second, true));
}

// How a command line sets the variables its & and . calls run: key ->
// { values, built }. values are the quoted constant texts of plain
// assignments ($exe = 'C:\x\tool.exe'), checked as the commands they name;
// built is true when the line sets one any other way ($c = 'Stop-' +
// 'Computer', +=, a property, Set-Variable c, -OutVariable c, [ref]$c), or
// it is one PowerShell fills in ($_, $args). A variable the line does not set
// is not in the map: its value comes from an earlier call, and is not
// followed (see the header).
function calledVariableWrites(commands, text) {
  const writes = new Map();
  for (const command of commands) {
    const called = calledVariable(command);
    if (called) writes.set(called.key, { values: [], built: AUTOMATIC_INPUTS.has(called.key) });
  }
  if (!writes.size) return writes;
  const built = (key) => { if (writes.has(key)) writes.get(key).built = true; };
  for (const command of commands) {
    const assignment = scannedAssignment(command.tokens, text);
    const write = assignment && writes.get(assignment.key);
    if (write && assignment.constant) write.values.push(assignment.value[0].value);
    else if (write) write.built = true;
    // A command given the variable's name can set it (an assignment's value
    // is a command when it has more than one word).
    const named = assignment ? (assignment.value.length > 1 ? assignment.value.slice(1) : []) : command.tokens.slice(1);
    for (const token of named) {
      built(variableKey(token.value.replace(/^-\w+:/, "").replace(/^variable:\\?/i, "")));
    }
  }
  for (const match of text.matchAll(/\[ref\]\s*\$\{?((?:(?:global|script|local|private):)?\w+)/gi)) built(variableKey(match[1]));
  return writes;
}

function classifyInto(text, ctx, depth, add) {
  if (tooDeep(depth, add)) return;
  const shell = ctx.shell;
  const commands = scanCommands(text, shell);
  const writes = shell === "powershell" ? calledVariableWrites(commands, text) : new Map();
  let cwd = ctx.cwd;
  for (const command of commands) {
    // A command with no input of its own reads what its launcher was given
    // ("ssh host bash <<EOF", "echo ... | sudo sh").
    const stdin = command.inputs?.length || command.feeder
      ? { inputs: command.inputs ?? [], feeder: command.feeder, shell } : ctx.stdin;
    const segmentCtx = { ...ctx, cwd, redirects: command.redirects, source: command, stdin };
    classifySegment(command.tokens, segmentCtx, depth, add);
    const called = shell === "powershell" ? calledVariable(command) : null;
    const write = called && writes.get(called.key);
    if (write?.built) add("remote_code", DYNAMIC_LABEL, "runs a command whose name is built at run time");
    else for (const value of write?.values ?? []) classifySegment([{ value, quoted: false }, ...called.rest], segmentCtx, depth, add);
    cwd = workingDirectoryAfter(command.tokens, { ...ctx, cwd });
  }
  // Everything after an unclosed quote was read as one string, not as commands.
  if (commands.incomplete) add("remote_code", UNREAD_LABEL, "a quote or here-string is never closed, so the commands after it could not be checked");
  // The & call operator is a separator to the scanner; a call through a
  // computed expression ("& (...)", ". (...)") is flagged here. "& $exe" is
  // the normal way to run a path held in a variable: it is judged above by
  // what the command line assigns to $exe (calledVariableWrites).
  if (shell === "powershell" && /(^|[;|\n{(])\s*[&.]\s*\(/.test(text)) {
    add("remote_code", DYNAMIC_LABEL, "runs a command whose name is computed at run time");
  }
  const flat = flatten(text, shell);
  for (const rule of TEXT_RULES) {
    if (ruleMatches(rule, flat)) add(rule.category, rule.label, rule.reason);
  }
}

// Two findings are the same when their category and label are.
const findingKey = (finding) => `${finding.category}\0${finding.label}`;

// Adds to target each finding whose category and label it does not have yet,
// with prefix before its reason, and returns target. Every place that unions
// findings (the parser's with the text classifier's, a script's, a remote
// host's shells) goes through this.
export function mergeFindings(target, findings = [], prefix = "") {
  const seen = new Set(target.map(findingKey));
  for (const finding of findings ?? []) {
    const key = findingKey(finding);
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(prefix ? { ...finding, reason: `${prefix}${finding.reason}` } : finding);
  }
  return target;
}

// add(category, label, reason) for a classifier building its findings.
function findingAdder(findings) {
  const seen = new Set(findings.map(findingKey));
  return (category, label, reason) => {
    const finding = { category, label, reason };
    if (seen.has(findingKey(finding))) return;
    seen.add(findingKey(finding));
    findings.push(finding);
  };
}

export function classifyCommand(command, { shell = defaultShell(), cwd, workspace } = {}) {
  const findings = [];
  if (typeof command !== "string" || !command.trim()) return { risky: false, findings };
  const text = command.length > MAX_COMMAND_CHARS ? command.slice(0, MAX_COMMAND_CHARS) : command;
  const root = workspace || workspaceDirectory();
  const add = findingAdder(findings);
  classifyInto(text, { shell, cwd: cwd || root, workspace: root }, 0, add);
  if (text.length < command.length) {
    add("remote_code", UNREAD_LABEL, `only the first ${MAX_COMMAND_CHARS.toLocaleString("en-US")} characters of this command were checked`);
  }
  return { risky: findings.length > 0, findings };
}

// Every command a command line runs on this computer, as the classifier reads
// it: each simple command with its control words stripped, the command behind
// a prefix (sudo -u deploy, timeout 60, xargs, find -exec), the command line
// of a nested shell (bash -c, cmd /c, eval, Start-Process) and what a shell
// reads from a here-document or from the text piped into it. For readers that
// need the programs rather than the risks (src/command-scripts.js): one walk,
// so a command the classifier finds is a command they see.
// Each is { list, name, shell, launched, sourced, folders }: list is the
// command's tokens, the command word first; launched says another command or
// operator runs that word ("& x", ". x", sudo x), so it is run whatever it
// looks like, and sourced that it came after ". ". folders, when present,
// are the folders it was started in (pwsh -WorkingDirectory, Start-Process
// -WorkingDirectory) as written, outermost first: its relative words are
// found from there. pwsh -Command's words are listed as the commands they
// hold, not as pwsh's.
// null when part of what runs is not written in the command or could not be
// read: an unclosed quote, input from another command's output, eval of a
// variable, a computed command name, nesting deeper than is followed.
export function commandsRun(command, { shell = defaultShell(), cwd } = {}) {
  if (typeof command !== "string" || command.length > MAX_COMMAND_CHARS) return null;
  const commands = [];
  let unknown = false;
  const add = (_category, label) => { unknown ||= label === UNREAD_LABEL || label === DYNAMIC_LABEL; };
  const visit = (read, ctx) => {
    if (!ctx.remote) commands.push({ list: read.list, name: read.name, shell: ctx.shell, launched: read.launched, sourced: read.sourced, folders: ctx.folders });
  };
  const root = cwd || workspaceDirectory();
  classifyInto(command, { shell, cwd: root, workspace: root, visit }, 0, add);
  return unknown ? null : commands;
}

// ---------------------------------------------------------------------------
// Parsed (AST) input from script-check.js parsePowerShell. The same rule
// tables run over each CommandAst with its alias resolved (ri -> Remove-Item)
// and splatted hashtables expanded (@p with $p = @{ Recurse = $true }), so the
// findings use the same categories and labels as classifyCommand. Callers
// union the two; this never replaces the text scanner.

const DYNAMIC_REASONS = {
  "invoke-expression": "Invoke-Expression runs text that is not visible in the command",
  "call-operator": "runs a command whose name is computed at run time",
  "scriptblock-create": "builds and runs code at run time",
  "invoke-command-string": "builds and runs code at run time",
};

const isFalse = (value) => /^\$false$|^0$/i.test(String(value ?? "").trim());
const isTrue = (value) => /^\$true$/i.test(String(value ?? "").trim());

// A non-constant argument keeps its text ($env:windir\x is still a system
// path); a parenthesized or subexpression value becomes the scanner's "(...)".
function argumentToken(element) {
  const value = String(element.value ?? "");
  if (!element.constant && /^\$?\(/.test(value)) return { value: "(...)", quoted: false };
  if (!element.constant && element.quoted) return { value: value.replace(/^"([\s\S]*)"$/, "$1"), quoted: true };
  return { value, quoted: Boolean(element.quoted) };
}

// name replaces the command's own: one of the targets of "& $v" (what the
// script assigns to $v).
function parsedCommandTokens(command, name = command?.resolved) {
  if (typeof name !== "string" || !name) return null;
  const tokens = [{ value: name, quoted: false }];
  for (const element of command.elements ?? []) {
    if (element.kind === "parameter") {
      if (element.value === undefined) tokens.push({ value: `-${element.name}`, quoted: false });
      else if (!isFalse(element.value)) tokens.push({ value: isTrue(element.value) ? `-${element.name}` : `-${element.name}:${element.value}`, quoted: false });
    } else if (element.kind === "splat") {
      for (const entry of element.entries ?? []) {
        if (isFalse(entry.value)) continue;
        tokens.push({ value: `-${entry.name}`, quoted: false });
        if (!isTrue(entry.value)) tokens.push({ value: String(entry.value ?? ""), quoted: true });
      }
    } else {
      tokens.push(argumentToken(element));
    }
  }
  return tokens;
}

export function classifyParsedCommands(parsed, { cwd, workspace } = {}) {
  const findings = [];
  if (!parsed || typeof parsed !== "object") return { risky: false, findings };
  const root = workspace || workspaceDirectory();
  const ctx = { shell: "powershell", cwd: cwd || root, workspace: root };
  const add = findingAdder(findings);
  let location = ctx.cwd;
  for (const command of parsed.commands ?? []) {
    // "& $v" runs what the script assigned to $v: each constant is checked
    // as the command it names.
    for (const target of command.resolved ? [] : command.targets ?? []) {
      const tokens = parsedCommandTokens(command, target);
      if (tokens) classifySegment(tokens, { ...ctx, cwd: location, redirects: [] }, 0, add);
    }
    const tokens = parsedCommandTokens(command);
    if (!tokens) continue;
    classifySegment(tokens, { ...ctx, cwd: location, redirects: [] }, 0, add);
    location = workingDirectoryAfter(tokens, { ...ctx, cwd: location });
  }
  for (const item of parsed.dynamic ?? []) {
    // Same tradeoff as the scanner: iex 'literal' is not flagged, nor "& $exe"
    // unless the script builds $exe (item.built; a constant is checked above).
    if (item.kind === "call-operator" && item.variable && !item.built) continue;
    if (item.kind === "invoke-expression" && item.constant) continue;
    if (DYNAMIC_REASONS[item.kind]) add("remote_code", DYNAMIC_LABEL, DYNAMIC_REASONS[item.kind]);
  }
  // A function named like a command that exists replaces it, also for the
  // later calls of the chat's session (function git { ... }).
  for (const shadow of parsed.shadows ?? []) {
    add("remote_code", REDEFINES_LABEL, `function ${shadow.name} replaces the command of that name, here and in later calls`);
  }
  // .NET usage ([System.Windows.Forms.SendKeys]::SendWait...) against the
  // API-name text rules, one type reference at a time.
  for (const type of parsed.types ?? []) {
    const text = `[${type.name}]${type.member ? `::${type.member}(` : ""}`.toLowerCase();
    for (const rule of TEXT_RULES) if (ruleMatches(rule, text)) add(rule.category, rule.label, rule.reason);
  }
  // Method calls, when the parser lists them (READ_ONLY_PARSE): each call's
  // text against the same rules ((Get-Process x)?.Kill()).
  for (const member of parsed.members ?? []) {
    const text = flatten(String(member?.text ?? ""), "powershell");
    for (const rule of TEXT_RULES) if (ruleMatches(rule, text)) add(rule.category, rule.label, rule.reason);
  }
  return { risky: findings.length > 0, findings };
}

// One line per finding, for approval prompts and error results.
export function describeRisk(findings = []) {
  return findings.map((finding) => `${finding.label} — ${finding.reason}`);
}
