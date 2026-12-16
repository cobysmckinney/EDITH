// Feature module: remote host inventory, credentials, run_remote and
// per-host environment facts (cores in ../hosts.js, ../remote.js,
// ../credentials.js and ../host-facts.js).
//
// Credentials never pass through the model: host_credential_set opens the
// UI's secure prompt, and the answer goes straight to the DPAPI store in this
// (main) process. Tool results carry credential_ref names only.
import {
  readHosts, readInventory, getHost, addHost, updateHost, removeHost, normalizeHost, applyHostChanges, readFacts, saveObservedFacts, addHostNote, removeFacts,
  factsView, environmentIndexText, isStale, isLocalHostName, HOSTS_PATH, STALE_FACT_DAYS, TRANSPORTS, HOST_OS, AUTH_MODES, WINRM_ENDPOINTS, SSH_SHELLS,
} from "../hosts.js";
import { storeCredential, hasCredential, removeCredential } from "../credentials.js";
import { assessRemoteCommand, runRemote, chatWinRm, hostTest, connectScript, FANOUT_ASK_THRESHOLD, MAX_PARALLEL } from "../remote.js";
import { collectFacts, VOLATILE_FACTS } from "../host-facts.js";
import { writeOutputFile } from "../output-files.js";
import { recordDiagnostic } from "../diagnostics.js";
import { commonTarget } from "../tool-presentation.js";
import { toolDefinition } from "./tool-definition.js";
import { formatRiskLines, formatTargetLines } from "../ui-helpers.js";
import { DATA_DIR_LABEL } from "../data-dir.js";
import { checkRemoteCall, connectionLabel, desktopTarget, matchesScope, remoteSession, wrongTarget } from "../remote-approval.js";

// The chat's PSSession cache (shared with script_run host and remote changes).
const winrm = chatWinRm;

const HOST_FIELDS = {
  address: { type: "string", description: "DNS name or IP address." },
  transport: { type: "string", enum: TRANSPORTS, description: "winrm (Windows, default) or ssh." },
  os: { type: "string", enum: HOST_OS, description: "Default windows for winrm, linux for ssh." },
  port: { type: "integer", minimum: 1, maximum: 65535, description: "Default 5985 (5986 with use_ssl) or 22." },
  use_ssl: { type: "boolean", description: "WinRM over HTTPS." },
  auth: { type: "string", enum: AUTH_MODES, description: "default = the current Windows identity (Kerberos in a domain); credential = a stored credential (set with host_credential_set); key = SSH key." },
  credential_ref: { type: "string", description: "Name of a stored credential to share between hosts (default host-<name>)." },
  user: { type: "string", description: "SSH login name (ssh only)." },
  endpoint: { type: "string", enum: WINRM_ENDPOINTS, description: "WinRM only: the PowerShell remoting endpoint. auto (default) uses PowerShell 7 (PowerShell.7) and falls back to Windows PowerShell 5.1 (Microsoft.PowerShell) when the host has no PowerShell 7 endpoint." },
  shell: { type: "string", enum: SSH_SHELLS, description: "SSH to Windows only: the PowerShell the command runs in. auto (default) uses pwsh (PowerShell 7) and falls back to powershell (5.1) when pwsh is not installed." },
  tags: { type: "array", items: { type: "string" }, maxItems: 20, description: "Groups for run_remote, e.g. iis, dc, prod." },
  read_only: { type: "boolean", description: "Refuse any command that is not read-only on this host." },
  production: { type: "boolean", description: "Every run_remote on this host asks the user first." },
  notes: { type: "string", maxLength: 1000 },
};

const definition = toolDefinition;

