// Checks PowerShell scripts by parsing them with PowerShell's own parser.
//
// One long-lived, process-wide powershell.exe (5.1) worker
// (src/script-check-worker.ps1) is started lazily and answers JSON-lines
// requests. It only calls [Parser]::ParseInput on the text: scripts are never
// run, dot-sourced or imported. Requests are serialized, each with a deadline
// that includes start-up and queue time; a request that overruns while
// running kills the worker, and the next request starts a new one. A worker
// that dies is restarted on demand (with a crash-loop cooldown).
//
// parsePowerShell(text, { timeoutMs, signal, resolveTypes, analyzer }) returns
//   { available: false, reason }                      parser not usable (non-Windows,
//                                                     no powershell.exe, timeout, too large)
//   { available: true, ok, elapsedMs,
//     errors:    [{ message, id, line, column, text, ps7 }]   ps7: valid only in PowerShell 7
//     commands:  [{ name, resolved, alias, kind, invocation, line, depth,
//                   elements: [{ kind: "parameter", name, value?, constant? }
//                            | { kind: "argument", value, constant, quoted }
//                            | { kind: "splat", variable, entries?: [{ name, value }] }] }]
//                 name: as written; resolved: alias-resolved name (null when dynamic)
//                 kind: "cmdlet" | "function" | "script-function" | "application" | "script"
//                       | "unknown" | "dynamic" | null (null: types not resolved)
//                 invocation: "" | "&" | "."
//     functions: [names defined in the script]
//     scripts:   [{ path, dotSourced, via: "invoke" | "-File", line }]
//     modules:   [{ name, source: "import-module" | "requires" | "using", version?, line?,
//                   constant, available?: true | false | null }]
//     requires:  { version, runAsAdministrator, modules, editions }
//     dynamic:   [{ kind: "invoke-expression" | "call-operator" | "scriptblock-create"
//                        | "invoke-command-string", line, text, constant?, variable? }]
//     types:     [{ name, member, line }]            .NET type literals, casts and [T]::Member
//     scriptBlocks: { count, maxDepth }, truncated, analyzer?: { available, diagnostics?, error? },
//     with scriptInfo: true also
//     parameters: [{ name, type (as written or null), static_type, mandatory, position, help_message,
//                    validate_set, validate_range, validate_pattern, aliases, default (source text), line }]
//     help:       { synopsis, description, parameters: { NAME: text }, examples } | null
//     hasParamBlock }
//
// checkScript({ path?, text?, target_version? }, { signal }) returns the
// check_script tool result (see buildReport below for its fields).
import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, extname, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { workspaceDirectory } from "./workspace.js";
import { isPrivateConfigFile, resolveAbsPath } from "./paths.js";
import { classifyCommand, classifyParsedCommands, UNREAD_LABEL } from "./command-safety.js";
import { decodeText, isLosslessText, LEGACY_TEXT_ENCODING } from "./binary.js";
import { recordDiagnostic } from "./diagnostics.js";
import { psQuote } from "./powershell-quote.js";
import { shellEnvironment } from "./shell-environment.js";
import { windowsPowerShell } from "./windows-system.js";

export const MAX_SCRIPT_CHARS = 1_000_000;
export const MAX_SCRIPT_FILE_BYTES = 1_000_000;
// Scripts run by a shell command (-File x.ps1, .\x.ps1) are inspected up to this size.
const MAX_INVOKED_SCRIPT_BYTES = 256_000;
const MAX_INVOKED_SCRIPTS = 5;
const DEFAULT_TIMEOUT_MS = 15_000;
const CHECK_TIMEOUT_MS = 60_000;
const FRAME = "\u0001EDITH ";
const CRASH_WINDOW_MS = 60_000;
const MAX_CRASHES = 3;
const MAX_STDOUT_LINE = 32_000_000;
const WORKER_SCRIPT = fileURLToPath(new URL("./script-check-worker.ps1", import.meta.url));

// By full path: a bare name is searched for in the working folder first.
const options = { executable: windowsPowerShell(), gateTimeoutMs: 5_000, platform: process.platform };

// Test hook: the worker executable (and workerArguments, which replace the
// PowerShell command line), the run_shell gate timeout, the platform.
export function configureScriptCheck(changes = {}) {
  Object.assign(options, changes);
  if ("executable" in changes) { disposeScriptCheck(); worker.unavailableUntil = 0; worker.crashes = []; }
}

