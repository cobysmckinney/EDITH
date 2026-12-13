// The one read-only test of the Windows admin pack: does this command change
// anything? run_remote (read-only hosts, unattended runs; src/remote.js),
// custom health checks (src/health.js) and change_preview (src/changes.js,
// which adds its -WhatIf dimension on top) all decide with these tables. A
// command passes only when nothing in it is known, or suspected, to change
// the system. Imported only by pack modules.
//
// bashReadOnlyProblem(text) tests a command for an SSH host. For
// PowerShell, two halves that are used together:
//   readOnlyCommandProblem(text)     the command as text: the safety
//                                    classifier, state-changing verbs, .NET
//                                    write methods and file redirection
//   parsedReadOnlyProblem(parsed)    what PowerShell's own parser found
//                                    (script-check.js, with READ_ONLY_PARSE):
//                                    each command (commandProblem; aliases
//                                    resolved, native programs checked against
//                                    what is known to only report), each .NET
//                                    method call (memberCallProblem), each
//                                    conversion to a type (typeConversionProblem),
//                                    each file redirection (redirectionProblem)
//                                    and each assignment (assignmentProblem)
//   powerShellReadOnlyProblem(text)  both, for one command
import { classifyCommand, classifyParsedCommands, describeRisk, scanCommands } from "./command-safety.js";
import { parsePowerShell, formatParseErrors } from "./script-check.js";
import { ipCommandProblem, systemctlVerb } from "./command-verbs.js";

// ---------------------------------------------------------------------------
// The command as text

// Commands that change nothing outside the running PowerShell although their
// verb (or a verb Wingman does not otherwise trust) says they might.
// Decision: run_remote accepted the location and variable cmdlets, which
// change_preview refused (they would "really run", in PowerShell itself);
// change_preview accepted Out-Host, Out-Default, New-Guid and the Import
// cmdlets that read data into memory, which run_remote refused. Both lists
// are accepted, except Import-Clixml: it rebuilds objects from a file.
const READ_ONLY_VERBS = new Set(["write-output", "write-host", "write-verbose", "write-warning", "write-debug", "write-information", "write-progress",
  "out-string", "out-null", "out-host", "out-default", "set-location", "push-location", "pop-location", "set-strictmode", "import-module",
  "set-variable", "new-object", "new-timespan", "new-guid", "start-sleep", "format-table", "format-list", "format-wide", "format-custom",
  "format-hex", "write-error", "join-path", "split-path", "convert-path", "import-csv", "import-powershelldatafile", "import-localizeddata"]);