const definitions = [
  definition("host_list", `List remote hosts in the inventory (${DATA_DIR_LABEL}/hosts.json) with transport, tags, read_only/production flags, whether a stored credential exists, and the age of their facts. Never shows secrets.`,
    { tag: { type: "string", description: "Only hosts with this tag." } }),
  definition("host_add", "Add a remote host to the inventory. Credentials are never passed here: for auth \"credential\" call host_credential_set afterwards, which asks the user in a secure prompt. While read_only or production hosts exist, an entry without that protection asks the user first.",
    { name: { type: "string", description: "Short lowercase name, e.g. web01." }, ...HOST_FIELDS }, ["name", "address"]),
  definition("host_update", "Change fields of an inventory host (pass only what changes). The name cannot change. Turning read_only or production off, or changing the address, port or account, always asks the user first: do it only when they asked for it.",
    { name: { type: "string" }, ...HOST_FIELDS,
      clear: { type: "array", items: { type: "string", enum: ["port", "credential_ref", "user", "notes", "os", "endpoint", "shell"] }, maxItems: 7, description: "Fields to reset to their defaults." } }, ["name"]),
  definition("host_remove", "Remove a host from the inventory, and its stored credential when no other host uses it.",
    { name: { type: "string" }, keep_facts: { type: "boolean", description: `Keep ${DATA_DIR_LABEL}/hosts/<name>/facts.json (default true).` } }, ["name"]),
  definition("host_test", "Test connectivity to an inventory host without changing anything: TCP port, WinRM (Test-WSMan) with its authentication and a session on the host's endpoint, or ssh (BatchMode, key auth) echo. Reports which PowerShell edition and version the host runs Wingman's commands in.",
    { name: { type: "string" } }, ["name"]),
  definition("open_remote_desktop", "Request a live RDP panel for a saved Windows host in the active desktop chat. The user confirms the computer and signs in with Windows Security (CAC supported). Never request a PIN or credentials. Only the user sees or controls the desktop. Use run_remote separately for commands.",
    { name: { type: "string", description: "Inventory host name." }, port: { type: "integer", minimum: 1, maximum: 65535, description: "RDP port (default 3389)." } }, ["name"]),
  definition("host_credential_set", "Ask the user for a WinRM host's user name and password in Wingman's secure prompt and store them encrypted for this Windows account (DPAPI). The password never appears in the chat or tool results. Never ask the user to type a password in chat.",
    { name: { type: "string" } }, ["name"]),
  definition("run_remote",
    `Run a command on inventory hosts and get a per-host result table (ok, exit code, had_errors, duration, output head/tail, error); the complete output of every host is saved at full_output_path. WinRM hosts run in the host's remoting endpoint (PowerShell 7 when it has one, else Windows PowerShell 5.1; each result names the endpoint and edition) through PSSessions cached in this chat's session (reused across calls, recreated when broken); ssh hosts run bash (Linux) or pwsh/powershell (Windows). Write PowerShell valid in both 5.1 and 7. The command is safety-checked like run_shell. Read-only hosts refuse anything not read-only; production hosts and more than ${FANOUT_ASK_THRESHOLD} hosts always ask the user.`,
    {
      hosts: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 500, description: "Host names and/or tag:<tag> entries." },
      command: { type: "string", description: "PowerShell (WinRM/Windows) or bash (Linux) command to run on each host." },
      timeout_ms: { type: "integer", minimum: 1, description: "Per host (default 60000, max 300000)." },
      parallel: { type: "integer", minimum: 1, maximum: MAX_PARALLEL, description: "Hosts at once (default 8)." },
    }, ["hosts", "command"]),
  definition("host_facts",
    `Environment facts for a host (OS, build, domain/role, Windows roles/features, IPs, uptime/last boot, CPU/RAM/disks, key software, local admins, PowerShell version, pending reboot, notable services), with provenance and recent changes. Returns stored facts unless refresh is true or none exist; facts older than ${STALE_FACT_DAYS} days are stale. Gathering is read-only.`,
    { host: { type: "string", description: "Inventory host name or localhost." }, refresh: { type: "boolean", description: "Gather now (read-only) and record changes." } }, ["host"]),
  definition("host_note", "Record a durable fact or quirk about a host (e.g. \"IIS app pools recycle at 02:00\", \"backup agent needs a restart after patching\"). Never secrets.",
    {
      host: { type: "string", description: "Inventory host name or localhost." },
      note: { type: "string", maxLength: 1000 },
      provenance: { type: "string", enum: ["user-explicit", "inferred"], description: "user-explicit when the user stated it; inferred otherwise (default)." },
    }, ["host", "note"]),
];

