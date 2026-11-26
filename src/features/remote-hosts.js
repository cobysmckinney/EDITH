// Feature module: remote host inventory, credentials, run_remote and
// per-host environment facts (cores in ../hosts.js, ../remote.js,
// ../credentials.js and ../host-facts.js).
//
// Credentials never pass through the model: host_credential_set opens the
// UI's secure prompt, and the answer goes straight to the DPAPI store in this
// (main) process. Tool results carry credential_ref names only.
import {
  readHosts, getHost, addHost, updateHost, removeHost, resolveTargets, readFacts, saveObservedFacts, addHostNote, removeFacts,
  factsView, environmentIndexText, isStale, isLocalHostName, HOSTS_PATH, STALE_FACT_DAYS, TRANSPORTS, HOST_OS, AUTH_MODES,
} from "../hosts.js";
import { storeCredential, hasCredential, removeCredential } from "../credentials.js";
import { assessRemoteCommand, runRemote, chatWinRm, hostTest, connectScript, FANOUT_ASK_THRESHOLD, MAX_PARALLEL } from "../remote.js";
import { collectFacts, VOLATILE_FACTS } from "../host-facts.js";
import { writeOutputFile } from "../output-files.js";
import { recordDiagnostic } from "../diagnostics.js";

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
  tags: { type: "array", items: { type: "string" }, maxItems: 20, description: "Groups for run_remote, e.g. iis, dc, prod." },
  read_only: { type: "boolean", description: "Refuse any command that is not read-only on this host." },
  production: { type: "boolean", description: "Every run_remote on this host asks the user first." },
  notes: { type: "string", maxLength: 1000 },
};

function definition(name, description, properties = {}, required = []) {
  return { type: "function", function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } } };
}

const HOST_PARAM = { type: "string", description: "Inventory host name, tag:<tag>, or localhost." };

