// Remote host inventory (~/.edith/hosts.json) and per-host environment facts
// (~/.edith/hosts/<name>/facts.json). No secrets live here: a host names its
// credential by credential_ref only; the DPAPI-protected credential file is
// handled by credentials.js in the main process.
import { existsSync } from "node:fs";
import { removeTreeSync } from "./core/remove-tree.js";
import { join } from "node:path";
import { hostname } from "node:os";
import { CONFIG_DIR } from "./constants.js";
import { defineStore } from "./core/store.js";
import { isRecord } from "./is-record.js";

export const HOSTS_PATH = join(CONFIG_DIR, "hosts.json");
export const HOST_FACTS_DIR = join(CONFIG_DIR, "hosts");
export const TRANSPORTS = ["winrm", "ssh"];
export const HOST_OS = ["windows", "linux"];
export const AUTH_MODES = ["default", "credential", "key"];
// The PowerShell a host runs. WinRM: the remoting endpoint (session
// configuration); "auto" tries PowerShell 7's "PowerShell.7" and falls back
// to Windows PowerShell 5.1's "Microsoft.PowerShell" when the host has no
// such endpoint. SSH to Windows: the program the command runs in; "auto"
// tries pwsh and falls back to powershell when pwsh is not installed. Only a
// choice other than "auto" is stored.
export const WINRM_ENDPOINTS = ["auto", "PowerShell.7", "Microsoft.PowerShell"];
export const SSH_SHELLS = ["auto", "pwsh", "powershell"];
const MAX_HOSTS = 500;
export const STALE_FACT_DAYS = 7;
export const MAX_ENVIRONMENT_INDEX_CHARS = 4_000;
const MAX_TAGS = 20;
const MAX_NOTES_CHARS = 1_000;
const MAX_FACT_HISTORY = 50;
const MAX_HOST_NOTES = 100;
const MAX_NOTE_CHARS = 1_000;

export const HOST_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
export const CREDENTIAL_REF_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TAG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
// DNS names (letters, digits, dots, dashes, optional trailing dot), IPv4 and
// bare IPv6. Never starts with "-", so it can't be read as an ssh option.
const DNS_PATTERN = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}))*\.?$/;
const IPV6_PATTERN = /^[0-9A-Fa-f:]{2,39}$/;
const SSH_USER_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
const FIELDS = new Set(["name", "address", "transport", "os", "port", "use_ssl", "auth", "credential_ref", "user", "tags", "read_only", "production", "notes", "endpoint", "shell"]);

export function isValidAddress(value) {
  return typeof value === "string" && (DNS_PATTERN.test(value) || (value.includes(":") && IPV6_PATTERN.test(value)));
}

function fail(message) { throw new Error(message); }

// One of `choices` (matched without regard to case, stored as listed), or
// "auto" when the field is not given.
function choice(value, choices, field) {
  if (value === undefined || value === null || value === "") return "auto";
  const found = typeof value === "string" ? choices.find((entry) => entry.toLowerCase() === value.trim().toLowerCase()) : undefined;
  if (!found) fail(`${field} must be one of ${choices.join(", ")}.`);
  return found;
}