// run_remote: the target hosts (count first, production marked) lead, then
// any forced-approval reasons and risk findings, then the command.
function formatRemoteApproval(tool, color) {
  const args = tool?.args ?? {};
  const targets = tool?.targets;
  const lines = [];
  if (targets && Array.isArray(targets.hosts)) {
    lines.push(...formatTargetLines(targets, color));
  } else if (Array.isArray(args.hosts)) {
    lines.push(color.bold(`Targets: ${args.hosts.join(", ")}`));
  }
  lines.push(...formatRiskLines(tool?.risk, color), "", color.bold(`$ ${args.command ?? ""}`));
  if (args.timeout_ms) lines.push(color.dim(`  timeout per host: ${args.timeout_ms}ms`));
  if (args.parallel) lines.push(color.dim(`  parallel: ${args.parallel}`));
  return lines.join("\n");
}

// Host-only definition fields (src/features/index.js): run_remote's command
// and approval text, and the inventory changes subagents never make.
const DEFINITION_HOST_FIELDS = {
  run_remote: { shellCommand: "remote", formatApproval: formatRemoteApproval },
  ...Object.fromEntries(["host_add", "host_update", "host_remove", "open_remote_desktop", "host_credential_set", "host_note"].map((name) => [name, { subagents: false }])),
};
for (const entry of definitions) Object.assign(entry, DEFINITION_HOST_FIELDS[entry.function.name]);

const fail = (error) => ({ error: error.message ?? String(error) });

function hostSummary(host) {
  const record = readFacts(host.name);
  return {
    ...host,
    ...(host.auth === "credential" ? { credential_stored: hasCredential(host.credential_ref) } : {}),
    facts: record?.observed_at ? { observed_at: record.observed_at, stale: isStale(record), notes: record.notes?.length ?? 0 } : { observed_at: null, notes: record?.notes?.length ?? 0 },
  };
}

// Entries of hosts.json that failed validation, whatever the tag filter:
// they are not usable hosts, and the user has to correct them by hand.
function skippedHosts(skipped) {
  if (!skipped.length) return {};
  return {
    skipped: skipped.map(({ name, reason }) => ({ name, reason })),
    note: `${skipped.length} entr${skipped.length === 1 ? "y" : "ies"} in hosts.json could not be read and cannot be used until corrected there; nothing was removed. Tell the user.`,
  };
}

// Every entry a new host is compared with: an entry that cannot be read
// still protects its machine and still uses its stored credential.
function protectionInventory() {
  const { hosts, skipped } = readInventory();
  return [...hosts, ...skipped];
}

function hostList(args = {}) {
  try {
    const inventory = readInventory();
    let hosts = inventory.hosts;
    if (args.tag !== undefined) hosts = hosts.filter((host) => host.tags.includes(String(args.tag).toLowerCase()));
    return { path: HOSTS_PATH, count: hosts.length, hosts: hosts.map(hostSummary), ...skippedHosts(inventory.skipped) };
  } catch (error) { return fail(error); }
}

// ---------------------------------------------------------------------------
// Inventory changes that take protection away
//
// read_only and production decide what run_remote, script_run and remote
// changes may do on a host, so the model must not be able to drop them, or
// reach the same machine around them, without the user: such a host_update
// or host_add always asks (whatever CONFIRM_TOOLS or allow rules say) and is
// refused in an unattended run.

const PROTECTIONS = [["read_only", "read-only"], ["production", "production"]];
// Where Wingman connects and as which account.
const CONNECTION_FIELDS = ["address", "transport", "port", "use_ssl", "auth", "credential_ref", "user"];
const addressKey = (address) => String(address ?? "").toLowerCase().replace(/\.$/, "");
const connectionValue = (host, field) => (field === "address" ? addressKey(host.address) : host[field] ?? null);
const missingProtections = (host, other) => PROTECTIONS.filter(([flag]) => other[flag] && !host[flag]).map(([, label]) => label);
const listed = (names) => `${names.slice(0, 5).join(", ")}${names.length > 5 ? ` +${names.length - 5}` : ""}`;