export function scriptCheckOptions() { return { ...options }; }

// ---------------------------------------------------------------------------
// Worker process

const worker = {
  child: null, ready: false, buffer: "", nextId: 1, queue: [], inFlight: null,
  crashes: [], unavailableUntil: 0, unavailableReason: "", pid: null, requests: 0,
};

function loaderCommand() {
  const script = `& ([scriptblock]::Create([IO.File]::ReadAllText(${psQuote(WORKER_SCRIPT)}, [Text.Encoding]::UTF8)))`;
  return Buffer.from(script, "utf16le").toString("base64");
}

// PowerShell keeps its module-analysis cache under LOCALAPPDATA; when that is
// unset it writes the cache relative to the working directory instead. The
// worker never needs the provider's API keys.
function workerEnvironment() {
  const env = shellEnvironment();
  if (!env.LOCALAPPDATA) env.LOCALAPPDATA = join(homedir(), "AppData", "Local");
  return env;
}

function startWorker() {
  let child;
  try {
    child = spawn(options.executable, options.workerArguments ?? ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      // A fixed cwd outside the source tree: PowerShell may write caches relative to it, and the worker must not hold the caller's (often temporary) directory open.
      "-EncodedCommand", loaderCommand()], { cwd: tmpdir(), env: workerEnvironment(), windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  } catch (error) {
    markUnavailable(error);
    return false;
  }
  worker.child = child; worker.ready = false; worker.buffer = ""; worker.pid = child.pid ?? null;
  child.unref();
  for (const stream of [child.stdin, child.stdout]) stream?.unref?.();
  child.stdin.on("error", () => {});
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => onWorkerData(child, chunk));
  child.on("error", (error) => onWorkerExit(child, error));
  child.on("exit", () => onWorkerExit(child));
  return true;
}

function markUnavailable(error) {
  worker.unavailableUntil = Date.now() + CRASH_WINDOW_MS;
  worker.unavailableReason = error?.code === "ENOENT" ? "powershell.exe was not found" : "the PowerShell parse worker could not start";
  recordDiagnostic("script_parse", { outcome: "unavailable", error });
  failQueue(worker.unavailableReason);
}

function onWorkerData(child, chunk) {
  if (child !== worker.child) return;
  worker.buffer += chunk;
  if (worker.buffer.length > MAX_STDOUT_LINE) { killWorker(); return; }
  let newline;
  while ((newline = worker.buffer.indexOf("\n")) >= 0) {
    const line = worker.buffer.slice(0, newline).replace(/\r$/, "");
    worker.buffer = worker.buffer.slice(newline + 1);
    const start = line.indexOf(FRAME);
    if (start < 0) continue; // stray host output
    let reply;
    try { reply = JSON.parse(line.slice(start + FRAME.length)); } catch { continue; }
    onReply(reply);
  }
}

function onReply(reply) {
  if (reply.id === 0) { worker.ready = true; pump(); return; }
  const request = worker.inFlight;
  if (!request || request.id !== reply.id) return;
  worker.inFlight = null;
  clearTimeout(request.timer); // a cancelled request's deadline outlives its settling
  settle(request, reply.ok ? { result: reply.result } : { error: new Error(reply.error || "PowerShell parse failed.") });
  pump();
}

function onWorkerExit(child, error) {
  if (child !== worker.child) return;
  worker.child = null; worker.ready = false; worker.pid = null;
  if (error?.code === "ENOENT") { markUnavailable(error); return; }
  const now = Date.now();
  worker.crashes = worker.crashes.filter((at) => now - at < CRASH_WINDOW_MS);
  if (!worker.disposing) {
    worker.crashes.push(now);
    recordDiagnostic("script_parse", { outcome: "worker_exit", count: worker.crashes.length });
  }
  const request = worker.inFlight;
  worker.inFlight = null;
  clearTimeout(request?.timer);
  if (request) settle(request, { error: new Error("The PowerShell parse worker exited.") });
  if (worker.crashes.length >= MAX_CRASHES) {
    worker.unavailableUntil = now + CRASH_WINDOW_MS;
    worker.unavailableReason = "the PowerShell parse worker keeps exiting";
    failQueue(worker.unavailableReason);
    return;
  }
  pump();
}