// Validates and normalizes one host record. Throws with a model-facing message.
export function normalizeHost(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("A host must be an object.");
  const unknown = Object.keys(input).filter((key) => !FIELDS.has(key));
  if (unknown.length) fail(`Unknown host field(s): ${unknown.join(", ")}.`);
  const name = typeof input.name === "string" ? input.name.trim().toLowerCase() : "";
  if (!HOST_NAME_PATTERN.test(name)) fail("name must be 1-63 lowercase letters, digits, '-' or '_' (e.g. web01).");
  if (name === "localhost") fail('"localhost" is reserved for this machine; use another name.');
  const address = typeof input.address === "string" ? input.address.trim() : "";
  if (!isValidAddress(address)) fail("address must be a DNS name or IP address (no spaces, user@, ports or URLs).");
  const transport = input.transport ?? "winrm";
  if (!TRANSPORTS.includes(transport)) fail(`transport must be one of ${TRANSPORTS.join(", ")}.`);
  const os = input.os ?? (transport === "winrm" ? "windows" : "linux");
  if (!HOST_OS.includes(os)) fail(`os must be one of ${HOST_OS.join(", ")}.`);
  if (transport === "winrm" && os !== "windows") fail("WinRM hosts must be Windows.");
  let port;
  if (input.port !== undefined && input.port !== null) {
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) fail("port must be an integer 1-65535.");
    port = input.port;
  }
  const useSsl = input.use_ssl === undefined ? false : input.use_ssl;
  if (typeof useSsl !== "boolean") fail("use_ssl must be true or false.");
  if (useSsl && transport !== "winrm") fail("use_ssl applies to WinRM hosts only.");
  const auth = input.auth ?? (transport === "ssh" ? "key" : "default");
  if (!AUTH_MODES.includes(auth)) fail(`auth must be one of ${AUTH_MODES.join(", ")}.`);
  if (transport === "ssh" && auth !== "key") fail('SSH hosts use key authentication (auth: "key"); Wingman never stores SSH passwords.');
  if (transport === "winrm" && auth === "key") fail('WinRM hosts use auth "default" (current Windows identity) or "credential".');
  let credentialRef;
  if (input.credential_ref !== undefined && input.credential_ref !== null && input.credential_ref !== "") {
    if (typeof input.credential_ref !== "string" || !CREDENTIAL_REF_PATTERN.test(input.credential_ref)) fail("credential_ref must be lowercase letters, digits and dashes (1-64).");
    if (transport !== "winrm") fail("credential_ref applies to WinRM hosts only.");
    credentialRef = input.credential_ref;
  }
  if (auth === "credential" && !credentialRef) credentialRef = `host-${name.replace(/_/g, "-")}`.slice(0, 64);
  let user;
  if (input.user !== undefined && input.user !== null && input.user !== "") {
    if (transport !== "ssh") fail("user applies to SSH hosts only (WinRM credentials are set with host_credential_set).");
    if (typeof input.user !== "string" || !SSH_USER_PATTERN.test(input.user)) fail("user must be a plain account name (letters, digits, . _ -).");
    user = input.user;
  }
  const tags = input.tags === undefined ? [] : input.tags;
  if (!Array.isArray(tags) || tags.length > MAX_TAGS || tags.some((tag) => typeof tag !== "string" || !TAG_PATTERN.test(tag.trim().toLowerCase()))) {
    fail(`tags must be at most ${MAX_TAGS} short lowercase words (letters, digits, '-', '_').`);
  }
  for (const flag of ["read_only", "production"]) {
    if (input[flag] !== undefined && typeof input[flag] !== "boolean") fail(`${flag} must be true or false.`);
  }
  const notes = input.notes === undefined || input.notes === null ? "" : input.notes;
  if (typeof notes !== "string" || notes.length > MAX_NOTES_CHARS) fail(`notes must be text up to ${MAX_NOTES_CHARS} characters.`);
  const endpoint = choice(input.endpoint, WINRM_ENDPOINTS, "endpoint");
  if (endpoint !== "auto" && transport !== "winrm") fail("endpoint applies to WinRM hosts only.");
  const shell = choice(input.shell, SSH_SHELLS, "shell");
  if (shell !== "auto" && !(transport === "ssh" && os === "windows")) fail("shell applies to SSH hosts running Windows only.");
  return {
    name, address, transport, os, ...(port ? { port } : {}), ...(transport === "winrm" ? { use_ssl: useSsl } : {}), auth,
    ...(credentialRef ? { credential_ref: credentialRef } : {}), ...(user ? { user } : {}),
    ...(endpoint !== "auto" ? { endpoint } : {}), ...(shell !== "auto" ? { shell } : {}),
    tags: [...new Set(tags.map((tag) => tag.trim().toLowerCase()))],
    read_only: input.read_only === true, production: input.production === true, notes: notes.trim(),
  };
}

// One stored entry: the host it describes, or why it cannot be read.
function readEntry(raw, index) {
  if (index >= MAX_HOSTS) return { raw, reason: `The inventory holds more than ${MAX_HOSTS} hosts.` };
  try { return { raw, host: normalizeHost(raw) }; }
  catch (error) { return { raw, reason: error.message }; }
}

// hosts.json: { "hosts": [...] }. A file that is not that is damaged
// (src/core/store.js): set aside and restored from its last good copy.
function parseInventory(text) {
  const data = JSON.parse(text);
  if (!isRecord(data) || (data.hosts !== undefined && !Array.isArray(data.hosts))) throw new Error("Not a host inventory.");
  return data;
}

const inventoryStore = (path) => defineStore({ name: "hosts", path, parse: parseInventory, empty: () => ({ hosts: [] }) });
const entriesOf = (data) => (Array.isArray(data.hosts) ? data.hosts : []).map(readEntry);

// Every entry of hosts.json in file order, readable or not.
function readEntries(path) {
  return entriesOf(inventoryStore(path).read());
}