// The changes a host_update call asks for (clear resets fields).
function updateChanges(args = {}) {
  const { name: _name, clear = [], ...changes } = args;
  for (const field of clear) changes[field] = null;
  return changes;
}

// Why a host_update from `before` to `after` needs the user, or [].
function hostUpdateReasons(before, after) {
  const reasons = missingProtections(after, before).map((label) => `removes the ${label} protection of ${before.name}`);
  const changed = CONNECTION_FIELDS.filter((field) => connectionValue(before, field) !== connectionValue(after, field));
  if (changed.length) reasons.push(`changes where Wingman connects for ${before.name}, or as which account (${changed.join(", ")})`);
  return reasons;
}

// Why adding `host` to `inventory` needs the user, or []. A new name for a
// protected machine would run commands there without its protection; an
// address written another way (an IP for a DNS name) cannot be recognised,
// so every less protected entry asks while protected hosts exist.
function hostAddReasons(host, inventory, { credentialStored = hasCredential } = {}) {
  const reasons = [];
  const weaker = inventory.filter((other) => missingProtections(host, other).length);
  const twins = weaker.filter((other) => addressKey(other.address) === addressKey(host.address));
  for (const twin of twins) reasons.push(`${host.name} has the address of ${twin.name} without its ${missingProtections(host, twin).join(" and ")} protection`);
  if (weaker.length && !twins.length) {
    reasons.push(`${host.address} may be another address of a protected host (${listed(weaker.map((other) => other.name))}), and ${host.name} would not have that protection`);
  }
  if (host.credential_ref && (inventory.some((other) => other.credential_ref === host.credential_ref) || credentialStored(host.credential_ref))) {
    reasons.push(`uses the stored credential ${host.credential_ref} for a new address`);
  }
  return reasons;
}

// The assessment for an inventory change with these reasons (null: none).
function protectionAssessment(tool, host, reasons, headless) {
  if (!reasons.length) return null;
  if (headless) {
    return { blocked: { error: `Not executed: this ${tool} ${reasons.join("; ")}. That always needs the user's approval, and this unattended run has no one to ask. `
      + "Do not work around it; tell the user so they can do it in an interactive Wingman chat.", not_executed: true } };
  }
  return { findings: [], policy: { reasons },
    targets: { count: 1, hosts: [{ name: host.name, transport: host.transport, production: host.production, read_only: host.read_only }], reasons } };
}

// Approval-time checks. An invalid call gets no assessment: its handler
// reports the problem and changes nothing. `hosts` replaces the inventory (tests).
function assessHostUpdate(args = {}, { headless = false, hosts } = {}) {
  try {
    const before = getHost(args.name, hosts ?? readHosts());
    if (!before) return null;
    return protectionAssessment("host_update", before, hostUpdateReasons(before, applyHostChanges(before, updateChanges(args))), headless);
  } catch { return null; }
}

function assessHostAdd(args = {}, { headless = false, hosts, credentialStored } = {}) {
  try {
    const host = normalizeHost(args);
    return protectionAssessment("host_add", host, hostAddReasons(host, hosts ?? protectionInventory(), { credentialStored }), headless);
  } catch { return null; }
}

// Removing a protected host asks like removing its protection does: a host
// added again under the same address would otherwise run without it.
function assessHostRemove(args = {}, { headless = false, hosts } = {}) {
  try {
    const host = getHost(args.name, hosts ?? readHosts());
    if (!host) return null;
    const lost = missingProtections({}, host);
    return protectionAssessment("host_remove", host, lost.map((label) => `removes ${host.name} and with it its ${label} protection`), headless);
  } catch { return null; }
}