function killWorker() {
  const child = worker.child;
  if (!child) return;
  try { child.kill(); } catch {}
  onWorkerExit(child);
}

function failQueue(reason) {
  const pending = worker.queue.splice(0);
  for (const request of pending) settle(request, { unavailable: reason });
}

function settle(request, outcome) {
  if (request.settled) return;
  request.settled = true;
  clearTimeout(request.timer);
  request.signal?.removeEventListener?.("abort", request.onAbort);
  request.done(outcome);
}

function pump() {
  if (worker.inFlight || !worker.queue.length) return;
  if (!worker.child) {
    if (Date.now() < worker.unavailableUntil) { failQueue(worker.unavailableReason); return; }
    if (!startWorker()) return;
  }
  if (!worker.ready) return;
  const request = worker.queue.shift();
  worker.inFlight = request;
  try {
    worker.child.stdin.write(`${JSON.stringify(request.payload)}\n`);
  } catch {
    killWorker();
  }
}

// Sends one request; resolves { result } | { error } | { unavailable } | { timeout }.
function sendRequest(payload, { timeoutMs, signal }) {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new DOMException("Aborted", "AbortError")); return; }
    const request = { id: worker.nextId++, settled: false, done: resolvePromise, signal };
    worker.requests += 1;
    request.payload = { ...payload, id: request.id };
    request.timer = setTimeout(() => {
      if (worker.inFlight === request) {
        // The worker is busy with this request and cannot be interrupted.
        worker.inFlight = null;
        settle(request, { timeout: true });
        worker.disposing = true;
        try { killWorker(); } finally { worker.disposing = false; }
        pump();
        return;
      }
      const index = worker.queue.indexOf(request);
      if (index >= 0) worker.queue.splice(index, 1);
      settle(request, { timeout: true });
    }, Math.max(1, timeoutMs));
    request.onAbort = () => {
      const index = worker.queue.indexOf(request);
      if (index >= 0) worker.queue.splice(index, 1);
      // The worker cannot be interrupted: let it finish and ignore the reply,
      // but keep the deadline, which kills a worker still busy at that point
      // so later requests are not stuck behind it.
      const inFlight = worker.inFlight === request;
      if (inFlight) request.done = () => {};
      if (!request.settled) {
        request.settled = true;
        if (!inFlight) clearTimeout(request.timer);
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      }
    };
    signal?.addEventListener?.("abort", request.onAbort, { once: true });
    worker.queue.push(request);
    pump();
  });
}

// Kills the shared worker; the next request starts a new one.
export function disposeScriptCheck() {
  worker.disposing = true;
  try { killWorker(); } finally { worker.disposing = false; }
  failQueue("the PowerShell parse worker was shut down");
}

// For tests and diagnostics.
export function parseWorkerInfo() {
  return { running: Boolean(worker.child), ready: worker.ready, pid: worker.pid, queued: worker.queue.length, requests: worker.requests };
}

process.once("exit", () => { try { worker.child?.kill(); } catch {} });

// ---------------------------------------------------------------------------
// Parsing

export async function parsePowerShell(text, { timeoutMs = DEFAULT_TIMEOUT_MS, signal, resolveTypes = false, analyzer = false, scriptInfo = false, readOnly = false } = {}) {
  if (options.platform !== "win32") return { available: false, reason: "PowerShell parsing is only available on Windows." };
  if (typeof text !== "string") return { available: false, reason: "No script text." };
  if (text.length > MAX_SCRIPT_CHARS) return { available: false, reason: `Script is larger than ${MAX_SCRIPT_CHARS} characters.` };
  const started = Date.now();
  const payload = { textB64: Buffer.from(text, "utf8").toString("base64"), resolveTypes: Boolean(resolveTypes), analyzer: Boolean(analyzer),
    scriptInfo: Boolean(scriptInfo), readOnly: Boolean(readOnly), ...(resolveTypes && process.env.PSModulePath ? { modulePath: process.env.PSModulePath } : {}) };
  const outcome = await sendRequest(payload, { timeoutMs, signal });
  const elapsedMs = Date.now() - started;
  if (outcome.timeout) {
    recordDiagnostic("script_parse", { outcome: "timeout", duration_ms: elapsedMs });
    return { available: false, reason: "PowerShell parsing timed out.", timeout: true };
  }
  if (outcome.unavailable) return { available: false, reason: `PowerShell parsing is unavailable: ${outcome.unavailable}.` };
  if (outcome.error) {
    recordDiagnostic("script_parse", { outcome: "error", duration_ms: elapsedMs, error: outcome.error });
    return { available: false, reason: "PowerShell parsing failed." };
  }
  // Successful parses are not logged (one per run_shell would flood the event
  // log); failures above record metadata only, never script text.
  return { available: true, ...normalizeParse(outcome.result), elapsedMs };
}

