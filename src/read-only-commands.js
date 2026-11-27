// The conservative read-only test of the Windows admin pack, shared by
// run_remote (read-only hosts, unattended runs; src/remote.js) and custom
// health checks (src/health.js). A command passes only when nothing in it is
// known, or suspected, to change the system. Imported only by pack modules.
//
// bashReadOnlyProblem(text) tests a command for an SSH host. For
// PowerShell, two halves that are used together:
//   readOnlyCommandProblem(text)     the command as text: the safety
//                                    classifier, state-changing verbs, .NET
//                                    write methods and file redirection
//   parsedReadOnlyProblem(parsed)    the commands PowerShell's own parser
//                                    found (script-check.js): aliases are
//                                    resolved, native programs are checked
//                                    against what is known to only report
//   powerShellReadOnlyProblem(text)  both, for one command
import { classifyCommand, classifyParsedCommands, describeRisk } from "./command-safety.js";
import { parsePowerShell, formatParseErrors } from "./script-check.js";

// ---------------------------------------------------------------------------
// The command as text

// Commands that change nothing outside the running PowerShell although their
// verb (or, for the last three, a verb EDITH does not otherwise trust) says
// they might.
const READ_ONLY_VERBS = new Set(["write-output", "write-host", "write-verbose", "write-warning", "write-debug", "write-information", "write-progress",
  "out-string", "out-null", "set-location", "push-location", "pop-location", "set-strictmode", "import-module", "set-variable", "new-object",
  "new-timespan", "start-sleep", "format-table", "format-list", "format-wide", "format-custom", "format-hex", "write-error",
  "join-path", "split-path", "convert-path"]);