function hostAdd(args = {}, { headless } = {}) {
  // Defense in depth: the dispatcher already assessed this call.
  const assessment = assessHostAdd(args, { headless: headless?.() === true });
  if (assessment?.blocked) return assessment.blocked;
  try {
    const host = addHost(args);
    return { action: "host_added", host: hostSummary(host), ...(host.auth === "credential" ? { next: "Call host_credential_set so the user can enter the credential in the secure prompt." } : {}) };
  } catch (error) { return fail(error); }
}

function hostUpdate(args = {}, { headless } = {}) {
  const assessment = assessHostUpdate(args, { headless: headless?.() === true });
  if (assessment?.blocked) return assessment.blocked;
  try {
    return { action: "host_updated", host: hostSummary(updateHost(args.name, updateChanges(args))) };
  } catch (error) { return fail(error); }
}

function hostRemove(args = {}, { headless } = {}) {
  const assessment = assessHostRemove(args, { headless: headless?.() === true });
  if (assessment?.blocked) return assessment.blocked;
  try {
    const host = removeHost(args.name);
    let credentialRemoved = false;
    if (host.credential_ref && !protectionInventory().some((other) => other.credential_ref === host.credential_ref)) credentialRemoved = removeCredential(host.credential_ref);
    // Reports what is on disk: a later host with the same name would
    // otherwise inherit this machine's facts and notes.
    let factsKept = true;
    if (args.keep_facts === false) {
      try { removeFacts(host.name); factsKept = false; } catch { /* still there; reported as kept */ }
    }
    return { action: "host_removed", name: host.name, credential_removed: credentialRemoved, facts_kept: factsKept };
  } catch (error) { return fail(error); }
}

async function hostTestTool(args = {}, { signal } = {}) {
  const host = getHost(args.name);
  if (!host) return { error: `No host named ${args.name}. Use host_list.` };
  try { return await hostTest(host, { signal }); } catch (error) { return fail(error); }
}

async function openRemoteDesktop(args = {}, { ui, signal, headless, subagent, chatId, prompt, state, taskId } = {}) {
  const refused = error => ({ error, not_executed: true });
  if (!chatId || subagent || headless?.() || signal?.aborted || !ui?.requestRemoteDesktop || !prompt) {
    return refused("Remote Desktop requires an interactive Windows chat.");
  }
  const host = getHost(args.name);
  if (host?.os !== "windows") return refused("Choose a saved Windows host from host_list.");
  if (!matchesScope(state?.scope, [host])) return wrongTarget().blocked;
  const target = desktopTarget(host);
  const port = args.port ?? 3389;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return refused("Invalid RDP port.");
  const status = await prompt(() => ui.requestRemoteDesktop(chatId, host.address, port, signal), { signal });
  if (status === "busy") return refused("Another desktop is already open. The user can disconnect it in the RDP panel.");
  if (status === "unavailable") return refused("Bring this chat to the front to request Remote Desktop.");
  if (status !== "signed-in") return { error: "Remote Desktop did not confirm sign-in. No commands were sent." };
  if (state && taskId && !signal?.aborted) state.scope = { taskId, target };
  return { host: host.name, signed_in: true, control: "user", commands: "run_remote uses its own connection and permissions." };
}

async function hostCredentialSet(args = {}, { signal, ui, headless, prompt = (show) => show() } = {}) {
  const host = getHost(args.name);
  if (!host) return { error: `No host named ${args.name}. Add it with host_add first.` };
  if (host.transport !== "winrm") return { error: "SSH hosts use key authentication; Wingman never stores SSH passwords. Set up a key with ssh-keygen and the host's authorized_keys." };
  if (headless?.() || typeof ui?.requestCredential !== "function") return { error: "No one is available to enter a credential (unattended run). Ask the user to run host_credential_set in an interactive Wingman session.", not_executed: true };
  const ref = host.credential_ref ?? `host-${host.name.replace(/_/g, "-")}`.slice(0, 64);
  // In the chat's prompt queue, with the request's deadline held meanwhile.
  const answer = await prompt(() => ui.requestCredential({ host: host.name, address: host.address, signal }), { signal });
  if (!answer) return { error: "The credential prompt was cancelled; nothing was stored.", not_executed: true };
  const stored = await storeCredential(ref, answer);
  recordDiagnostic("credential_store", { outcome: stored.error ? "failed" : "stored" });
  if (stored.error) return { error: stored.error };
  if (host.auth !== "credential" || host.credential_ref !== ref) updateHost(host.name, { auth: "credential", credential_ref: ref });
  return { action: "credential_stored", host: host.name, credential_ref: ref,
    note: "Stored encrypted for this Windows account (DPAPI). The user name and password are not available to you; run_remote and host_test load it by name." };
}