const list = (value) => (Array.isArray(value) ? value : value == null ? [] : [value]);

// PowerShell 5.1's ConvertTo-Json can turn one-item arrays into scalars in
// some shapes; make every list a list.
function normalizeParse(result = {}) {
  const commands = list(result.commands).map((command) => ({ ...command, elements: list(command.elements).map((element) =>
    (element.kind === "splat" && element.entries !== undefined ? { ...element, entries: list(element.entries) } : element)) }));
  const errors = list(result.errors);
  return {
    ok: errors.length === 0, errors, commands, functions: list(result.functions), scripts: list(result.scripts),
    modules: list(result.modules), dynamic: list(result.dynamic), types: list(result.types),
    requires: { ...(result.requires ?? {}), modules: list(result.requires?.modules), editions: list(result.requires?.editions) },
    scriptBlocks: result.scriptBlocks ?? { count: 0, maxDepth: 0 }, truncated: Boolean(result.truncated),
    ...(result.members !== undefined ? { members: list(result.members), redirects: list(result.redirects), whatifOverrides: list(result.whatifOverrides) } : {}),
    ...(result.analyzer ? { analyzer: { ...result.analyzer, diagnostics: list(result.analyzer.diagnostics) } } : {}),
    ...(result.parameters !== undefined ? {
      parameters: list(result.parameters).map((parameter) => ({ ...parameter, aliases: list(parameter.aliases),
        validate_set: parameter.validate_set == null ? null : list(parameter.validate_set),
        validate_range: parameter.validate_range == null ? null : list(parameter.validate_range) })),
      help: result.help ?? null, hasParamBlock: Boolean(result.hasParamBlock),
    } : {}),
  };
}

export function formatParseErrors(errors = [], limit = 5) {
  return errors.slice(0, limit).map((error) => `line ${error.line}, col ${error.column}: ${error.message}${error.ps7 ? " (PowerShell 7-only syntax; run_shell uses Windows PowerShell 5.1)" : ""}`);
}

// ---------------------------------------------------------------------------
// run_shell gate

function expandHome(path) {
  return path === "~" || path.startsWith("~/") || path.startsWith("~\\") ? join(homedir(), path.slice(1)) : path;
}

// A script file's text in the encoding PowerShell reads it in. A byte order
// mark decides (Windows PowerShell 5.1 writes UTF-16 with ">" and Out-File),
// then UTF-8, then the ANSI code page. Read as UTF-8, a UTF-16 script is
// noise in which no command is found. readable is false when the bytes are
// not that text (NUL characters, a damaged UTF-16 or UTF-8 file): such a
// script cannot be checked, which is not the same as nothing risky in it.
function readScriptText(absolute) {
  const bytes = readFileSync(absolute);
  const decoded = decodeText(bytes);
  const readable = !decoded.text.includes("\0") && (decoded.encoding === LEGACY_TEXT_ENCODING || isLosslessText(bytes, decoded));
  return { text: decoded.text, readable };
}