// Changes the entries under the file's lock, so two Wingman processes cannot
// undo each other's change; the file's other fields are kept. change(entries)
// returns the new entries.
function changeEntries(path, change) {
  inventoryStore(path).update((data) => ({ ...data, hosts: change(entriesOf(data)).map((entry) => entry.host ?? entry.raw) }));
}

const storedText = (value) => (typeof value === "string" ? value.trim().slice(0, 253) : "");
const entryName = (raw) => storedText(raw?.name).toLowerCase();

// What can be said of an entry that failed validation: its name, why, and
// the fields the protection checks compare. Never used as a host record.
function skippedEntry({ raw, reason }, index) {
  return {
    name: entryName(raw) || `entry ${index + 1}`, reason: reason.slice(0, 300), address: storedText(raw?.address),
    read_only: Boolean(raw?.read_only), production: Boolean(raw?.production),
    ...(storedText(raw?.credential_ref) ? { credential_ref: storedText(raw.credential_ref) } : {}),
  };
}

// The inventory: `hosts` are the valid records; `skipped` lists the entries
// that failed validation (a field of a newer build, a hand edit). Those stay
// in the file: a write replaces only the entry it touches (#652).
export function readInventory(path = HOSTS_PATH) {
  const entries = readEntries(path);
  return {
    hosts: entries.flatMap((entry) => (entry.host ? [entry.host] : [])),
    skipped: entries.flatMap((entry, index) => (entry.host ? [] : [skippedEntry(entry, index)])),
  };
}

export function readHosts(path = HOSTS_PATH) {
  return readInventory(path).hosts;
}

const hostKey = (name) => String(name ?? "").trim().toLowerCase();
const indexOfHost = (entries, key) => entries.findIndex((entry) => entry.host?.name === key);

// Refuses to act on a name whose stored entry cannot be read: adding it
// again would shadow that entry and whatever protection it carries.
function refuseUnreadable(entries, key, path) {
  const entry = entries.find((candidate) => !candidate.host && entryName(candidate.raw) === key);
  if (entry) fail(`${key} is in hosts.json but its entry cannot be read (${entry.reason.slice(0, 300)}) It is kept as it is; correct it in ${path} first.`);
}

export function getHost(name, hosts = readHosts()) {
  return hosts.find((host) => host.name === hostKey(name)) ?? null;
}

export function addHost(input, path = HOSTS_PATH) {
  const host = normalizeHost(input);
  changeEntries(path, (entries) => {
    if (indexOfHost(entries, host.name) >= 0) fail(`A host named ${host.name} already exists; use host_update.`);
    refuseUnreadable(entries, host.name, path);
    if (entries.length >= MAX_HOSTS) fail(`The inventory is full (${MAX_HOSTS} hosts).`);
    return [...entries, { host }];
  });
  return host;
}

// The record `changes` would make of `host` (null resets a field), validated.
// Nothing is written: host_update's approval check looks at this first.
export function applyHostChanges(host, changes = {}) {
  const merged = { ...host, ...changes };
  for (const [key, value] of Object.entries(changes)) if (value === null) delete merged[key];
  // Switching transport resets fields that only applied to the old one.
  if (changes.transport && changes.transport !== host.transport) {
    for (const key of ["auth", "use_ssl", "credential_ref", "user", "os", "endpoint", "shell"]) if (!(key in changes)) delete merged[key];
  }
  // A shell choice belongs to SSH hosts running Windows.
  if (changes.os && changes.os !== host.os && !("shell" in changes)) delete merged.shell;
  return normalizeHost(merged);
}

// Applies `changes` (any host field except name) to an existing host.
export function updateHost(name, changes = {}, path = HOSTS_PATH) {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) fail("changes must be an object.");
  if ("name" in changes) fail("A host cannot be renamed; remove it and add it again.");
  let host;
  changeEntries(path, (entries) => {
    const index = indexOfHost(entries, hostKey(name));
    if (index < 0) {
      refuseUnreadable(entries, hostKey(name), path);
      fail(`No host named ${name}. Use host_list to see the inventory.`);
    }
    host = applyHostChanges(entries[index].host, changes);
    return entries.map((entry, at) => (at === index ? { host } : entry));
  });
  return host;
}

export function removeHost(name, path = HOSTS_PATH) {
  let removed;
  changeEntries(path, (entries) => {
    const index = indexOfHost(entries, hostKey(name));
    if (index < 0) {
      refuseUnreadable(entries, hostKey(name), path);
      fail(`No host named ${name}.`);
    }
    removed = entries[index].host;
    return entries.filter((_, at) => at !== index);
  });
  return removed;
}