const definitions = [
  definition("host_list", "List remote hosts in the inventory (~/.edith/hosts.json) with transport, tags, read_only/production flags, whether a stored credential exists, and the age of their facts. Never shows secrets.",
    { tag: { type: "string", description: "Only hosts with this tag." } }),
  definition("host_add", "Add a remote host to the inventory. Credentials are never passed here: for auth \"credential\" call host_credential_set afterwards, which asks the user in a secure prompt.",
    { name: { type: "string", description: "Short lowercase name, e.g. web01." }, ...HOST_FIELDS }, ["name", "address"]),
  definition("host_update", "Change fields of an inventory host (pass only what changes). The name cannot change.",
    { name: { type: "string" }, ...HOST_FIELDS,
      clear: { type: "array", items: { type: "string", enum: ["port", "credential_ref", "user", "notes", "os"] }, maxItems: 5, description: "Fields to reset to their defaults." } }, ["name"]),
  definition("host_remove", "Remove a host from the inventory, and its stored credential when no other host uses it.",
    { name: { type: "string" }, keep_facts: { type: "boolean", description: "Keep ~/.edith/hosts/<name>/facts.json (default true)." } }, ["name"]),
  definition("host_test", "Test connectivity to an inventory host without changing anything: TCP port, WinRM (Test-WSMan) with its authentication, or ssh (BatchMode, key auth) echo.",
    { name: { type: "string" } }, ["name"]),
  definition("host_credential_set", "Ask the user for a WinRM host's user name and password in EDITH's secure prompt and store them encrypted for this Windows account (DPAPI). The password never appears in the chat or tool results. Never ask the user to type a password in chat.",
    { name: { type: "string" } }, ["name"]),
  definition("run_remote",
    `Run a command on inventory hosts and get a per-host result table (ok, exit code, had_errors, duration, output head/tail, error); the complete output of every host is saved at full_output_path. WinRM hosts run Windows PowerShell 5.1 through PSSessions cached in this chat's session (reused across calls, recreated when broken); ssh hosts run bash (Linux) or PowerShell (Windows). The command is safety-checked like run_shell. Read-only hosts refuse anything not read-only; production hosts and more than ${FANOUT_ASK_THRESHOLD} hosts always ask the user.`,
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

const fail = (error) => ({ error: error.message ?? String(error) });

function hostSummary(host) {
  const record = readFacts(host.name);
  return {
    ...host,
    ...(host.auth === "credential" ? { credential_stored: hasCredential(host.credential_ref) } : {}),
    facts: record?.observed_at ? { observed_at: record.observed_at, stale: isStale(record), notes: record.notes?.length ?? 0 } : { observed_at: null, notes: record?.notes?.length ?? 0 },
  };
}

function hostList(args = {}) {
  try {
    let hosts = readHosts();
    if (args.tag !== undefined) hosts = hosts.filter((host) => host.tags.includes(String(args.tag).toLowerCase()));
    return { path: HOSTS_PATH, count: hosts.length, hosts: hosts.map(hostSummary) };
  } catch (error) { return fail(error); }
}

function hostAdd(args = {}) {
  try {
    const host = addHost(args);
    return { action: "host_added", host: hostSummary(host), ...(host.auth === "credential" ? { next: "Call host_credential_set so the user can enter the credential in the secure prompt." } : {}) };
  } catch (error) { return fail(error); }
}

function hostUpdate(args = {}) {
  try {
    const { name, clear = [], ...changes } = args;
    for (const field of clear) changes[field] = null;
    return { action: "host_updated", host: hostSummary(updateHost(name, changes)) };
  } catch (error) { return fail(error); }
}

function hostRemove(args = {}) {
  try {
    const host = removeHost(args.name);
    let credentialRemoved = false;
    if (host.credential_ref && !readHosts().some((other) => other.credential_ref === host.credential_ref)) credentialRemoved = removeCredential(host.credential_ref);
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

async function hostCredentialSet(args = {}, { signal, ui, headless } = {}) {
  const host = getHost(args.name);
  if (!host) return { error: `No host named ${args.name}. Add it with host_add first.` };
  if (host.transport !== "winrm") return { error: "SSH hosts use key authentication; EDITH never stores SSH passwords. Set up a key with ssh-keygen and the host's authorized_keys." };
  if (headless?.() || typeof ui?.requestCredential !== "function") return { error: "No one is available to enter a credential (unattended run). Ask the user to run host_credential_set in an interactive EDITH session.", not_executed: true };
  const ref = host.credential_ref ?? `host-${host.name.replace(/_/g, "-")}`.slice(0, 64);
  const answer = await ui.requestCredential({ host: host.name, address: host.address, signal });
  if (!answer) return { error: "The credential prompt was cancelled; nothing was stored.", not_executed: true };
  const stored = await storeCredential(ref, answer);
  recordDiagnostic("credential_store", { outcome: stored.error ? "failed" : "stored" });
  if (stored.error) return { error: stored.error };
  if (host.auth !== "credential" || host.credential_ref !== ref) updateHost(host.name, { auth: "credential", credential_ref: ref });
  return { action: "credential_stored", host: host.name, credential_ref: ref,
    note: "Stored encrypted for this Windows account (DPAPI). The user name and password are not available to you; run_remote and host_test load it by name." };
}

async function runRemoteTool(args = {}, { signal, featureStates, headless, onOutput } = {}) {
  // Defense in depth: the dispatcher already assessed this call; refusals
  // (read-only hosts, unattended non-read-only commands) are re-checked here.
  const assessment = await assessRemoteCommand(args, { headless: headless?.() === true, signal });
  if (assessment.blocked) return assessment.blocked;
  return runRemote(args, { signal, state: featureStates?.["shell-session"], winrm, writeOutput: writeOutputFile, onOutput });
}

// The local machine or an inventory host for facts and notes.
function factsTarget(name) {
  if (typeof name !== "string" || !name.trim()) throw new Error("host is required.");
  if (isLocalHostName(name)) return { name: "localhost", local: true };
  const host = getHost(name);
  if (!host) throw new Error(`No host named ${name}. Use host_list, or localhost for this machine.`);
  return { name: host.name, host };
}

async function hostFacts(args = {}, { signal } = {}) {
  let target;
  try { target = factsTarget(args.host); } catch (error) { return fail(error); }
  const stored = readFacts(target.name);
  if (args.refresh !== true && stored?.observed_at) {
    const view = factsView(stored);
    return { ...view, source: "stored", ...(view.stale ? { note: `These facts are older than ${STALE_FACT_DAYS} days; call host_facts with refresh: true before relying on them.` } : {}) };
  }
  if (target.host && target.host.transport !== "winrm") return { error: "Fact gathering supports WinRM (Windows) hosts for now; use run_remote for Linux hosts and record findings with host_note." };
  let remote;
  try { remote = target.host ? { name: target.host.name, connect: connectScript(target.host) } : undefined; } catch (error) { return fail(error); }
  const collected = await collectFacts({ remote, signal });
  if (collected.error) return { error: `Could not gather facts from ${target.name}: ${collected.error}`, ...(stored ? { stored: factsView(stored) } : {}) };
  const { record, changes, first, notRefreshed } = saveObservedFacts(target.name, collected.facts, { ignore: VOLATILE_FACTS });
  return {
    ...factsView(record), source: "observed", first_observation: first,
    changes_since_last: first ? null : changes,
    ...(collected.errors.length ? { collection_errors: collected.errors } : {}),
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
  platforms: ["win32"],
  group: {
    id: "hosts",
    title: "Remote hosts and host facts",
    summary: "Load to work on inventory hosts listed in ENVIRONMENT or to add hosts: run_remote (not ad-hoc Invoke-Command), " +
      "host facts/notes, host tests, secure credential prompts (never ask for passwords in chat).",
  },
  definitions,
  readOnly: ["host_list", "host_test", "host_facts"],
  handlers: {
    host_list: hostList,
    host_add: hostAdd,
    host_update: hostUpdate,
    host_remove: hostRemove,
    host_test: hostTestTool,
    host_credential_set: hostCredentialSet,
    run_remote: runRemoteTool,
    host_facts: hostFacts,
    host_note: hostNote,
  },
  assess: { run_remote: (args, options) => assessRemoteCommand(args, options) },
  context: environmentContext,
  guidance: "Remote hosts: the ENVIRONMENT section lists inventory hosts (host_list for details). Check host_facts before investigating a host and refresh it when stale instead of rediscovering the environment; record durable quirks with host_note. Use run_remote for commands on inventory hosts (not ad-hoc Invoke-Command in run_shell); health_check_run and event_log_query take host too. Never ask for passwords in chat: host_credential_set opens a secure prompt.",
};