async function runRemoteTool(args = {}, { signal, featureStates, headless, onOutput, state } = {}) {
  // Defense in depth: the dispatcher already assessed this call; refusals
  // (read-only hosts, unattended non-read-only commands) are re-checked here.
  const assessment = await checkRemoteCall(args, args.hosts, assessRemoteCommand,
    { headless: headless?.() === true, signal }, { executing: true, scope: state?.scope });
  if (assessment.blocked) return assessment.blocked;
  return runRemote(args, { hosts: assessment.hosts, signal, state: featureStates?.["shell-session"], winrm, writeOutput: writeOutputFile, onOutput });
}

// A task drafted from a desktop is for one computer. A stale draft cannot
// change its own inventory or switch to a different remote tool or host.
function guardDesktopTask(tool, state) {
  if (!state?.scope) return;
  const { name, args = {} } = tool;
  if (name === "run_remote" || name === "host_list") return;
  if (["host_test", "host_facts", "open_remote_desktop"].includes(name)) {
    const host = getHost(name === "host_facts" ? args.host : args.name);
    if (host && matchesScope(state.scope, [host])) return;
  } else if (!name.startsWith("host_") && !name.startsWith("change_") && !name.startsWith("health_") &&
      !["script_run", "event_log_query", "run_shell", "run_shell_elevated"].includes(name)) return;
  return { refuse: wrongTarget().blocked };
}

// The local machine or an inventory host for facts and notes.
function factsTarget(name) {
  if (typeof name !== "string" || !name.trim()) throw new Error("host is required.");
  if (isLocalHostName(name)) return { name: "localhost", local: true };
  const host = getHost(name);
  if (!host) throw new Error(`No host named ${name}. Use host_list, or localhost for this machine.`);
  return { name: host.name, host };
}

// A host whose facts cannot be gathered (SSH for now): what is stored for
// it, which is the notes host_note saved (#654), or the reason alone.
function ungatheredFacts(host, stored) {
  if (!stored) return { error: "Fact gathering supports WinRM (Windows) hosts for now; use run_remote for Linux hosts and record findings with host_note." };
  return { ...factsView(stored), source: "stored",
    note: `Facts cannot be gathered over ${host.transport} for now (WinRM hosts only), so this is what is stored: the notes saved with host_note. Use run_remote to look at the host.` };
}

async function hostFacts(args = {}, { signal } = {}) {
  let target;
  try { target = factsTarget(args.host); } catch (error) { return fail(error); }
  const stored = readFacts(target.name);
  if (args.refresh !== true && stored?.observed_at) {
    const view = factsView(stored);
    return { ...view, source: "stored", ...(view.stale ? { note: `These facts are older than ${STALE_FACT_DAYS} days; call host_facts with refresh: true before relying on them.` } : {}) };
  }
  if (target.host && target.host.transport !== "winrm") return ungatheredFacts(target.host, stored);
  let remote;
  try { remote = target.host ? { name: target.host.name, connect: connectScript(target.host) } : undefined; } catch (error) { return fail(error); }
  const collected = await collectFacts({ remote, signal });
  if (collected.error) return { error: `Could not gather facts from ${target.name}: ${collected.error}`, ...(stored ? { stored: factsView(stored) } : {}) };
  const { record, changes, first, notRefreshed } = saveObservedFacts(target.name, collected.facts, { ignore: VOLATILE_FACTS });
  return {
    ...factsView(record), source: "observed", first_observation: first,
    changes_since_last: first ? null : changes,
    ...(collected.errors.length ? { collection_errors: collected.errors } : {}),
    ...(collected.roles_unavailable ? { roles_unavailable: collected.roles_unavailable } : {}),
    ...(notRefreshed.length ? { not_refreshed: notRefreshed, note: "The facts in not_refreshed could not be read this time and keep their earlier values; each fact's observed_at says when it was last seen." } : {}),
  };
}