// Reads a .ps1 that a command runs, when it is a plain path under the size limit.
function readInvokedScript(path, cwd) {
  if (typeof path !== "string" || !path || /[$`*?]/.test(path)) return null;
  const absolute = resolve(cwd, expandHome(path.replace(/^['"]|['"]$/g, "")));
  if (extname(absolute).toLowerCase() !== ".ps1") return null;
  try {
    const stats = statSync(absolute);
    if (!stats.isFile() || stats.size > MAX_INVOKED_SCRIPT_BYTES) return null;
    return { absolute, ...readScriptText(absolute) };
  } catch { return null; }
}

// Adds the findings target does not have yet (by category and label), with
// prefix in front of their reason, and returns target.
export function mergeFindings(target, findings = [], prefix = "") {
  const seen = new Set(target.map((finding) => `${finding.category}\0${finding.label}`));
  for (const finding of findings ?? []) {
    const key = `${finding.category}\0${finding.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(prefix ? { ...finding, reason: `${prefix}${finding.reason}` } : finding);
  }
  return target;
}

// Parses a run_shell command before the approval decision. Returns
//   { available: false, reason }                     use the regex classifier only
//   { available: true, blocked: true, errors, message }   syntax errors: do not run
//   { available: true, blocked: false, findings, scripts }  AST findings to union
// findings come from classifyParsedCommands, plus the commands of any .ps1
// the command runs (-File x.ps1, .\x.ps1, . .\lib.ps1), one level deep for
// each script and at most MAX_INVOKED_SCRIPTS files.
export async function preflightShellCommand(command, { cwd = workspaceDirectory(), workspace = cwd, signal, timeoutMs = options.gateTimeoutMs } = {}) {
  const parsed = await parsePowerShell(command, { timeoutMs, signal });
  if (!parsed.available) return { available: false, reason: parsed.reason };
  if (!parsed.ok) {
    const lines = formatParseErrors(parsed.errors);
    const ps7 = parsed.errors.some((error) => error.ps7);
    return {
      available: true, blocked: true, errors: parsed.errors,
      message: `Not executed: the PowerShell command has ${parsed.errors.length} syntax error${parsed.errors.length === 1 ? "" : "s"} `
        + `(${lines.join("; ")}). Fix the syntax and try again${ps7 ? "; use Windows PowerShell 5.1 syntax (no &&, ||, ??, ?: ternary)" : ""}.`,
    };
  }
  const context = { cwd, workspace };
  const findings = classifyParsedCommands(parsed, context).findings;
  const scripts = [];
  for (const script of parsed.scripts.slice(0, MAX_INVOKED_SCRIPTS)) {
    const file = readInvokedScript(script.path, cwd);
    if (!file) continue;
    const prefix = `in ${basename(file.absolute)}: `;
    if (!file.readable) {
      mergeFindings(findings, [{ category: "remote_code", label: UNREAD_LABEL, reason: "the script is not readable text, so its commands could not be checked" }], prefix);
    }
    mergeFindings(findings, classifyCommand(file.text, { shell: "powershell", cwd, workspace }).findings, prefix);
    const inner = await parsePowerShell(file.text, { timeoutMs, signal });
    if (inner.available) mergeFindings(findings, classifyParsedCommands(inner, context).findings, prefix);
    scripts.push({ path: file.absolute, parsed: inner.available, errors: inner.available ? inner.errors.length : null });
  }
  return { available: true, blocked: false, findings, scripts };
}

// ---------------------------------------------------------------------------
// check_script

// Commands that normally need an elevated session (small, common set).
const ELEVATED_COMMANDS = new Set([
  "new-service", "set-service", "remove-service", "stop-service", "start-service", "restart-service", "suspend-service",
  "enable-windowsoptionalfeature", "disable-windowsoptionalfeature", "install-windowsfeature", "uninstall-windowsfeature",
  "add-windowscapability", "remove-windowscapability", "dism", "bcdedit", "sfc", "chkdsk", "takeown", "icacls",
  "new-netfirewallrule", "set-netfirewallrule", "remove-netfirewallrule", "set-netfirewallprofile",
  "new-localuser", "set-localuser", "remove-localuser", "add-localgroupmember", "remove-localgroupmember",
  "set-mppreference", "add-mppreference", "remove-mppreference", "format-volume", "clear-disk", "initialize-disk",
  "enable-psremoting", "disable-psremoting", "set-executionpolicy", "register-scheduledtask", "unregister-scheduledtask",
  "enable-bitlocker", "disable-bitlocker", "set-netadapter", "restart-netadapter", "enable-netadapter", "disable-netadapter",
  "install-module", "vssadmin", "wbadmin", "secedit", "netsh", "set-timezone", "set-date", "add-appxprovisionedpackage",
  "remove-appxprovisionedpackage", "repair-windowsimage", "checkpoint-computer",
]);
const MACHINE_REGISTRY = /^(hklm:|hkey_local_machine|registry::hkey_local_machine|hklm\\)/i;
const REGISTRY_WRITERS = new Set(["set-itemproperty", "new-itemproperty", "remove-itemproperty", "new-item", "remove-item", "set-item"]);

// PowerShell 7-only commands and parameters (not in Windows PowerShell 5.1).
const PS7_ONLY_COMMANDS = new Set(["get-error", "test-json", "join-string", "get-uptime", "remove-alias", "remove-service",
  "get-pslocation", "convertfrom-markdown", "show-markdown", "get-markdownoption", "set-markdownoption", "update-list"]);
const PS7_ONLY_PARAMETERS = {
  "foreach-object": ["parallel", "throttlelimit"], "convertfrom-json": ["ashashtable", "noenumerate", "depth"],
  "convertto-json": ["asarray", "enumsasstrings", "escapehandling"], "get-content": ["asbytestream"],
  "set-content": ["asbytestream"], "add-content": ["asbytestream"], "invoke-webrequest": ["skipcertificatecheck", "skipheadervalidation", "authentication", "token", "resume", "maximumretrycount"],
  "invoke-restmethod": ["skipcertificatecheck", "skipheadervalidation", "authentication", "token", "responseheaderstvariable", "statuscodevariable", "followrellink", "maximumretrycount"],
  "test-connection": ["tcpport", "traceroute", "mtusize", "repeat"], "select-string": ["raw", "noemphasis"],
  "get-childitem": ["followsymlink"], "split-path": ["extension", "leafbase"], "start-job": ["workingdirectory"],
};
// Removed in PowerShell 7 (Windows PowerShell 5.1 only).
const WINDOWS_POWERSHELL_ONLY = new Set(["get-wmiobject", "invoke-wmimethod", "set-wmiinstance", "remove-wmiobject",
  "register-wmievent", "get-eventlog", "clear-eventlog", "write-eventlog", "new-eventlog", "remove-eventlog",
  "limit-eventlog", "show-eventlog", "new-webserviceproxy", "add-pssnapin", "get-pssnapin", "remove-pssnapin",
  "export-console", "get-transaction", "start-transaction", "complete-transaction", "undo-transaction", "use-transaction",
  "out-printer"]);

const MAX_LISTED = 100;
const lower = (value) => String(value ?? "").toLowerCase();
const unique = (values) => [...new Set(values)].slice(0, MAX_LISTED);
const paramNames = (command) => command.elements.flatMap((element) =>
  element.kind === "parameter" ? [lower(element.name)] : element.kind === "splat" ? (element.entries ?? []).map((entry) => lower(entry.name)) : []);
// Exact names only: a prefix is often a complete Windows PowerShell 5.1
// parameter (Split-Path -Leaf is not -LeafBase, Get-ChildItem -Fo is -Force).
const matchesParam = (given, full) => given === full;

function groupCommands(parsed) {
  const groups = { cmdlets: [], functions: [], external_apps: [], scripts: [], unknown: [], dynamic: [] };
  for (const command of parsed.commands) {
    const name = command.resolved ?? command.name;
    const group = { cmdlet: "cmdlets", function: "functions", "script-function": "functions", application: "external_apps",
      script: "scripts", dynamic: "dynamic" }[command.kind] ?? "unknown";
    groups[group].push(name);
  }
  groups.functions.push(...parsed.functions);
  for (const key of Object.keys(groups)) groups[key] = unique(groups[key]);
  return groups;
}

function adminRequirement(parsed) {
  const reasons = [];
  if (parsed.requires.runAsAdministrator) reasons.push("#Requires -RunAsAdministrator");
  for (const command of parsed.commands) {
    const name = lower(command.resolved);
    if (ELEVATED_COMMANDS.has(name)) reasons.push(`${command.resolved} (line ${command.line})`);
    else if (REGISTRY_WRITERS.has(name) && command.elements.some((element) => MACHINE_REGISTRY.test(String(element.value ?? "")))) {
      reasons.push(`${command.resolved} on HKLM (line ${command.line})`);
    }
  }
  return { required: reasons.length > 0, reasons: unique(reasons).slice(0, 20) };
}

function compatibilityIssues(parsed, target) {
  const issues = [];
  if (target === "5.1") {
    for (const error of parsed.errors.filter((item) => item.ps7)) {
      issues.push({ line: error.line, issue: `'${error.text}' is PowerShell 7-only syntax`, requires: "7" });
    }
    for (const command of parsed.commands) {
      const name = lower(command.resolved);
      if (PS7_ONLY_COMMANDS.has(name)) issues.push({ line: command.line, issue: `${command.resolved} does not exist in Windows PowerShell 5.1`, requires: "7" });
      const params = PS7_ONLY_PARAMETERS[name];
      if (params) {
        for (const given of paramNames(command)) {
          const full = params.find((param) => matchesParam(given, param));
          if (full) issues.push({ line: command.line, issue: `${command.resolved} -${full} is PowerShell 7-only`, requires: "7" });
        }
      }
    }
    const version = Number.parseFloat(parsed.requires.version ?? "");
    if (version >= 6) issues.push({ line: 1, issue: `#Requires -Version ${parsed.requires.version} cannot run in Windows PowerShell 5.1`, requires: "7" });
    if (parsed.requires.editions.some((edition) => lower(edition) === "core")) issues.push({ line: 1, issue: "#Requires -PSEdition Core cannot run in Windows PowerShell 5.1", requires: "7" });
  } else {
    for (const command of parsed.commands) {
      if (WINDOWS_POWERSHELL_ONLY.has(lower(command.resolved))) {
        issues.push({ line: command.line, issue: `${command.resolved} was removed in PowerShell 7`, requires: "5.1" });
      }
    }
    if (parsed.requires.editions.some((edition) => lower(edition) === "desktop")) issues.push({ line: 1, issue: "#Requires -PSEdition Desktop cannot run in PowerShell 7", requires: "5.1" });
  }
  return issues.slice(0, MAX_LISTED);
}

function moduleReport(parsed) {
  const byName = new Map();
  for (const module of parsed.modules) {
    const key = lower(module.name);
    if (byName.has(key)) continue;
    byName.set(key, { name: module.name, source: module.source, ...(module.version ? { version: module.version } : {}),
      available: module.constant ? module.available ?? null : null });
  }
  return [...byName.values()].slice(0, MAX_LISTED);
}

function summarize(report) {
  const parts = [];
  if (report.errors.length) parts.push(`${report.errors.length} syntax error${report.errors.length === 1 ? "" : "s"} (first: line ${report.errors[0].line}: ${report.errors[0].message})`);
  else parts.push("Parses cleanly");
  const count = (key) => report.commands[key].length;
  parts.push(`${count("cmdlets")} cmdlets, ${count("functions")} functions, ${count("external_apps")} external apps, ${count("unknown")} unknown commands`);
  if (report.dynamic.length) parts.push(`${report.dynamic.length} dynamic invocation${report.dynamic.length === 1 ? "" : "s"}`);
  if (report.risks.length) parts.push(`risky: ${unique(report.risks.map((risk) => risk.label)).join("; ")}`);
  const missing = report.modules.filter((module) => module.available === false).map((module) => module.name);
  if (missing.length) parts.push(`missing modules: ${missing.join(", ")}`);
  if (report.admin.required) parts.push("needs administrator rights");
  if (report.compatibility.length) parts.push(`${report.compatibility.length} PowerShell ${report.target_version} compatibility issue${report.compatibility.length === 1 ? "" : "s"}`);
  if (report.analyzer?.diagnostics?.length) parts.push(`${report.analyzer.diagnostics.length} PSScriptAnalyzer finding${report.analyzer.diagnostics.length === 1 ? "" : "s"}`);
  return `${parts.join("; ")}.`;
}

function readScriptInput({ path, text }) {
  const hasPath = typeof path === "string" && path.trim() !== "";
  const hasText = typeof text === "string" && text !== "";
  if (hasPath === hasText) throw new Error("check_script needs exactly one of path or text.");
  if (hasText) {
    if (text.length > MAX_SCRIPT_CHARS) throw new Error(`check_script text is larger than ${MAX_SCRIPT_CHARS} characters.`);
    return { text, source: "text" };
  }
  // Relative to the chat's folder, like every other file tool, and with the
  // same refusal: the report quotes the file's lines back to the model.
  const absolute = resolveAbsPath(path.trim());
  if (isPrivateConfigFile(absolute)) throw new Error("Wingman private configuration is not exposed to the model.");
  let stats;
  try { stats = statSync(absolute); } catch { throw new Error(`check_script: file not found: ${absolute}`); }
  if (!stats.isFile()) throw new Error(`check_script: not a file: ${absolute}`);
  if (stats.size > MAX_SCRIPT_FILE_BYTES) throw new Error(`check_script: file is larger than ${MAX_SCRIPT_FILE_BYTES} bytes.`);
  const file = readScriptText(absolute);
  if (!file.readable) throw new Error(`check_script: ${absolute} is not readable text (binary data or a damaged encoding), so it cannot be checked.`);
  return { text: file.text, source: absolute };
}

// The check_script result:
//   { ok, available, target_version, source, summary,
//     errors: [{ line, column, message, text }], compatibility: [{ line, issue, requires }],
//     commands: { cmdlets, functions, external_apps, scripts, unknown, dynamic }, aliases: [{ alias, command }],
//     modules: [{ name, source, version?, available }], risks: [{ category, label, reason }],
//     admin: { required, reasons }, dynamic: [{ kind, line, text }], invoked_scripts, types,
//     script_blocks: { count, maxDepth }, analyzer: { available, diagnostics?: [{ rule, severity, line, message }] } }
// ok is false when the script has syntax errors or compatibility issues for target_version.
// When the parser is unavailable: { ok: false, available: false, reason, risks (pattern rules only), summary }.
export async function checkScript(args = {}, { signal, cwd = workspaceDirectory(), workspace = cwd } = {}) {
  const target = args.target_version === undefined || args.target_version === null || args.target_version === "" ? "5.1" : String(args.target_version);
  if (!["5.1", "7"].includes(target)) throw new Error('check_script target_version must be "5.1" or "7".');
  const { text, source } = readScriptInput(args);
  const parsed = await parsePowerShell(text, { ...SCRIPT_REPORT_PARSE, signal });
  return scriptReport(parsed, { text, source, target, cwd, workspace });
}

// What checkScript's report needs from parsePowerShell; a caller that parses
// a script for its own reasons (change_plan) adds these options and builds
// the report from that one parse.
export const SCRIPT_REPORT_PARSE = Object.freeze({ timeoutMs: CHECK_TIMEOUT_MS, resolveTypes: true, analyzer: true });

// The check_script report of a script from its parse (above).
export function scriptReport(parsed, { text, source = "text", target = "5.1", cwd = workspaceDirectory(), workspace = cwd } = {}) {
  const regex = classifyCommand(text, { shell: "powershell", cwd, workspace }).findings;
  if (!parsed.available) {
    return { ok: false, available: false, reason: parsed.reason, target_version: target, source, risks: regex,
      summary: `PowerShell parser unavailable (${parsed.reason}); only the pattern-based risk check ran${regex.length ? `: ${regex.map((risk) => risk.label).join("; ")}` : " and found nothing risky"}.` };
  }
  const errors = parsed.errors.filter((error) => target === "5.1" || !error.ps7)
    .map(({ line, column, message, text: snippet }) => ({ line, column, message, text: snippet }));
  const report = {
    ok: false, available: true, target_version: target, source, errors,
    compatibility: compatibilityIssues(parsed, target),
    commands: groupCommands(parsed),
    aliases: unique(parsed.commands.filter((command) => command.alias).map((command) => `${command.name} -> ${command.resolved}`))
      .map((pair) => { const [alias, command] = pair.split(" -> "); return { alias, command }; }),
    modules: moduleReport(parsed),
    risks: mergeFindings(regex.slice(), classifyParsedCommands(parsed, { cwd, workspace }).findings),
    admin: adminRequirement(parsed),
    dynamic: parsed.dynamic.slice(0, MAX_LISTED).map(({ kind, line, text: snippet }) => ({ kind, line, text: snippet })),
    invoked_scripts: parsed.scripts.slice(0, MAX_LISTED),
    types: unique(parsed.types.map((type) => (type.member ? `[${type.name}]::${type.member}` : `[${type.name}]`))),
    script_blocks: parsed.scriptBlocks,
    analyzer: parsed.analyzer ?? { available: false },
    ...(parsed.truncated ? { truncated: true } : {}),
  };
  if (target === "7" && parsed.errors.some((error) => error.ps7)) {
    report.note = "Parsed with the Windows PowerShell 5.1 parser; PowerShell 7-only syntax was accepted but not fully validated.";
  }
  report.ok = report.errors.length === 0 && report.compatibility.length === 0;
  report.summary = summarize(report);
  return report;
}