// Expands ["web01", "tag:iis"] into distinct host records, in order.
// Throws listing every unknown name or empty tag.
export function resolveTargets(targets, hosts = readHosts()) {
  const list = typeof targets === "string" ? [targets] : targets;
  if (!Array.isArray(list) || !list.length || list.length > MAX_HOSTS) fail("hosts must list host names or tag:<tag> entries.");
  const resolved = [];
  const seen = new Set();
  const problems = [];
  for (const raw of list) {
    if (typeof raw !== "string" || !raw.trim()) { problems.push("empty entry"); continue; }
    const entry = raw.trim().toLowerCase();
    const matches = entry.startsWith("tag:")
      ? hosts.filter((host) => host.tags.includes(entry.slice(4)))
      : hosts.filter((host) => host.name === entry);
    if (!matches.length) problems.push(entry.startsWith("tag:") ? `no host has ${entry}` : `unknown host ${entry}`);
    for (const host of matches) if (!seen.has(host.name)) { seen.add(host.name); resolved.push(host); }
  }
  if (problems.length) fail(`${problems.join("; ")}. Use host_list to see names and tags.`);
  return resolved;
}

export function isLocalHostName(name) {
  const key = String(name ?? "").trim().toLowerCase();
  return ["localhost", ".", "127.0.0.1", "::1", hostname().toLowerCase()].includes(key);
}

// ---------------------------------------------------------------------------
// Facts

export function factsPath(name, root = HOST_FACTS_DIR) {
  const key = String(name ?? "").trim().toLowerCase();
  if (key !== "localhost" && !HOST_NAME_PATTERN.test(key)) fail("Invalid host name.");
  return join(root, key, "facts.json");
}

// A host's facts.json: observations and the user's notes about the host.
function parseFacts(text) {
  const data = JSON.parse(text);
  if (!isRecord(data)) throw new Error("Not a host record.");
  return data;
}

const factsStore = (name, root) => defineStore({ name: "host-facts", path: factsPath(name, root), parse: parseFacts, empty: () => null });
const factsRecord = (name, data) => (data ? { host: name, facts: {}, notes: [], history: [], ...data } : null);

export function readFacts(name, root = HOST_FACTS_DIR) {
  try { return factsRecord(name, factsStore(name, root).read()); } catch { return null; }
}

// Changes a host's record under its lock. change(previous record or null)
// returns the record to save. Returns { record, path }.
function changeFacts(name, root, change) {
  const store = factsStore(name, root);
  const record = store.update((data) => change(factsRecord(name, data)));
  return { record, path: store.path() };
}

// Deletes a host's stored facts and notes. Returns true when there were any.
export function removeFacts(name, root = HOST_FACTS_DIR) {
  const folder = join(factsPath(name, root), "..");
  if (!existsSync(folder)) return false;
  removeTreeSync(folder);
  return true;
}

const sameValue = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Per-fact differences between two plain fact maps ({ key: value }).
function diffFacts(previous = {}, current = {}, { ignore = new Set() } = {}) {
  const changes = [];
  for (const key of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    if (ignore.has(key)) continue;
    if (!sameValue(previous[key], current[key])) changes.push({ fact: key, from: previous[key] ?? null, to: current[key] ?? null });
  }
  return changes;
}

const factValues = (record) => Object.fromEntries(Object.entries(record?.facts ?? {}).map(([key, fact]) => [key, fact?.value]));

// Stores freshly observed facts with provenance and a bounded change history.
// Returns { record, changes, path }.
export function saveObservedFacts(name, observed, { now = new Date(), root = HOST_FACTS_DIR, ignore } = {}) {
  let changes, observedBefore, notRefreshed;
  const { record, path } = changeFacts(name, root, (previous) => {
    const observation = observedRecord(name, previous, observed, { now, ignore });
    ({ changes, observedBefore, notRefreshed } = observation);
    return observation.record;
  });
  return { record, changes, path, first: !observedBefore, notRefreshed };
}

// The record an observation makes of the previous one, and what changed.
function observedRecord(name, previous, observed, { now, ignore }) {
  const at = now.toISOString();
  const facts = {};
  for (const [key, value] of Object.entries(observed ?? {})) {
    if (value === undefined) continue;
    facts[key] = { value, observed_at: at, source: "host_facts", verified: true };
  }
  // A fact this run did not report (its section failed) keeps its last
  // value, with the time it was really observed.
  const notRefreshed = [];
  for (const [key, fact] of Object.entries(previous?.facts ?? {})) {
    if (Object.hasOwn(facts, key)) continue;
    facts[key] = fact;
    notRefreshed.push(key);
  }
  // A record that holds only notes (addHostNote creates it) has no earlier
  // observation to compare with.
  const observedBefore = Boolean(previous?.observed_at);
  const changes = observedBefore ? diffFacts(factValues(previous), factValues({ facts }), { ignore }) : [];
  const history = [...(previous?.history ?? [])];
  if (changes.length) history.push({ at, changes });
  const record = {
    ...previous, host: name, observed_at: at, facts, notes: previous?.notes ?? [],
    history: history.slice(-MAX_FACT_HISTORY),
  };
  return { record, changes, observedBefore, notRefreshed };
}