function hostNote(args = {}) {
  try {
    const target = factsTarget(args.host);
    const { record } = addHostNote(target.name, { note: args.note, provenance: args.provenance ?? "inferred" });
    return { action: "host_note_saved", host: target.name, notes: record.notes.length };
  } catch (error) { return fail(error); }
}

function environmentContext() {
  const index = environmentIndexText();
  // The hosts tool group may be unloaded, so the key instruction travels with
  // the inventory itself whenever there are hosts.
  return { title: "Environment", text: index ? `Remote hosts in the inventory (details: host_list, host_facts):\n${index}\n` +
    "Check host_facts before investigating a host and refresh it when stale; use run_remote, not ad-hoc " +
    "Invoke-Command (load_tools hosts)." : "" };
}

export default {
  name: "remote-hosts",
  present: {
    ...Object.fromEntries(Object.entries({
      host_list: "Listing hosts", host_add: "Adding host", host_update: "Updating host", host_remove: "Removing host",
      open_remote_desktop: "Opening Remote Desktop",
      host_test: "Testing host", host_credential_set: "Storing credential", host_facts: "Checking host facts", host_note: "Noting host fact",
    }).map(([tool, label]) => [tool, { label, target: (args) => commonTarget(args) || args.name || args.host }])),
    run_remote: { label: "Running on hosts", target: (args) => commonTarget(args) || (Array.isArray(args.hosts) ? args.hosts.join(", ") : "") },
  },
  platforms: ["win32"],
  group: {
    id: "hosts",
    title: "Remote hosts and host facts",
    summary: "Load to work on inventory hosts listed in ENVIRONMENT or to add hosts: run_remote (not ad-hoc Invoke-Command), " +
      "RDP with CAC, host facts/notes, host tests, secure credential prompts (never ask for passwords in chat).",
  },
  actions: {
    remoteDesktopHosts: () => readHosts().filter(host => host.os === "windows")
      .map(host => ({ name: host.name, address: host.address, transport: host.transport, read_only: host.read_only,
        production: host.production, connection: connectionLabel(host), target: desktopTarget(host) })),
  },
  session: remoteSession,
  requiredGroups: state => state?.scope ? ["hosts"] : [],
  dispatch: {
    prepare: (tool, { state }) => guardDesktopTask(tool, state),
    beforeRun: (tool, claim, { state }) => guardDesktopTask(tool, state),
  },
  definitions,
  readOnly: ["host_list", "host_test", "host_facts"],
  handlers: {
    host_list: hostList,
    host_add: hostAdd,
    host_update: hostUpdate,
    host_remove: hostRemove,
    host_test: hostTestTool,
    open_remote_desktop: openRemoteDesktop,
    host_credential_set: hostCredentialSet,
    run_remote: runRemoteTool,
    host_facts: hostFacts,
    host_note: hostNote,
  },
  assess: {
    run_remote: (args, options = {}) => checkRemoteCall(args, args.hosts, assessRemoteCommand, options,
      { scope: options.featureStates?.["remote-hosts"]?.scope }),
    host_update: assessHostUpdate, host_add: assessHostAdd, host_remove: assessHostRemove,
  },
  context: environmentContext,
  guidance: "Remote hosts: the ENVIRONMENT section lists inventory hosts (host_list for details). Check host_facts before investigating a host and refresh it when stale instead of rediscovering the environment; record durable quirks with host_note. Use run_remote for commands on inventory hosts (not ad-hoc Invoke-Command in run_shell); health_check_run and event_log_query take host too. Never ask for passwords in chat: host_credential_set opens a secure prompt.",
};