const MUTATING_VERB = /\b(Set|New|Remove|Stop|Start|Restart|Clear|Disable|Enable|Install|Uninstall|Add|Rename|Move|Copy|Update|Register|Unregister|Suspend|Resume|Reset|Format|Initialize|Mount|Dismount|Repair|Publish|Unpublish|Grant|Revoke|Block|Unblock|Lock|Unlock|Save|Export|Import|Send|Write|Out|Invoke|Push|Pop|Restore|Resize|Checkpoint|Backup|Expand|Compress|Tee|Optimize|Undo|Redo|Merge|Edit|Sync|Protect|Unprotect|Approve|Deny|Submit|Complete|Deploy|Limit|Switch|Connect|Disconnect|Close|Use|Open|Hide|Show|Enter|Request|Debug)-[A-Za-z]+/gi;
const MUTATING_METHOD = /::(Write|Append|Delete|Move|Copy|Create|Replace|Encrypt|Decrypt)\w*\s*\(|\.(Delete|Kill|Terminate|Put|Stop|Start|SetValue|InvokeMethod|Remove|Create\w*)\s*\(/i;
// A ">" inside a word (an XML tag in a string, "->") is not a redirection,
// unless a path follows it ($env:COMPUTERNAME>C:\out.txt).
const FILE_REDIRECT = /(?:^|[^\w-])\d?>>?(?!\s*(?:&\d|\$null\b))|>>?\s*(?:[a-z]:[\\/]|\\\\|\.{1,2}[\\/]|~[\\/]|\$env:|\$home\b)/i;

// $PSDefaultParameterValues gives the commands after it parameters that are
// not written on them ('Test-ComputerSecureChannel:Repair' = $true), so a
// command that names it is not read as written.
const DEFAULT_PARAMETERS = /psdefaultparametervalues/i;

// The conservative read-only test of a command's text: the safety
// classifier, state-changing verbs, .NET write methods and file redirection.
// Returns null or the reason, ending in suffix. redirection: false leaves
// redirection to the caller (change_preview judges each one on its own).
export function readOnlyCommandProblem(command, suffix = "The command must be read-only.", { redirection = true } = {}) {
  const risk = classifyCommand(command, { shell: "powershell" });
  if (risk.risky) return `Refused: the safety classifier flagged this command (${describeRisk(risk.findings).join("; ")}). ${suffix}`;
  const verbs = mutatingVerbs(command);
  if (verbs.length) return `Refused: ${verbs.join(", ")} can change the system. ${suffix}`;
  if (MUTATING_METHOD.test(command)) return `Refused: the command calls a .NET method that can change files or processes. ${suffix}`;
  if (redirection && FILE_REDIRECT.test(command)) return `Refused: the command redirects output to a file. ${suffix}`;
  if (DEFAULT_PARAMETERS.test(command)) return `Refused: the command names $PSDefaultParameterValues, which adds parameters to other commands. ${suffix}`;
  return null;
}

// Verb-Noun command names in text (or a parsed command name) whose verb can
// change state, lowercased and de-duplicated.
function mutatingVerbs(text) {
  return [...new Set([...String(text ?? "").matchAll(MUTATING_VERB)].map((match) => match[0].toLowerCase())
    .filter((verb) => !READ_ONLY_VERBS.has(verb)))];
}

// ---------------------------------------------------------------------------
// The parsed commands
//
// One table for every caller. Where the earlier tables of run_remote, the
// health checks and change_preview disagreed, the decision is written next
// to the entry; test/read-only-commands.test.js runs the cases of all three
// through it.

// Native programs, by name (lowercase, without .exe), and what makes a use
// of one read-only. An entry without a rule only reports, whatever its
// arguments, which may then be variables ("ping $server"). Otherwise the
// arguments that decide must be written out:
//   only      every argument must match
//   first     the first argument must match (an empty string stands for
//             none); every further switch must match first or switches
//   rest      "any": only the first argument decides, what follows may be
//             anything, variables too (reg query $key)
//   mutating  an argument that changes something wherever it appears
//   check     a test of all the arguments, as written
const NATIVE_PROGRAMS = {
  // Only report.
  hostname: {}, whoami: {}, systeminfo: {}, netstat: {}, ping: {}, nslookup: {}, tracert: {}, pathping: {}, getmac: {},
  tasklist: {}, driverquery: {}, quser: {}, qwinsta: {}, where: {}, findstr: {}, more: {}, type: {}, ver: {}, echo: {},
  // /release, /renew, /flushdns and /registerdns change the network state.
  // Decision: /allcompartments is refused, and so is anything but these
  // two switches (change_preview never accepted more).
  ipconfig: { only: /^\/(all|displaydns)$/i },
  // -d and -s edit the ARP table.
  arp: { first: /^(\/[ag])?$/i, switches: /^\/[vn]$/i },
  // Case matters: -R and -RR purge and re-register names, -r only lists.
  nbtstat: { first: /^(\/[aAcnrsS])?$/ },
  klist: { first: /^(tickets|tgt|sessions)?$/i },
  dsregcmd: { first: /^\/status$/i },
  query: { first: /^(user|session|process)$/i, switches: /^\/server:/i },
  repadmin: { first: /^\/(showrepl|replsummary|showutdvec|queue|showobjmeta|bridgeheads|istg|kcc)$/i, switches: /^\/(csv|verbose|all|errorsonly|intersite)$/i },
  nltest: { first: /^\/(dsgetdc|sc_query|dclist|domain_trusts|parentdomain|dsgetsite)/i, switches: /^\/(server:|force$|pdc$|gc$|kdc$|timeserv$|ds$)/i },
  // /resync, /config, /register, /unregister and /debug change the time service.
  w32tm: { first: /^\/(query|tz|monitor|stripchart)$/i,
    switches: /^\/(status$|source$|peers$|configuration$|verbose$|dataonly$|packetinfo$|nowarn$|rdtsc$|computers?:|domain:|samples:|period:|ipprotocol:|threads:)/i },
  dcdiag: { mutating: /^\/(fix|fixmachineaccount|recreatemachineaccount)$/i },
  sort: { mutating: /^\/o/i },
  // From change_preview, which accepted these; run_remote and the health
  // checks refused them only because their list did not have them.
  // Decision: accepted everywhere, under the stricter of the two ways of
  // reading arguments (run_remote's: written out, every switch on a list).
  // reg and sc keep change_preview's "the first word decides": no reg query
  // or sc query option writes anything, so the key or service may be a variable.
  reg: { first: /^query$/i, rest: "any" },
  sc: { first: /^(query|queryex|qc|qdescription|qfailure|qfailureflag|qsidtype|qprivs|qtriggerinfo|qpreferrednode|qmanagedaccount|qprotection|sdshow|getdisplayname|getkeyname|enumdepend|showsid)$/i, rest: "any" },
  // change_preview accepted any /get or /list command line; now its options
  // must be the reading ones too.
  auditpol: { first: /^\/(get|list)$/i, switches: /^\/((user|category|subcategory|option)(:.*)?|sd|r|v)$/i },
  // change_preview accepted anything after /enum; now only /v and /store.
  bcdedit: { first: /^(\/enum)?$/i, switches: /^\/(v|store)$/i },
  // /save, /restore, /grant, /deny, /remove, /setowner, /reset ... change ACLs.
  icacls: { check: (texts) => texts.length > 0 && texts.every((text) => !text.startsWith("/") || /^\/(t|c|l|q)$/i.test(text)) },
  dism: { check: (texts) => texts.some((text) => /^\/get-/i.test(text))
    && texts.every((text) => !text.startsWith("/") || /^\/(online|english|get-|format:|featurename:|packagename:|capabilityname:|image:)/i.test(text)) },
  // change_preview refused only /h and /x (report files); now only the
  // switches that choose what to report are accepted.
  gpresult: { check: (texts) => texts.every((text) => !text.startsWith("/") || /^\/(r|v|z|s|u|p|user|scope)$/i.test(text)) },
  // change_preview accepted any line with "show" and none of set, add,
  // delete, reset, dump, install, uninstall ("netsh exec file show" passed).
  // Now every word before "show" must name a context.
  netsh: { check: (texts) => {
    const words = texts.map((text) => text.toLowerCase());
    const show = words.indexOf("show");
    return show >= 0 && words.slice(0, show).every((word) => NETSH_CONTEXTS.has(word));
  } },
};

const NETSH_CONTEXTS = new Set(["advfirewall", "firewall", "consec", "mainmode", "monitor", "branchcache", "bridge", "dhcpclient", "dnsclient",
  "http", "interface", "int", "ip", "ipv4", "ipv6", "6to4", "isatap", "portproxy", "tcp", "teredo", "httpstunnel", "ipsec", "static", "dynamic",
  "lan", "mbn", "namespace", "nap", "p2p", "ras", "routing", "rpc", "trace", "wcn", "wfp", "winhttp", "winsock", "wlan", "netio"]);

// A program named with a folder is only the system's own when it is in
// System32: C:\Tools\ping.exe could be anything. change_preview and
// run_remote both went by the file name alone.
const SYSTEM32 = /^c:[\\/]windows[\\/]system32[\\/][^\\/]+$/i;

function nativeName(command) {
  const written = String(command.resolved ?? command.name ?? "");
  if (/[\\/]/.test(written) && !SYSTEM32.test(written)) return null;
  return written.toLowerCase().replace(/^.*[\\/]/, "").replace(/\.exe$/, "");
}

const elementText = (element) => (element.kind === "parameter" ? `-${element.name}` : String(element.value ?? "")).replace(/^-/, "/");

// An argument the check cannot read: splatted (@args), a variable or an
// expression, or "--%" (what follows is passed on unparsed). Its text, or
// undefined.
const hiddenText = (element) => {
  if (element.kind === "splat") return `@${element.variable ?? ""}`;
  if (element.constant === false) return String(element.value ?? "").slice(0, 40);
  return element.kind === "argument" && element.value === "--%" ? "--%" : undefined;
};

const argumentsOf = (command) => (command.elements ?? []).filter((element) => element.kind === "argument" || element.kind === "parameter" || element.kind === "splat");

function nativeProblem(command) {
  const name = nativeName(command);
  if (name === null) return `${command.resolved ?? command.name} (a program outside System32)`;
  const rule = Object.hasOwn(NATIVE_PROGRAMS, name) ? NATIVE_PROGRAMS[name] : null;
  if (!rule) return name || "an unnamed command";
  const elements = argumentsOf(command);
  const decides = rule.only || rule.first || rule.check || rule.mutating;
  if (!decides) return null;
  // Where an argument decides, the ones that decide must be written out:
  // "$a = '/release'; ipconfig /all $a" shows the check only "$a".
  const hidden = (rule.rest === "any" ? elements.slice(0, 1) : elements).map(hiddenText).find((text) => text !== undefined);
  if (hidden !== undefined) return `${name} ${hidden} (write the argument out)`;
  const texts = elements.map(elementText);
  const mutating = rule.mutating && texts.find((text) => rule.mutating.test(text));
  if (mutating) return `${name} ${mutating}`;
  if (rule.only) {
    const other = texts.find((text) => !rule.only.test(text));
    return other === undefined ? null : `${name} ${other}`;
  }
  if (rule.check) return rule.check(texts) ? null : `${name} ${texts.join(" ")}`.trim().slice(0, 80);
  if (!rule.first) return null;
  const first = texts[0] ?? "";
  if (!rule.first.test(first)) return `${name} ${first}`.trim();
  if (rule.rest === "any") return null;
  // Every further switch must be read-only too: after "/dsgetdc:corp",
  // "/sc_reset:corp" still resets the secure channel.
  const other = texts.slice(1).find((text) => text.startsWith("/") && !rule.first.test(text) && !rule.switches?.test(text));
  return other ? `${name} ${other}` : null;
}

// Verbs whose commands only read or shape data. A Verb-Noun command with any
// other verb is not known to be read-only: a list of the verbs that change
// something can never be complete (Close-SmbSession, Use-WindowsUnattend, a
// module's own Purge-Cache), and a program whose name merely contains a dash
// (ssh-keygen) is not a cmdlet at all.
// Decision: change_preview also accepted format, join, split, trace, wait and
// watch as verbs. Format-Volume and Trace-Command -FilePath write, so only
// the commands named in READ_ONLY_VERBS keep them.
const READING_VERBS = new Set(["get", "test", "measure", "select", "where", "sort", "group", "compare", "convertto", "convertfrom",
  "resolve", "find", "search"]);

// Parameters that make a reading cmdlet change something
// (Test-ComputerSecureChannel -Repair), by full name, an abbreviation of
// three letters or more (PowerShell accepts any unambiguous prefix) or a
// longer name that starts with one (Search-Mailbox -DeleteContent).
const MUTATING_PARAMETERS = ["repair", "fix", "remediate", "reset", "remove", "delete", "purge", "cleanup", "restart", "reboot", "kill"];
// Cmdlets where a shorter abbreviation is still unambiguous.
const MUTATING_PARAMETER_OF = { "test-computersecurechannel": /^r/ };

const isMutatingParameter = (command, parameter) => MUTATING_PARAMETER_OF[command]?.test(parameter) === true
  || MUTATING_PARAMETERS.some((name) => parameter.startsWith(name) || (parameter.length >= 3 && name.startsWith(parameter)));

// Cmdlets with a reading verb that write a file whatever they are given,
// also by position or by default (#902): Get-WindowsUpdateLog writes
// WindowsUpdate.log (to the desktop, or over the file -LogPath names),
// ConvertFrom-CIPolicy the binary policy (-BinaryFilePath), Get-ClusterLog
// and Get-StorageDiagnosticInfo their log folders; Get-Certificate enrolls
// and installs a certificate.
const WRITING_READ_COMMANDS = new Set(["get-windowsupdatelog", "convertfrom-cipolicy", "get-clusterlog", "get-storagediagnosticinfo", "get-certificate"]);

// A reading cmdlet given a file or folder to write to (Get-WindowsCapability
// -LogPath, -ScratchDirectory): a parameter whose name ends like one, or an
// abbreviation (three letters or more) of a common output parameter
// (-Log, -Dest, -Out). Except the parameters that only name what is read,
// or are switches: Get-Content -Path, Get-ChildItem -File, Join-Path
// -ChildPath, Get-WinEvent -FilterXPath, -ListLog...
const OUTPUT_PARAMETER_ENDING = /(path|file|directory|folder|destination|output|log)$/;
const OUTPUT_PARAMETERS = ["outfile", "outputpath", "outputfile", "outputdirectory", "outputfolder", "destination", "destinationpath",
  "logpath", "logfile", "logdirectory", "scratchdirectory", "filepath", "binaryfilepath", "exportpath", "targetpath", "savepath", "reportpath"];
const INPUT_PARAMETERS = new Set(["path", "literalpath", "pspath", "lp", "file", "directory", "childpath", "additionalchildpath", "relativebasepath",
  "basedirectory", "filterxpath", "xpath", "listlog", "imagepath", "taskpath", "remotepath", "localpath", "catalogfilepath", "schemafile"]);
// Cmdlets whose -FilePath is the file they read.
const INPUT_PARAMETERS_OF = { "get-authenticodesignature": ["filepath"], "get-pfxcertificate": ["filepath"], "get-volume": ["filepath"] };

const isOutputParameter = (command, parameter) => !INPUT_PARAMETERS.has(parameter) && !INPUT_PARAMETERS_OF[command]?.includes(parameter)
  && (OUTPUT_PARAMETER_ENDING.test(parameter) || (parameter.length >= 3 && OUTPUT_PARAMETERS.some((name) => name.startsWith(parameter))));

// -PipelineVariable (-pv, or a prefix) names a variable that holds each
// object passing by. The name must be written out: a computed one can be
// $PSDefaultParameterValues. `value` is the parameter's argument.
const isPipelineVariable = (parameter) => parameter === "pv" || (parameter.length >= 2 && "pipelinevariable".startsWith(parameter));
const isHiddenVariableName = (value) => !value || value.value === undefined || value.constant === false || DEFAULT_PARAMETERS.test(String(value.value));

function pipelineVariableProblem(command) {
  const elements = command.elements ?? [];
  for (const [index, element] of elements.entries()) {
    if (element.kind !== "parameter" || !isPipelineVariable(String(element.name ?? "").toLowerCase())) continue;
    if (isHiddenVariableName(element.value !== undefined ? element : elements[index + 1])) return `-${element.name} (write the variable's name out)`;
  }
  return null;
}

// Member names ForEach-Object may be given: properties that only report,
// and the methods of PURE_INSTANCE_METHODS. A name does not say whether it
// is a property or a method, and a list of the methods that change something
// can never be complete (a WMI directory's TakeOwnShip, Compress or a
// printer's PrintTestPage), so any other name is refused; "{ $_.Name }" and
// Select-Object -ExpandProperty read any property.
const READ_ONLY_MEMBERS = new Set([
  "name", "displayname", "servicename", "status", "starttype", "id", "processid", "processname", "fullname", "basename", "extension",
  "directoryname", "directory", "length", "lastwritetime", "creationtime", "lastaccesstime", "path", "version", "value", "values", "keys",
  "count", "message", "timecreated", "leveldisplayname", "providername", "source", "entrytype", "eventid", "instanceid", "ipaddress",
  "ipv4address", "interfacealias", "interfaceindex", "hostname", "computername", "caption", "description", "state", "mode", "attributes",
  "owner", "sid", "samaccountname", "userprincipalname", "distinguishedname", "enabled", "size", "freespace", "used", "free", "root",
  "driveletter", "filesystem", "filesystemlabel", "label", "model", "manufacturer", "serialnumber", "cpu", "workingset", "handles",
  "starttime", "product", "publisher", "installdate", "hotfixid", "installedon", "guid", "objectclass", "mail", "title", "department",
  "lastlogondate", "passwordlastset", "memberof", "members", "key", "pschildname", "pspath", "psparentpath", "line", "linenumber",
  "filename", "totalseconds", "totalminutes", "totalhours", "totaldays", "date", "localaddress", "localport", "remoteaddress",
  "remoteport", "owningprocess", "protocol", "result", "exitcode", "subject", "issuer", "thumbprint", "notafter", "notbefore", "dnsname",
]);

const isReadOnlyMember = (name) => READ_ONLY_MEMBERS.has(name.toLowerCase()) || PURE_INSTANCE_METHODS.has(name.toLowerCase());

// ForEach-Object runs script blocks (whose commands are checked on their
// own) or, given a member name, reads that property or calls that method.
// Decision: run_remote accepted any member name ("% Stop" stopped every
// service piped to it); change_preview refused every one. A name on
// READ_ONLY_MEMBERS is accepted, any other is not, and arguments for the
// method (-ArgumentList) mean a call.
function forEachObjectProblem(command) {
  const elements = command.elements ?? [];
  for (let index = 0; index < elements.length; index++) {
    const element = elements[index];
    if (element.kind === "parameter") {
      // PowerShell accepts any unambiguous prefix: -a is -ArgumentList.
      const parameter = String(element.name ?? "").toLowerCase();
      const is = (full) => parameter.length > 0 && full.startsWith(parameter);
      if (is("argumentlist") || parameter === "args") return `foreach-object -${element.name} (a method call)`;
      const value = element.value !== undefined ? element : elements[index + 1];
      if (is("membername")) {
        if (!value || value.kind !== "argument" || value.constant === false) return "foreach-object -MemberName (write the name out)";
        if (!isReadOnlyMember(String(value.value ?? ""))) return `foreach-object ${value.value}`;
      }
      // The value of -InputObject, -MemberName, -ThrottleLimit or
      // -TimeoutSeconds is not a member name or a block.
      if (element.value === undefined && ["membername", "inputobject", "throttlelimit", "timeoutseconds"].some(is)) index += 1;
      continue;
    }
    if (element.kind !== "argument") continue;
    const value = String(element.value ?? "");
    if (element.constant === false) {
      if (value.trim().startsWith("{")) continue;
      return `foreach-object ${value.slice(0, 40)} (write the argument out)`;
    }
    if (!isReadOnlyMember(value)) return `foreach-object ${value}`;
  }
  return null;
}

// .NET types whose constructors only build an object in memory. Any other
// constructor can act: New-Object IO.StreamWriter 'C:\x' empties the file,
// [IO.FileStream]::new creates one. Lowercase, without "System." and
// without generic arguments.
const READ_ONLY_TYPES = new Set([
  "object", "psobject", "pscustomobject", "management.automation.psobject", "management.automation.pscustomobject", "string",
  "collections.arraylist", "collections.hashtable", "collections.queue", "collections.stack", "collections.specialized.ordereddictionary",
  "collections.generic.list", "collections.generic.dictionary", "collections.generic.hashset", "collections.generic.queue",
  "collections.generic.stack", "collections.generic.sortedset", "collections.generic.sorteddictionary",
  "text.stringbuilder", "text.utf8encoding", "text.unicodeencoding", "text.asciiencoding",
  "timespan", "datetime", "datetimeoffset", "version", "guid", "uri", "net.ipaddress",
  "security.principal.ntaccount", "security.principal.securityidentifier", "security.principal.windowsprincipal",
]);

// A type name as written (System.Collections.Generic.List[string]) as a key of READ_ONLY_TYPES.
const typeKey = (name) => String(name ?? "").trim().toLowerCase().replace(/^system\./, "").replace(/\[.*$/, "");

// PowerShell accepts any unambiguous prefix of a parameter name.
const parameterIs = (element, full) => element.kind === "parameter" && String(element.name ?? "").length > 0 && full.startsWith(String(element.name).toLowerCase());

// New-Object: the type must be written out and on READ_ONLY_TYPES; a COM
// object is refused (its creation can start a program).
function newObjectProblem(command) {
  const elements = argumentsOf(command);
  let type;
  for (let index = 0; index < elements.length; index++) {
    const element = elements[index];
    if (element.kind === "parameter") {
      if (parameterIs(element, "comobject")) return "new-object -ComObject";
      if (parameterIs(element, "typename")) type = element.value !== undefined ? element : elements[++index];
      else if (element.value === undefined && (parameterIs(element, "argumentlist") || parameterIs(element, "property"))) index += 1;
      continue;
    }
    // The first positional argument is the type; the second its constructor's arguments.
    if (type === undefined) type = element;
  }
  if (!type || type.constant === false || type.kind === "splat") return "new-object (write the type out)";
  return READ_ONLY_TYPES.has(typeKey(type.value)) ? null : `new-object ${String(type.value).slice(0, 60)}`;
}

// Import-Module runs the module's code. A module installed under its name
// is accepted; a path (C:\x.psm1, .\tools), an assembly, a module object or
// one from another session is not: whatever the file holds when it runs,
// runs.
function importModuleProblem(command) {
  for (const element of argumentsOf(command)) {
    if (element.kind === "parameter") {
      if (["assembly", "moduleinfo", "pssession", "cimsession", "cimresourceuri", "cimnamespace", "fullyqualifiedname"].some((full) => parameterIs(element, full))) {
        return `import-module -${element.name}`;
      }
      if (element.value === undefined || !parameterIs(element, "name")) continue;
    }
    if (element.constant === false || element.kind === "splat") return "import-module (write the module name out)";
    const name = String(element.value ?? "");
    if (!/^[\w.-]+$/.test(name) || /\.(ps1|psm1|psd1|dll|cdxml)$/i.test(name)) return `import-module ${name.slice(0, 60)} (a module by its path)`;
  }
  return null;
}

// Set-Variable: the name must be written out, one plain name. A computed
// one, or a pattern, can be $PSDefaultParameterValues.
const SET_VARIABLE_VALUES = ["value", "include", "exclude", "description", "option", "visibility", "scope"];

function setVariableProblem(command) {
  const elements = argumentsOf(command);
  let name;
  for (let index = 0; index < elements.length; index++) {
    const element = elements[index];
    if (element.kind === "parameter") {
      if (parameterIs(element, "name")) name = element.value !== undefined ? element : elements[++index];
      else if (element.value === undefined && SET_VARIABLE_VALUES.some((full) => parameterIs(element, full))) index += 1;
      continue;
    }
    // The first positional argument is the name; the second its value.
    if (name === undefined) name = element;
  }
  if (isHiddenVariableName(name) || !/^(?:(?:global|script|local|private):)?\w+$/i.test(String(name.value))) return "set-variable (write the variable's name out)";
  return null;
}

// What is wrong with a Verb-Noun command, or null.
function cmdletProblem(command, name) {
  const key = name.toLowerCase();
  const verb = key.slice(0, key.indexOf("-"));
  if (key !== "foreach-object" && !READING_VERBS.has(verb) && !READ_ONLY_VERBS.has(key)) return key;
  if (WRITING_READ_COMMANDS.has(key)) return `${key} (writes a file)`;
  for (const element of command.elements ?? []) {
    // A splatted table can be changed after it was written, so its
    // parameters cannot be checked.
    if (element.kind === "splat") return `${key} @${element.variable ?? ""} (write the parameters out)`;
    if (element.kind !== "parameter") continue;
    const parameter = String(element.name ?? "").toLowerCase();
    if (isMutatingParameter(key, parameter)) return `${key} -${element.name}`;
    if (isOutputParameter(key, parameter)) return `${key} -${element.name} (a file to write)`;
  }
  const variable = pipelineVariableProblem(command);
  if (variable) return `${key} ${variable}`;
  if (key === "set-variable") return setVariableProblem(command);
  if (key === "foreach-object") return forEachObjectProblem(command);
  if (key === "new-object") return newObjectProblem(command);
  if (key === "import-module") return importModuleProblem(command);
  return null;
}

// One command from PowerShell's parser (script-check.js): null when it is
// read-only, else what is not. A function the script defines itself is
// read-only as a call: its body's commands are checked on their own. The
// parser gives that kind only to a call that is sure to reach the function
// (Get-OwnFunctions in the worker): a function defined below the call, or
// in a branch, leaves the name to whatever the session has ("net stop
// w3svc" above "function net { }" runs net.exe).
// Aliases Windows PowerShell 5.1 has and PowerShell 7 does not (as in
// script-check.js, plus sc, which is Set-Content in 5.1 and sc.exe in 7).
// The parser resolves aliases with the table of the PowerShell it runs in,
// so under 7 "sc C:\x.txt hi" reads as sc.exe, or as a function the script
// defines; a host or a fallback on 5.1 runs Set-Content. Both meanings
// must be read-only.
const WINDOWS_POWERSHELL_ALIASES = {
  sc: "Set-Content", curl: "Invoke-WebRequest", wget: "Invoke-WebRequest", gwmi: "Get-WmiObject", iwmi: "Invoke-WmiMethod",
  swmi: "Set-WmiInstance", rwmi: "Remove-WmiObject", asnp: "Add-PSSnapin", gsnp: "Get-PSSnapin", rsnp: "Remove-PSSnapin",
};

export function commandProblem(command) {
  const name = String(command?.resolved ?? command?.name ?? "");
  if (!name || command?.kind === "dynamic") return "a dynamically named command";
  // command.alias === false: the parser looked the name up and this
  // PowerShell has no such alias.
  const old = command.alias === false ? WINDOWS_POWERSHELL_ALIASES[String(command.name ?? "").toLowerCase()] : undefined;
  if (old) {
    const asOld = cmdletProblem({ ...command, resolved: old, kind: "cmdlet" }, old);
    if (asOld) return `${asOld} (${command.name} in Windows PowerShell 5.1)`;
  }
  if (command.kind === "script-function") {
    const variable = pipelineVariableProblem(command);
    return variable ? `${name} ${variable}` : null;
  }
  return /^[a-z]+-[a-z]/i.test(name) && !/[\\/.]/.test(name) ? cmdletProblem(command, name) : nativeProblem(command);
}

// .NET method calls. A static call names its .NET type, where these verbs
// reliably mean a write.
const MUTATING_STATIC = /^(Set|Write|Delete|Create|Remove|Add|Save|Kill|Start|Stop|Copy|Move|Replace|Append|Commit|Install|Uninstall|Register|Unregister|Invoke|Exec|Run|Shell|Put|Post|Send|Download|Upload|Extract|Change|Modify|Update|Grant|Revoke|Reset|Restart|Shutdown|Terminate|Exit|FailFast|Enable|Disable|Rename|Clear|Import|Encrypt|Decrypt|Purge|Flush|Open(?!Read|Text|BaseKey|RemoteBaseKey))/i;
// An instance call does not say what it is called on, and the same name
// that is harmless on a list changes the system on an ADSI, WMI or COM
// object (Add, Remove, Run, Exec, Terminate, RegWrite, DownloadFile,
// Format...). So every instance method is refused except these, which only
// read or compute whatever the object is.
// Decision: run_remote and the health checks refused only a few names
// (Delete, Kill, Stop, SetValue...); change_preview's list is used for all.
const PURE_INSTANCE_METHODS = new Set([
  "tostring", "tolower", "toupper", "tolowerinvariant", "toupperinvariant", "tochararray", "toarray", "trim", "trimstart", "trimend",
  "split", "substring", "startswith", "endswith", "contains", "containskey", "containsvalue", "indexof", "lastindexof", "padleft", "padright",
  "equals", "compareto", "gettype", "gethashcode", "getenumerator", "hasflag", "ismatch", "match", "matches", "where", "getstring", "getbytes",
  "adddays", "addhours", "addminutes", "addseconds", "addmilliseconds", "addmonths", "addyears", "touniversaltime", "tolocaltime", "tofiletime",
  "getvalue", "getvaluenames", "getvaluekind", "getsubkeynames", "opensubkey", "getfiles", "getdirectories", "getfilesysteminfos",
  "getaccesscontrol", "getaccessrules", "getauditrules", "getowner", "getgroup", "getsecuritydescriptorsddlform", "translate", "isinrole", "dispose",
]);
// Edits of a security descriptor held in memory (from Get-Acl); writing it
// back is Set-Acl or SetAccessControl, which are refused.
const IN_MEMORY_ACL = new Set([
  "addaccessrule", "setaccessrule", "resetaccessrule", "removeaccessrule", "removeaccessruleall", "removeaccessrulespecific", "modifyaccessrule", "purgeaccessrules",
  "addauditrule", "setauditrule", "removeauditrule", "removeauditruleall", "removeauditrulespecific", "purgeauditrules",
  "setaccessruleprotection", "setauditruleprotection", "setowner", "setgroup", "setsecuritydescriptorsddlform", "setsecuritydescriptorbinaryform",
]);

// One method call ({ name, static, text }): null when it only reads, else
// what is not. A constructor (::new) is read-only only on a type written
// out at the start of the call's text and on READ_ONLY_TYPES, with no other
// static access after it (in "[A]::new(x)::new()" the outer call's type is
// whatever the inner one returned) and its text not cut short.
export function memberCallProblem(member) {
  const name = String(member?.name ?? "");
  if (member?.static && name.toLowerCase() === "new") {
    const text = String(member.text ?? "").trim();
    const match = /^\[([\w.]+(?:\[[\w.,\s[\]]*\])?)\]::new\s*\(/i.exec(text);
    const type = match?.[1];
    const plain = match && !text.slice(match[0].length).includes("::") && text.length < 190;
    return plain && READ_ONLY_TYPES.has(typeKey(type)) ? null : `${type ? `[${type}]` : ""}::new()`;
  }
  if (member?.static) return MUTATING_STATIC.test(name) ? `::${name}()` : null;
  const lower = name.toLowerCase();
  return PURE_INSTANCE_METHODS.has(lower) || IN_MEMORY_ACL.has(lower) ? null : `.${name}()`;
}

// A type named without a member ({ name, member }): converting a value to
// it ([IO.StreamWriter]'C:\x', $x -as [...], a typed variable) can call
// its constructor. Of System.IO only these build nothing; a writer, a file
// stream or a pipe would open, create or empty a file. null, or what is not
// read-only.
const READ_ONLY_IO_TYPES = new Set(["io.path", "io.file", "io.directory", "io.fileinfo", "io.directoryinfo", "io.driveinfo", "io.filesysteminfo",
  "io.fileattributes", "io.searchoption", "io.streamreader", "io.stringreader", "io.stringwriter", "io.memorystream", "io.textreader", "io.stream"]);

export function typeConversionProblem(type) {
  if (type?.member) return null;
  const key = typeKey(type?.name);
  return key.startsWith("io.") && !READ_ONLY_IO_TYPES.has(key) ? `[${String(type.name).slice(0, 60)}]` : null;
}

// One file redirection ({ target }): only to $null does it write nothing.
// Decision: change_preview refused 2>$null too; it writes no file.
export function redirectionProblem(redirect) {
  return /^\$null$/i.test(String(redirect?.target ?? "").trim()) ? null : `redirection to ${String(redirect?.target ?? "a file").slice(0, 60)}`;
}

// One assignment target ({ target, variable, text }; also ++ and --, the
// variable of a foreach loop and a parameter): null when it sets a variable
// of the session, else what it is. A variable with a drive is an item of
// that provider: ${C:\x.txt} = 'a' writes the file, $alias: and $function:
// redefine commands, $env:Path decides which program a name runs. A
// property or an element is set on an object the check cannot see
// ((Get-Item x).IsReadOnly = $true, or the table of default parameters
// under another name), as an instance method is called on one.
const SESSION_VARIABLE = /^(?:(?:global|script|local|private|variable):)*([^:]+)$/i;

export function assignmentProblem(assignment) {
  const shown = String(assignment?.text ?? "").slice(0, 60);
  if (assignment?.target !== "variable") return `setting a property or an element (${shown})`;
  const name = SESSION_VARIABLE.exec(String(assignment.variable ?? ""))?.[1];
  if (!name) return `setting \${${String(assignment.variable ?? "").slice(0, 60)}} (an item of a drive, not a variable)`;
  return DEFAULT_PARAMETERS.test(name) ? "setting $PSDefaultParameterValues" : null;
}

// What the parsed half needs from parsePowerShell: method calls,
// redirections and assignments besides the commands.
export const READ_ONLY_PARSE = Object.freeze({ readOnly: true });

// Mutating or unknown commands, method calls, redirections and assignments
// among what the parser found, or null.
export function parsedReadOnlyProblem(parsed, suffix) {
  const blocked = [];
  for (const command of parsed?.commands ?? []) {
    const problem = commandProblem(command);
    if (problem) blocked.push(problem);
  }
  for (const member of parsed?.members ?? []) {
    const problem = memberCallProblem(member);
    if (problem) blocked.push(problem);
  }
  for (const redirect of parsed?.redirects ?? []) {
    const problem = redirectionProblem(redirect);
    if (problem) blocked.push(problem);
  }
  for (const type of parsed?.types ?? []) {
    const problem = typeConversionProblem(type);
    if (problem) blocked.push(problem);
  }
  for (const assignment of parsed?.assignments ?? []) {
    const problem = assignmentProblem(assignment);
    if (problem) blocked.push(problem);
  }
  if ((parsed?.dynamic ?? []).length) blocked.push("dynamically built code");
  // More commands than the parser lists: the rest were never looked at.
  if (parsed?.truncated) blocked.push("a script too long to check");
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
  try { parsed = await parse(command, { signal, ...READ_ONLY_PARSE }); } catch (error) { if (signal?.aborted) throw error; }
  if (!parsed?.available) return `Refused: Wingman could not parse the command to confirm it is read-only. ${suffix}`;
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

// A program named with a folder is only the system's own in these.
const BASH_SYSTEM_PROGRAM = /^\/(?:usr\/(?:local\/)?)?s?bin\/[^/]+$/;

// "NAME=value" before a program (or alone). Only these, with a plain value,
// are accepted: any other variable can change what a program loads or runs
// (PATH, LD_PRELOAD) or carry text past the checks into an expansion.
const BASH_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?\+?=/;
const SAFE_ASSIGNMENT = /^(LC_[A-Z]+|LANG|LANGUAGE|TZ|COLUMNS|TERM|POSIXLY_CORRECT)=[\w.,:/@%+-]*$/;

// GNU programs accept any unambiguous prefix of a long option: --out is
// --output. True when word is one of names, or a prefix of one.
function longOption(word, names) {
  const name = /^--([^=]+)/.exec(word)?.[1];
  return name !== undefined && names.some((full) => full.startsWith(name));
}

// One "$" expansion at text[index]: the text it keeps in the word and where
// it ends, or the problem. Only a plain $NAME or ${NAME} is followed;
// ${x@P} runs the prompt expansion of x, ${!x} and ${a[x]} evaluate x, an
// offset (${x:i}) is arithmetic, and $'…' builds any text from escapes.
function readExpansion(text, index, expanded, quoted) {
  const next = text[index + 1];
  if (next === "{") {
    const end = text.indexOf("}", index + 2);
    const inner = end < 0 ? "" : text.slice(index + 2, end);
    if (!/^([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])$/.test(inner)) return { problem: "a parameter expansion with operators (${…})" };
    expanded.add(inner);
    return { text: text.slice(index, end + 1), end: end + 1 };
  }
  if (next === "[") return { problem: "arithmetic expansion ($[…])" };
  if (!quoted && (next === "'" || next === '"')) return { problem: "$'…' quoting" };
  const name = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(text.slice(index + 1))?.[0] ?? "";
  if (name) expanded.add(name);
  return { text: `$${name}`, end: index + 1 + name.length };
}

// What the check does not follow in one word as it is written (its source
// text): quotes that never close, a subshell or command group, brace
// expansion, and the expansions readExpansion refuses. The names of plain
// $NAME expansions go into expanded. Returns the problem or null.
function wordProblem(source, expanded) {
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === "'") {
      const end = source.indexOf("'", index + 1);
      if (end < 0) return "an unclosed quote";
      index = end + 1;
    } else if (char === '"') {
      for (index += 1; source[index] !== '"'; ) {
        if (index >= source.length) return "an unclosed quote";
        if (source[index] === "\\") index += 2;
        else if (source[index] === "$") {
          const expansion = readExpansion(source, index, expanded, true);
          if (expansion.problem) return expansion.problem;
          index = expansion.end;
        } else index += 1;
      }
      index += 1;
    } else if (char === "\\") index += 2;
    else if (char === "$") {
      const expansion = readExpansion(source, index, expanded, false);
      if (expansion.problem) return expansion.problem;
      index = expansion.end;
    } else if (char === "(" || char === ")" || char === "{") {
      return char === "{" ? "brace expansion or a command group" : "a subshell";
    } else index += 1;
  }
  return null;
}

// Reads a command line the way bash splits it (scanCommands, the one shell
// tokenizer): simple commands of words with quotes and backslashes removed,
// so the checks see what each program receives (find -del''ete is find
// -delete). Redirections, their targets and descriptor numbers are left out
// of the words (the caller refuses writing ones). Returns { segments,
// expanded, redirects } (the names of the variables expanded, the files
// output goes to), or { problem } for what the check does not follow; the
// first such problem in the text is the one reported. A segment is the
// words of one command; its `expansion` is the first of them, as written,
// that has a $ expansion in it.
function readBashCommands(text) {
  const commands = scanCommands(text, "bash");
  const expanded = new Set();
  const problems = [];
  const segments = [];
  const redirects = [];
  for (const command of commands) {
    redirects.push(...command.redirects);
    if (command.inputs) problems.push({ at: command.tokens[0]?.start ?? 0, problem: "a here-document" });
    const isWord = (token) => !token.source && !token.descriptor;
    let expansion;
    for (const token of [...command.tokens, ...command.redirectSpans]) {
      const source = text.slice(token.start, token.end);
      const names = new Set();
      const problem = wordProblem(source, names);
      if (problem) problems.push({ at: token.start, problem });
      for (const name of names) expanded.add(name);
      if (names.size && command.tokens.includes(token) && isWord(token)) expansion ??= source;
    }
    const words = command.tokens.filter(isWord).map((token) => token.value);
    if (words.length) segments.push(Object.assign(words, { expansion }));
  }
  if (problems.length) return { problem: problems.reduce((first, entry) => (entry.at < first.at ? entry : first)).problem };
  if (commands.incomplete) return { problem: "an unclosed quote" };
  return { segments, expanded, redirects };
}

// sed: "-i" edits in place and a script file cannot be seen. The script
// itself must fit sedScriptIsSafe; args are the words after "sed". Returns
// what is wrong, or null.
function sedProblem(args) {
  const scripts = [];
  let named = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (word.startsWith("--")) {
      if (longOption(word, ["in-place"])) return "sed -i";
      if (longOption(word, ["file"])) return "sed with a script file";
      if (longOption(word, ["expression"])) { scripts.push(word.includes("=") ? word.slice(word.indexOf("=") + 1) : args[++index] ?? ""); named = true; }
      else if (longOption(word, ["line-length"]) && !word.includes("=")) index += 1;
      continue;
    }
    if (word.startsWith("-") && word.length > 1) {
      // A group of short options; -e and -l take the rest of the word or the next one.
      for (let at = 1; at < word.length; at++) {
        const letter = word[at];
        if (letter === "i") return "sed -i";
        if (letter === "f") return "sed with a script file";
        if (letter === "e") { scripts.push(word.slice(at + 1) || (args[++index] ?? "")); named = true; break; }
        if (letter === "l") { if (at === word.length - 1) index += 1; break; }
      }
      continue;
    }
    if (!named && !scripts.length) scripts.push(word);
  }
  // sed joins the -e scripts with line breaks.
  return sedScriptIsSafe(scripts.join("\n")) ? null : "sed running a command or writing a file";
}

// Commands that only print or change the text sed holds in memory; l, q
// and Q may take a number.
const SED_TEXT_COMMANDS = "pPdDnNgGhHxzF=lqQ";

// True when a sed script is only addresses and SED_TEXT_COMMANDS, blocks,
// s/…/…/ with the flags g, p, i, m and a number, and y/…/…/. Anything else
// (e and w, the e and w flags, r, a, labels, a text that does not parse) is
// refused: sed reads its delimiters, escapes and addresses differently from
// a pattern that only looks for the letters.
function sedScriptIsSafe(script) {
  const reader = { script, at: 0 };
  let depth = 0;
  for (;;) {
    skipWhile(reader, /[\s;]/);
    if (reader.at >= script.length) return depth === 0;
    if (script[reader.at] === "#") { skipWhile(reader, /[^\n]/); continue; }
    const addressed = sedAddresses(reader);
    if (addressed === null) return false;
    skipWhile(reader, /[\s!]/);
    const command = script[reader.at++];
    if (command === "{") { depth += 1; continue; }
    if (command === "}") { if (addressed || --depth < 0) return false; }
    else if (command === "s") { if (!sedDelimited(reader, 2)) return false; skipWhile(reader, /[gpiImM0-9]/); }
    else if (command === "y") { if (!sedDelimited(reader, 2)) return false; }
    else if (command && SED_TEXT_COMMANDS.includes(command)) { if ("lqQ".includes(command)) { skipWhile(reader, /[ \t]/); skipWhile(reader, /\d/); } }
    else return false;
    skipWhile(reader, /[ \t]/);
    if (!/^[;\n}#]?$/.test(script[reader.at] ?? "")) return false;
  }
}

function skipWhile(reader, pattern) {
  while (reader.at < reader.script.length && pattern.test(reader.script[reader.at])) reader.at += 1;
}

// Up to two addresses (1, $, /re/, \cREc, first~step, addr,+N, addr,~N).
// Returns whether there was one, or null when one does not parse.
function sedAddresses(reader) {
  const first = sedAddress(reader);
  if (first === null || !first) return first;
  if (reader.script[reader.at] !== ",") return true;
  reader.at += 1;
  if (/[+~]/.test(reader.script[reader.at] ?? "")) { reader.at += 1; skipWhile(reader, /\d/); return true; }
  return sedAddress(reader) ? true : null;
}

function sedAddress(reader) {
  const char = reader.script[reader.at];
  if (/\d/.test(char ?? "")) {
    skipWhile(reader, /\d/);
    if (reader.script[reader.at] === "~") { reader.at += 1; skipWhile(reader, /\d/); }
    return true;
  }
  if (char === "$") { reader.at += 1; return true; }
  if (char !== "/" && char !== "\\") return false;
  if (char === "\\") reader.at += 1;
  if (!sedDelimited(reader, 1)) return null;
  skipWhile(reader, /[IM]/);
  return true;
}

// Reads a delimiter and `parts` texts each closed by it, as sed does: a
// backslash takes the next character. False when the text does not close,
// when a bracket is the delimiter, or when a "[" in it can be read in more
// than one way (sedBracketEnd).
function sedDelimited(reader, parts) {
  const { script } = reader;
  const delimiter = script[reader.at];
  if (delimiter === undefined || delimiter === "\n" || delimiter === "\\" || delimiter === "[" || delimiter === "]") return false;
  reader.at += 1;
  for (let part = 0; part < parts; part++) {
    const end = sedPartEnd(script, reader.at, delimiter);
    if (end < 0) return false;
    reader.at = end + 1;
  }
  return true;
}

// The index of the delimiter that closes the text starting at `at`, or -1
// when it does not close or has a "[" the seds may read differently.
function sedPartEnd(script, at, delimiter) {
  let index = at;
  while (index < script.length && script[index] !== delimiter) {
    if (script[index] === "[") index = sedBracketEnd(script, index, delimiter);
    else index += script[index] === "\\" ? 2 : 1;
    if (index < 0) return -1;
  }
  return index < script.length ? index : -1;
}

// The index after the bracket expression at script[at], or -1. GNU and BSD
// sed take a delimiter inside [...] as text ("s/[/]/x/" replaces a slash,
// so "s/[/]/p;s/e;p;/x/p" has the e flag), other seds end the text there,
// and they differ on a "]" right after the "[", on [:alpha:] and on a
// backslash before "]" (toybox reads brackets in y too). So only what all of
// them end at the same "]" is accepted: an optional "^", then characters
// that are not the delimiter, "[" or "]", a backslash with the character
// after it, and [:name:] classes.
function sedBracketEnd(script, at, delimiter) {
  const first = script[at + 1] === "^" ? at + 2 : at + 1;
  let index = first;
  for (;;) {
    const char = script[index];
    if (char === undefined || char === "\n" || char === delimiter) return -1;
    if (char === "]") return index > first ? index + 1 : -1;
    if (char === "\\") {
      if (/^[[\]\n]?$/.test(script[index + 1] ?? "")) return -1;
      index += 2;
    } else if (char === "[") {
      const named = /^\[:[a-z]+:\]/.exec(script.slice(index, index + 16));
      if (!named) return -1;
      index += named[0].length;
    } else index += 1;
  }
}

// awk: only -F and -v are accepted (-f, -i, -l and -E load a program Wingman
// cannot see; gawk's -p, -o and -d write files). In the program, system(),
// a pipe ("cmd" | getline, print | "sh"), ">" and @load run or write, and
// gawk's @name() calls whatever function a variable names (f="system").
// awk joins a line that ends in a backslash to the next, also between
// "system" and its "(": the name is refused wherever it stands, and so is
// a backslash before a line break.
function awkProblem(args) {
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (word === "--") return awkProgramProblem(args[index + 1] ?? "");
    if (/^-[Fv]$/.test(word)) { index += 1; continue; }
    if (/^-[Fv]/.test(word)) continue;
    if (word.startsWith("-")) return `awk ${word}`;
    return awkProgramProblem(word);
  }
  return null;
}

const awkProgramProblem = (program) => (/system\s*\(|\bsystem\b|close\s*\(|[|>@]|\\[\r\n]/.test(program) ? "awk with side effects" : null);

// systemctl: only the verbs that report, with every option before the verb
// unable to take the verb as its value (--property status isolate x).
const SYSTEMCTL_READ_VERBS = new Set(["status", "is-active", "is-enabled", "is-failed", "list-units", "list-unit-files", "list-timers", "show", "cat"]);

function systemctlProblem(args) {
  const { verb, problem } = systemctlVerb(args);
  if (problem) return problem;
  return SYSTEMCTL_READ_VERBS.has(verb) ? null : `systemctl ${verb ?? ""}`.trim();
}

// date with a positional time (MMDDhhmm) or -s sets the clock: only a
// format and the options that choose how to show a time are accepted.
function dateProblem(args) {
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (word.startsWith("+") || /^-([uR]+|I\w*)$/.test(word)) continue;
    if (/^-[dr]$/.test(word) || /^--(date|reference)$/.test(word)) { index += 1; continue; }
    if (/^-[dr]./.test(word) || /^--(utc|universal|rfc-email|rfc-2822|iso-8601(=\w+)?|rfc-3339=\w+|date=.*|reference=.*)$/.test(word)) continue;
    return "date setting the clock";
  }
  return null;
}

// Programs of BASH_READ_ONLY that have a writing or code-running mode, and
// what is wrong with a use of one (args are the words after its name), or
// null. A program that is not here only reports whatever it is given.
const BASH_ARGUMENT_CHECKS = {
  // env with arguments runs another program; alone it only lists variables.
  env: (args) => (args.length ? "env running a command" : null),
  // -o writes its output, -T and --compress-program write temporary files
  // and run a program on them.
  sort: (args) => (args.some((word) => /^-[a-zA-Z]*[oT]/.test(word) || longOption(word, ["output", "compress-program", "temporary-directory"]))
    ? "sort writing a file or running a program" : null),
  sed: sedProblem,
  awk: awkProblem,
  // "hostname NAME" renames the computer; "uniq IN OUT" writes OUT.
  hostname: (args) => (args.some((word) => !HOSTNAME_READ_FLAG.test(word)) ? "hostname changes" : null),
  uniq: (args) => (args.filter((word) => !word.startsWith("-")).length > 1 ? "uniq writing a file" : null),
  ss: (args) => (args.some((word) => /^-[a-zA-Z]*[KD]/.test(word) || longOption(word, ["kill", "diag"])) ? "ss --kill" : null),
  dmesg: (args) => (args.some((word) => /^-[a-zA-Z]*[cCnDE]/.test(word) || longOption(word, ["clear", "read-clear", "console-level", "console-off", "console-on"]))
    ? "dmesg changes" : null),
  find: (args) => (/(^|\s)-(delete|exec|execdir|ok|okdir|fprint\w*|fls)\b/.test(args.join(" ")) ? "find with actions" : null),
  systemctl: systemctlProblem,
  journalctl: (args) => (args.some((word) => longOption(word, ["vacuum-size", "vacuum-time", "vacuum-files", "rotate", "flush", "sync",
    "relinquish-var", "smart-relinquish-var", "update-catalog", "setup-keys", "cursor-file"])) ? "journalctl maintenance" : null),
  date: dateProblem,
  // -v and -R evaluate an array subscript, which can run a command.
  test: (args) => (args.some((word) => word === "-v" || word === "-R") ? "test -v" : null),
  // -C compiles a magic file, writing it.
  file: (args) => (args.some((word) => /^-[a-zA-Z]*C/.test(word) || longOption(word, ["compile"])) ? "file --compile" : null),
  hostnamectl: (args) => (/^(status)?$/.test(args.join(" ").trim()) ? null : "hostnamectl changes"),
  // The subcommand must be one of these, or absent: an optional group
  // followed by \b matched "set-time" too.
  timedatectl: (args) => (/^(status|show|list-timezones|timesync-status|show-timesync)?(\s|$)/.test(args.join(" ").trim()) ? null : "timedatectl changes"),
  // Package tools: only their query and verify modes. rpm's macros run
  // shell commands (%(…), %{lua:…}) and --pipe runs one on the output.
  rpm: (args) => (!/^(-[a-zA-Z]*[qV][a-zA-Z]*|--(query|verify|version))(\s|$)/.test(args.join(" ").trim())
    || args.some((word) => /%\(|lua:/.test(word) || /^-[a-zA-Z]*[DE]/.test(word)
      || longOption(word, ["define", "eval", "pipe", "macros", "rcfile", "load", "setperms", "setugids", "setcaps", "restore"])) ? "rpm changes" : null),
  dpkg: (args) => (/^(-[lLsSpC]|--(list|listfiles|status|search|print-avail|audit|get-selections|print-architecture|version))(\s|$)/.test(args.join(" ").trim())
    ? null : "dpkg changes"),
  // Only an object's show, list and get ("ip netns exec" runs a program,
  // -batch reads commands from a file, and iproute2 accepts prefixes).
  ip: (args) => (ipCommandProblem(args) ? "ip changes" : null),
};

// What is wrong with the arguments of one command, or null. The checks read
// the words as they are written, and bash gives the program what they expand
// to: an unset variable leaves nothing ("find . $u-delete" is find -delete,
// "sed $u '1e id'" makes the second word the script), $IFS splits a word in
// two and a line break from it ends a sed comment. So a program whose
// arguments decide takes no $ expansion in them at all.
function bashArgumentProblem(program, words) {
  if (!Object.hasOwn(BASH_ARGUMENT_CHECKS, program)) return null;
  if (words.expansion !== undefined) return `${program} ${words.expansion.slice(0, 40)} (an expansion in an argument; write the value out)`;
  return BASH_ARGUMENT_CHECKS[program](words.slice(1));
}

// A conservative read-only check for bash commands: every simple command
// starts with a known read-only program, no redirection to files, no
// writing modes of programs that have one, and no expansion that can run
// code or carry text past these checks.
export function bashReadOnlyProblem(command, suffix = "The command must be read-only.") {
  const text = String(command ?? "");
  if (/`|\$\(|<\(|>\(/.test(text)) return `Refused: command substitution is not allowed here. ${suffix}`;
  // Any descriptor's output to a file (1>file, 2>>file); /dev/null and
  // descriptor duplication (2>&1, >&2) write no file.
  if (/(?<![&>])>{1,2}(?!>|\s*(?:\/dev\/null\b|&\d))|&>(?!\s*\/dev\/null\b)/.test(text)) return `Refused: the command redirects output to a file. ${suffix}`;
  const read = readBashCommands(text);
  if (read.problem) return `Refused: ${read.problem} is not allowed here. ${suffix}`;
  // ">&name" writes the file name: bash reads it as one word, the pattern above as a stream.
  if (read.redirects.some((target) => target !== "/dev/null")) return `Refused: the command redirects output to a file. ${suffix}`;
  const blocked = [];
  const assigned = new Set();
  for (const words of read.segments) {
    while (words.length && BASH_ASSIGNMENT.test(words[0])) {
      const assignment = words.shift();
      assigned.add(BASH_ASSIGNMENT.exec(assignment)[1]);
      if (!SAFE_ASSIGNMENT.test(assignment)) blocked.push(`setting ${BASH_ASSIGNMENT.exec(assignment)[1]}`);
    }
    if (!words.length) continue;
    if (words[0].includes("/") && !BASH_SYSTEM_PROGRAM.test(words[0])) { blocked.push(`${words[0]} (a program outside the system folders)`); continue; }
    const program = words[0].replace(/^.*\//, "");
    if (!BASH_READ_ONLY.has(program)) { blocked.push(program); continue; }
    const problem = bashArgumentProblem(program, words);
    if (problem) blocked.push(problem);
  }
  // A variable the command sets itself, or $_ (the last argument of the
  // command before), carries text the checks above never saw as written.
  for (const name of read.expanded) {
    if (name === "_" || name.startsWith("BASH") || assigned.has(name)) blocked.push(`expanding $${name}`);
  }
  const unique = [...new Set(blocked)];
  return unique.length ? `Refused: ${unique.slice(0, 8).join(", ")} ${unique.length === 1 ? "is" : "are"} not known to be read-only. ${suffix}` : null;
}