export function addHostNote(name, { note, provenance = "inferred" } = {}, { now = new Date(), root = HOST_FACTS_DIR } = {}) {
  if (typeof note !== "string" || !note.trim() || note.length > MAX_NOTE_CHARS) fail(`note must be 1-${MAX_NOTE_CHARS} characters.`);
  if (!["user-explicit", "inferred"].includes(provenance)) fail('provenance must be "user-explicit" (the user said so) or "inferred".');
  if (/\bpassword\s*[:=]|-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(note)) fail("This looks like a secret. Host notes never hold credentials; use host_credential_set.");
  return changeFacts(name, root, (previous) => {
    const record = previous ?? { host: name, observed_at: null, facts: {}, notes: [], history: [] };
    return { ...record, notes: [...(record.notes ?? []), { note: note.trim().replace(/\s+/g, " "), provenance, recorded_at: now.toISOString() }].slice(-MAX_HOST_NOTES) };
  });
}

function factsAgeDays(record, now = Date.now()) {
  const at = Date.parse(record?.observed_at ?? "");
  return Number.isFinite(at) ? (now - at) / 86_400_000 : null;
}

export function isStale(record, { now = Date.now(), days = STALE_FACT_DAYS } = {}) {
  const age = factsAgeDays(record, now);
  return age === null || age > days;
}

// The facts view returned to the model: values with provenance, notes, the
// last few changes and the stale flag.
export function factsView(record, { now = Date.now(), days = STALE_FACT_DAYS } = {}) {
  if (!record) return null;
  const age = factsAgeDays(record, now);
  return {
    host: record.host, observed_at: record.observed_at ?? null,
    age_days: age === null ? null : Math.round(age * 10) / 10,
    stale: isStale(record, { now, days }),
    facts: record.facts ?? {}, notes: record.notes ?? [],
    recent_changes: (record.history ?? []).slice(-5),
  };
}

// ---------------------------------------------------------------------------
// Environment index (model context)

const shortList = (values, limit) => {
  const list = (Array.isArray(values) ? values : []).filter(Boolean).map(String);
  return list.length > limit ? `${list.slice(0, limit).join(", ")} +${list.length - limit}` : list.join(", ");
};

function hostIndexLine(host, record, now) {
  const facts = factValues(record);
  const parts = [`${host.name} (${host.transport}`];
  const os = facts.os_caption ?? host.os;
  parts[0] += `, ${String(os).replace(/^Microsoft\s+/i, "").slice(0, 60)})`;
  const roles = shortList(facts.roles, 4);
  if (roles) parts.push(`roles: ${roles}`);
  if (host.tags.length) parts.push(`tags: ${host.tags.join(",")}`);
  if (host.read_only) parts.push("READ-ONLY");
  if (host.production) parts.push("PRODUCTION");
  if (!record?.observed_at) parts.push("facts: none");
  else parts.push(isStale(record, { now }) ? `facts: STALE (${Math.floor(factsAgeDays(record, now))}d)` : `facts: ${Math.floor(factsAgeDays(record, now))}d old`);
  if (record?.notes?.length) parts.push(`${record.notes.length} note${record.notes.length === 1 ? "" : "s"}`);
  return `- ${parts.join("; ")}`;
}

// The compact ENVIRONMENT block, or "" when there are no hosts.
export function environmentIndexText({ hosts, now = Date.now(), maxChars = MAX_ENVIRONMENT_INDEX_CHARS, root = HOST_FACTS_DIR } = {}) {
  let list;
  try { list = hosts ?? readHosts(); } catch { return ""; }
  if (!list.length) return "";
  const lines = [];
  let used = 0;
  let omitted = 0;
  for (const host of list) {
    // Once one host does not fit, the rest are counted, not read (#532).
    if (omitted) { omitted++; continue; }
    const line = hostIndexLine(host, readFacts(host.name, root), now);
    if (used + line.length + 1 > maxChars) { omitted++; continue; }
    used += line.length + 1;
    lines.push(line);
  }
  if (omitted) lines.push(`[${omitted} more hosts not listed; see host_list.]`);
  return lines.join("\n");
}
