// The conservative read-only test for PowerShell commands, shared by
// run_remote (read-only hosts, unattended runs; src/remote.js) and custom
// health checks (src/health.js). A command passes only when nothing in it is
// known, or suspected, to change the system.
//
// Two halves that are used together:
//   readOnlyCommandProblem(text)     the command as text: the safety
//                                    classifier, state-changing verbs, .NET
//                                    write methods and file redirection
//   parsedReadOnlyProblem(parsed)    the commands PowerShell's own parser
//                                    found (script-check.js): aliases are
//                                    resolved, native programs are checked
//                                    against what is known to only report
import { classifyCommand, describeRisk } from "./command-safety.js";

// ---------------------------------------------------------------------------
// The command as text

const READ_ONLY_VERBS = new Set(["write-output", "write-host", "write-verbose", "write-warning", "write-debug", "write-information", "write-progress",
  "out-string", "out-null", "set-location", "push-location", "pop-location", "set-strictmode", "import-module", "set-variable", "new-object",
  "new-timespan", "start-sleep", "format-table", "format-list", "format-wide", "format-custom", "format-hex"]);
const MUTATING_VERB = /\b(Set|New|Remove|Stop|Start|Restart|Clear|Disable|Enable|Install|Uninstall|Add|Rename|Move|Copy|Update|Register|Unregister|Suspend|Resume|Reset|Format|Initialize|Mount|Dismount|Repair|Publish|Unpublish|Grant|Revoke|Block|Unblock|Lock|Unlock|Save|Export|Import|Send|Write|Out|Invoke|Push|Pop|Restore|Resize|Checkpoint|Backup|Expand|Compress|Tee|Optimize|Undo|Redo|Merge|Edit|Sync|Protect|Unprotect|Approve|Deny|Submit|Complete|Deploy|Limit|Switch|Connect|Disconnect)-[A-Za-z]+/gi;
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
  "more", "sort", "type", "ver", "echo", "dsregcmd", "repadmin", "dcdiag", "nbtstat"]);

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
};

// Switches that only shape the output or name the server to ask, allowed
// after a read-only subcommand.
const READ_ONLY_MODIFIERS = {
  repadmin: /^\/(csv|verbose|all|errorsonly|intersite)$/i,
  nltest: /^\/(server:|force$|pdc$|gc$|kdc$|timeserv$|ds$)/i,
  query: /^\/server:/i,
  arp: /^\/[vn]$/i,
};

// Arguments that make an otherwise read-only program change something,
// wherever they appear.
const MUTATING_ARGUMENTS = {
  dcdiag: /^\/(fix|fixmachineaccount|recreatemachineaccount)$/i,
  sort: /^\/o/i,
};

const elementText = (element) => (element.kind === "parameter" ? `-${element.name}` : String(element.value ?? "")).replace(/^-/, "/");

function nativeProblem(command) {
  const name = String(command.resolved ?? command.name ?? "").toLowerCase().replace(/^.*[\\/]/, "").replace(/\.exe$/, "");
  if (!READ_ONLY_NATIVE.has(name)) return name || "an unnamed command";
  const elements = (command.elements ?? []).filter((element) => element.kind === "argument" || element.kind === "parameter");
  const mutating = MUTATING_ARGUMENTS[name] && elements.map(elementText).find((text) => MUTATING_ARGUMENTS[name].test(text));
  if (mutating) return `${name} ${mutating}`;
  const rule = READ_ONLY_SUBCOMMANDS[name];
  if (!rule) return null;
  const texts = elements.map(elementText);
  const first = texts[0] ?? "";
  if (!rule.test(first) && !(name === "klist" && !texts.length)) return `${name} ${first}`.trim();
  // Every further switch must be read-only too: after "/dsgetdc:corp",
  // "/sc_reset:corp" still resets the secure channel.
  const other = texts.slice(1).find((text) => text.startsWith("/") && !rule.test(text) && !READ_ONLY_MODIFIERS[name]?.test(text));
  return other ? `${name} ${other}` : null;
}

// Mutating or unknown commands among the parser's commands, or null.
export function parsedReadOnlyProblem(parsed, suffix) {
  const blocked = [];
  for (const command of parsed?.commands ?? []) {
    const name = String(command.resolved ?? command.name ?? "");
    if (!name) { blocked.push("a dynamically named command"); continue; }
    if (/^[a-z]+-[a-z]/i.test(name) && !/[\\/.]/.test(name)) {
      blocked.push(...mutatingVerbs(name));
      continue;
    }
    const problem = nativeProblem(command);
    if (problem) blocked.push(problem);
  }
  if ((parsed?.dynamic ?? []).length) blocked.push("dynamically built code");
  const unique = [...new Set(blocked)];
  return unique.length ? `Refused: ${unique.slice(0, 8).join(", ")} ${unique.length === 1 ? "is" : "are"} not known to be read-only. ${suffix}` : null;
}