const MUTATING_VERB = /\b(Set|New|Remove|Stop|Start|Restart|Clear|Disable|Enable|Install|Uninstall|Add|Rename|Move|Copy|Update|Register|Unregister|Suspend|Resume|Reset|Format|Initialize|Mount|Dismount|Repair|Publish|Unpublish|Grant|Revoke|Block|Unblock|Lock|Unlock|Save|Export|Import|Send|Write|Out|Invoke|Push|Pop|Restore|Resize|Checkpoint|Backup|Expand|Compress|Tee|Optimize|Undo|Redo|Merge|Edit|Sync|Protect|Unprotect|Approve|Deny|Submit|Complete|Deploy|Limit|Switch|Connect|Disconnect|Close|Use|Open|Hide|Show|Enter|Request|Debug)-[A-Za-z]+/gi;
const MUTATING_METHOD = /::(Write|Append|Delete|Move|Copy|Create|Replace|Encrypt|Decrypt)\w*\s*\(|\.(Delete|Kill|Terminate|Put|Stop|Start|SetValue|InvokeMethod|Remove|Create\w*)\s*\(/i;
// A ">" inside a word (an XML tag in a string, "->") is not a redirection,
// unless a path follows it ($env:COMPUTERNAME>C:\out.txt).
const FILE_REDIRECT = /(?:^|[^\w-])\d?>>?(?!\s*(?:&\d|\$null\b))|>>?\s*(?:[a-z]:[\\/]|\\\\|\.{1,2}[\\/]|~[\\/]|\$env:|\$home\b)/i;

// The conservative read-only test of a command's text: the safety
// classifier, state-changing verbs, .NET write methods and file redirection.
// Returns null or the reason, ending in suffix.
export function readOnlyCommandProblem(command, suffix = "The command must be read-only.") {
  const risk = classifyCommand(command, { shell: "powershell" });
  if (risk.risky) return `Refused: the safety classifier flagged this command (${describeRisk(risk.findings).join("; ")}). ${suffix}`;
  const verbs = mutatingVerbs(command);
  if (verbs.length) return `Refused: ${verbs.join(", ")} can change the system. ${suffix}`;
  if (MUTATING_METHOD.test(command)) return `Refused: the command calls a .NET method that can change files or processes. ${suffix}`;
  if (FILE_REDIRECT.test(command)) return `Refused: the command redirects output to a file. ${suffix}`;
  return null;
}

// Verb-Noun command names in text (or a parsed command name) whose verb can
// change state, lowercased and de-duplicated.
export function mutatingVerbs(text) {
  return [...new Set([...String(text ?? "").matchAll(MUTATING_VERB)].map((match) => match[0].toLowerCase())
    .filter((verb) => !READ_ONLY_VERBS.has(verb)))];
}

// ---------------------------------------------------------------------------
// The parsed commands

// Native programs that only report state (any arguments EDITH has seen them
// take on servers leave the system unchanged).
const READ_ONLY_NATIVE = new Set(["ipconfig", "hostname", "whoami", "systeminfo", "netstat", "ping", "nslookup", "tracert",
  "pathping", "arp", "getmac", "tasklist", "driverquery", "quser", "qwinsta", "query", "klist", "nltest", "where", "findstr",
  "more", "sort", "type", "ver", "echo", "dsregcmd", "repadmin", "dcdiag", "nbtstat", "w32tm"]);

// Commands that are read-only only with certain first arguments.
const READ_ONLY_SUBCOMMANDS = {
  repadmin: /^\/(showrepl|replsummary|showutdvec|queue|showobjmeta|bridgeheads|istg|kcc)$/i,
  dsregcmd: /^\/status$/i,
  klist: /^(tickets|tgt|sessions)?$/i,
  nltest: /^\/(dsgetdc|sc_query|dclist|domain_trusts|parentdomain|dsgetsite)/i,
  query: /^(user|session|process)$/i,
  // /release, /renew, /flushdns and /registerdns change the network state.
  ipconfig: /^(\/(all|displaydns|allcompartments))?$/i,
  // -d and -s edit the ARP table.
  arp: /^(\/[ag])?$/i,
  // Case matters: -R and -RR purge and re-register names, -r only lists.
  nbtstat: /^(\/[aAcnrsS])?$/,
  // /resync, /config, /register, /unregister and /debug change the time service.
  w32tm: /^\/(query|tz|monitor|stripchart)$/i,
};

// Switches that only shape the output or name the server to ask, allowed
// after a read-only subcommand.
const READ_ONLY_MODIFIERS = {
  repadmin: /^\/(csv|verbose|all|errorsonly|intersite)$/i,
  nltest: /^\/(server:|force$|pdc$|gc$|kdc$|timeserv$|ds$)/i,
  query: /^\/server:/i,
  arp: /^\/[vn]$/i,
  w32tm: /^\/(status$|source$|peers$|configuration$|verbose$|dataonly$|packetinfo$|nowarn$|rdtsc$|computers?:|domain:|samples:|period:|ipprotocol:|threads:)/i,
};

// Arguments that make an otherwise read-only program change something,
// wherever they appear.
const MUTATING_ARGUMENTS = {
  dcdiag: /^\/(fix|fixmachineaccount|recreatemachineaccount)$/i,
  sort: /^\/o/i,
};

const elementText = (element) => (element.kind === "parameter" ? `-${element.name}` : String(element.value ?? "")).replace(/^-/, "/");

// An argument the check cannot read: splatted (@args), a variable or an
// expression. Its text, or undefined.
const hiddenArgument = (command) => {
  const element = (command.elements ?? []).find((candidate) => candidate.kind === "splat" || (candidate.kind === "argument" && candidate.constant === false));
  return element && (element.kind === "splat" ? `@${element.variable ?? ""}` : String(element.value ?? "").slice(0, 40));
};

function nativeProblem(command) {
  const name = String(command.resolved ?? command.name ?? "").toLowerCase().replace(/^.*[\\/]/, "").replace(/\.exe$/, "");
  if (!READ_ONLY_NATIVE.has(name)) return name || "an unnamed command";
  const elements = (command.elements ?? []).filter((element) => element.kind === "argument" || element.kind === "parameter");
  const mutating = MUTATING_ARGUMENTS[name] && elements.map(elementText).find((text) => MUTATING_ARGUMENTS[name].test(text));
  if (mutating) return `${name} ${mutating}`;
  const rule = READ_ONLY_SUBCOMMANDS[name];
  // Where an argument decides, every argument must be written out:
  // "$a = '/release'; ipconfig /all $a" shows the check only "$a".
  const hidden = (rule || MUTATING_ARGUMENTS[name]) && hiddenArgument(command);
  if (hidden) return `${name} ${hidden} (write the argument out)`;
  if (!rule) return null;
  const texts = elements.map(elementText);
  const first = texts[0] ?? "";
  if (!rule.test(first) && !(name === "klist" && !texts.length)) return `${name} ${first}`.trim();
  // Every further switch must be read-only too: after "/dsgetdc:corp",
  // "/sc_reset:corp" still resets the secure channel.
  const other = texts.slice(1).find((text) => text.startsWith("/") && !rule.test(text) && !READ_ONLY_MODIFIERS[name]?.test(text));
  return other ? `${name} ${other}` : null;
}

// Verbs whose commands only read or shape data. A Verb-Noun command with any
// other verb is not known to be read-only: a list of the verbs that change
// something can never be complete (Close-SmbSession, Use-WindowsUnattend, a
// module's own Purge-Cache), and a program whose name merely contains a dash
// (ssh-keygen) is not a cmdlet at all.
const READING_VERBS = new Set(["get", "test", "measure", "select", "where", "foreach", "sort", "group", "compare", "convertto", "convertfrom",
  "resolve", "find", "search"]);

// Parameters that make a reading cmdlet change something
// (Test-ComputerSecureChannel -Repair), by full name or an abbreviation of
// three letters or more: PowerShell accepts any unambiguous prefix.
const MUTATING_PARAMETERS = ["repair", "fix", "remediate", "reset", "remove", "delete", "purge", "cleanup", "restart", "reboot", "kill"];
// Cmdlets where a shorter abbreviation is still unambiguous.
const MUTATING_PARAMETER_OF = { "test-computersecurechannel": /^r/ };

const isMutatingParameter = (command, parameter) => MUTATING_PARAMETER_OF[command]?.test(parameter) === true
  || MUTATING_PARAMETERS.some((name) => name === parameter || (parameter.length >= 3 && name.startsWith(parameter)));

// What is wrong with a Verb-Noun command, or null.
function cmdletProblem(command, name) {
  const key = name.toLowerCase();
  if (!READING_VERBS.has(key.slice(0, key.indexOf("-"))) && !READ_ONLY_VERBS.has(key)) return key;
  for (const element of command.elements ?? []) {
    // A splatted table can be changed after it was written, so its
    // parameters cannot be checked.
    if (element.kind === "splat") return `${key} @${element.variable ?? ""} (write the parameters out)`;
    if (element.kind === "parameter" && isMutatingParameter(key, String(element.name ?? "").toLowerCase())) return `${key} -${element.name}`;
  }
  return null;
}

// Mutating or unknown commands among the parser's commands, or null.
export function parsedReadOnlyProblem(parsed, suffix) {
  const blocked = [];
  for (const command of parsed?.commands ?? []) {
    const name = String(command.resolved ?? command.name ?? "");
    if (!name) { blocked.push("a dynamically named command"); continue; }
    const problem = /^[a-z]+-[a-z]/i.test(name) && !/[\\/.]/.test(name) ? cmdletProblem(command, name) : nativeProblem(command);
    if (problem) blocked.push(problem);
  }
  if ((parsed?.dynamic ?? []).length) blocked.push("dynamically built code");
  const unique = [...new Set(blocked)];
  return unique.length ? `Refused: ${unique.slice(0, 8).join(", ")} ${unique.length === 1 ? "is" : "are"} not known to be read-only. ${suffix}` : null;
}

// Both halves for one command: null when it is read-only, else the reason.
// A command the parser cannot read (no PowerShell here, a timeout, syntax
// errors) is not known to be read-only. `parse` replaces parsePowerShell.
export async function powerShellReadOnlyProblem(command, { suffix = "The command must be read-only.", parse = parsePowerShell, signal } = {}) {
  const textProblem = readOnlyCommandProblem(command, suffix);
  if (textProblem) return textProblem;
  let parsed = null;
  try { parsed = await parse(command, { signal }); } catch (error) { if (signal?.aborted) throw error; }
  if (!parsed?.available) return `Refused: EDITH could not parse the command to confirm it is read-only. ${suffix}`;
  if (!parsed.ok) return `Refused: the command has syntax errors (${formatParseErrors(parsed.errors).join("; ")}). ${suffix}`;
  const findings = classifyParsedCommands(parsed).findings;
  if (findings.length) return `Refused: the safety classifier flagged this command (${describeRisk(findings).join("; ")}). ${suffix}`;
  return parsedReadOnlyProblem(parsed, suffix);
}

// ---------------------------------------------------------------------------
// bash (SSH hosts)

const BASH_READ_ONLY = new Set(["cat", "ls", "df", "du", "free", "uptime", "uname", "hostname", "hostnamectl", "ps", "ip", "ss", "netstat",
  "journalctl", "systemctl", "grep", "egrep", "head", "tail", "wc", "who", "w", "id", "date", "lsblk", "findmnt", "env", "printenv",
  "echo", "stat", "find", "sort", "uniq", "cut", "lscpu", "lsb_release", "getent", "last", "dmesg", "rpm", "dpkg", "dpkg-query",
  "whoami", "which", "test", "true", "timedatectl", "lsof", "pgrep", "nproc", "vmstat", "iostat", "mpstat", "sestatus", "getenforce",
  "file", "readlink", "realpath", "basename", "dirname", "tr", "column", "awk", "sed", "uptime", "pwd", "top"]);

const HOSTNAME_READ_FLAG = /^-(?:[sfdiIAyaV]+|-(?:short|fqdn|long|domain|ip-address|all-ip-addresses|all-fqdns|alias|yp|nis|version|help))$/;

// sed: "-i" edits in place, a script file cannot be seen, and inside a
// script "e" runs a shell command and "w"/"W" write a file (also as flags
// of s///). Returns what is wrong, or null.
function sedProblem(rest) {
  const words = (rest.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map((word) => word.replace(/^(['"])([\s\S]*)\1$/, "$2"));
  const scripts = [];
  let named = false;
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (/^(-[a-zA-Z]*i|--in-place)/.test(word)) return "sed -i";
    if (/^(-[a-zA-Z]*f$|--file)/.test(word)) return "sed with a script file";
    if (/^(-[a-zA-Z]*e|--expression)$/.test(word)) { scripts.push(words[++index] ?? ""); named = true; }
    else if (word.startsWith("--expression=")) { scripts.push(word.slice("--expression=".length)); named = true; }
    else if (!word.startsWith("-") && !named && !scripts.length) scripts.push(word);
  }
  // What is left of a script once the text of s/…/…/ and /…/ is taken out
  // is its commands and flags.
  const commands = (script) => script.replace(/s(.)(?:\\.|(?!\1)[\s\S])*\1(?:\\.|(?!\1)[\s\S])*\1/g, "s").replace(/\/(?:\\.|[^/\\])*\//g, "");
  return scripts.some((script) => /[ewW]/.test(commands(script))) ? "sed running a command or writing a file" : null;
}

// A conservative read-only check for bash commands: every pipeline segment
// starts with a known read-only program, no redirection to files, and no
// writing modes of programs that have one.
export function bashReadOnlyProblem(command, suffix = "The command must be read-only.") {
  const text = String(command ?? "");
  if (/`|\$\(|<\(|>\(/.test(text)) return `Refused: command substitution is not allowed here. ${suffix}`;
  // Any descriptor's output to a file (1>file, 2>>file); /dev/null and
  // descriptor duplication (2>&1, >&2) write no file.
  if (/(?<![&>])>{1,2}(?!>|\s*(?:\/dev\/null\b|&\d))|&>(?!\s*\/dev\/null\b)/.test(text)) return `Refused: the command redirects output to a file. ${suffix}`;
  const blocked = [];
  // 2>&1 and &>/dev/null are not a command separator followed by a program.
  for (const raw of text.replace(/\d*>&\d+|&>\s*\/dev\/null\b/g, " ").split(/\|\||&&|[;|&\n]/)) {
    const words = raw.trim().split(/\s+/).filter(Boolean);
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
    if (!words.length) continue;
    const program = words[0].replace(/^.*\//, "");
    const rest = words.slice(1).join(" ");
    if (!BASH_READ_ONLY.has(program)) { blocked.push(program); continue; }
    // env with arguments runs another program; alone it only lists variables.
    if (program === "env" && words.length > 1) blocked.push("env running a command");
    if (program === "sort" && /(^|\s)(-[a-zA-Z]*o|--output)/.test(rest)) blocked.push("sort --output");
    if (program === "sed") { const problem = sedProblem(rest); if (problem) blocked.push(problem); }
    // -i inplace edits files; -f and --include run a program EDITH cannot see.
    if (program === "awk" && /system\s*\(|print\s*>|\|\s*getline|close\s*\(|(^|\s)-(i|f|l|E)(\s|$)|--(include|file|load|exec)\b/.test(rest)) blocked.push("awk with side effects");
    // "hostname NAME" renames the computer; "uniq IN OUT" writes OUT.
    if (program === "hostname" && words.slice(1).some((word) => !HOSTNAME_READ_FLAG.test(word))) blocked.push("hostname changes");
    if (program === "uniq" && words.slice(1).filter((word) => !word.startsWith("-")).length > 1) blocked.push("uniq writing a file");
    if (program === "ss" && /(^|\s)(-[a-zA-Z]*[KD]|--(kill|diag))/.test(rest)) blocked.push("ss --kill");
    if (program === "dmesg" && /(^|\s)(-[a-zA-Z]*[cCnDE]|--(clear|read-clear|console-level|console-off|console-on))/.test(rest)) blocked.push("dmesg changes");
    if (program === "find" && /(^|\s)-(delete|exec|execdir|ok|okdir|fprint\w*|fls)\b/.test(rest)) blocked.push("find with actions");
    if (program === "systemctl" && !/^(--[\w-]+\s+)*(status|is-active|is-enabled|is-failed|list-units|list-unit-files|list-timers|show|cat)\b/.test(rest)) blocked.push(`systemctl ${words[1] ?? ""}`.trim());
    if (program === "journalctl" && /--(vacuum|rotate|flush|sync|relinquish)/.test(rest)) blocked.push("journalctl maintenance");
    if (program === "date" && /(^|\s)(-s|--set)\b/.test(rest)) blocked.push("date --set");
    if (program === "hostnamectl" && !/^(status)?$/.test(rest.trim())) blocked.push("hostnamectl changes");
    // The subcommand must be one of these, or absent: an optional group
    // followed by \b matched "set-time" too.
    if (program === "timedatectl" && !/^(status|show|list-timezones|timesync-status|show-timesync)?(\s|$)/.test(rest.trim())) blocked.push("timedatectl changes");
    // Package tools: only their query and verify modes.
    if (program === "rpm" && !/^(-[a-zA-Z]*[qV][a-zA-Z]*|--(query|verify|version))(\s|$)/.test(rest.trim())) blocked.push("rpm changes");
    if (program === "dpkg" && !/^(-[lLsSpC]|--(list|listfiles|status|search|print-avail|audit|get-selections|print-architecture|version))(\s|$)/.test(rest.trim())) blocked.push("dpkg changes");
    // "ip netns exec" runs a program; -batch reads commands from a file.
    if (program === "ip" && /\b(add|del|delete|set|flush|change|replace|append|prepend|exec|restore)\b|(^|\s)-(b|batch|force)(\s|$)/.test(rest)) blocked.push("ip changes");
  }
  const unique = [...new Set(blocked)];
  return unique.length ? `Refused: ${unique.slice(0, 8).join(", ")} ${unique.length === 1 ? "is" : "are"} not known to be read-only. ${suffix}` : null;
}
