// A host name or tag can point somewhere else by the time an approval
// returns. Bind the call to the resolved inventory, including the account
// and protection flags. Never put a credential path or stamp in the UI.
import { createHash } from "node:crypto";
import { credentialStamp } from "./credentials.js";
import { readHosts, resolveTargets } from "./hosts.js";

const approvals = new WeakMap();
const refused = error => ({ blocked: { error, not_executed: true } });
const changed = () => refused("Remote targets or permissions changed. Nothing ran. Review the inventory and get fresh user confirmation before retrying.");

export function hostFingerprint(host) {
  const { notes, tags, ...settings } = host;
  const stamp = host.auth === "credential" ? credentialStamp(host.credential_ref) : "";
  return createHash("sha256").update(JSON.stringify([settings, stamp])).digest("hex");
}

export function connectionLabel(host) {
  const port = host.port ?? (host.transport === "ssh" ? 22 : host.use_ssl ? 5986 : 5985);
  if (host.transport === "ssh") return `SSH ${port} · SSH key`;
  const identity = host.auth === "credential" ? "stored credential" : "current Windows identity";
  return `WinRM${host.use_ssl ? " HTTPS" : ""} ${port} · ${identity}`;
}

// Older drafts and saved sessions can still name a host this way.
// The line is a restriction, never permission.
// Compare it as a whole, without interpreting any of its text as an address.
const prefix = "Remote Desktop target: ";
export function desktopTarget(host) {
  return `${prefix}${host.name} @ ${host.address} · ${connectionLabel(host)} · ${hostFingerprint(host).slice(0, 20)}`;
}

function draftTarget(text) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => /^Remote Desktop target:/i.test(line));
  if (!lines.length) return null;
  // Multiple or malformed restrictions can never match a real target.
  return lines.length === 1 && lines[0].length <= 512 ? lines[0] : "ambiguous";
}

export const remoteSession = {
  field: "remoteTarget",
  validate(value, { taskId }) {
    if (!taskId || value?.taskId !== taskId || typeof value.target !== "string" || !value.target || value.target.length > 512) {
      throw new Error("Invalid remote target for this task.");
    }
    return { taskId, target: value.target };
  },
  save: state => state?.scope ?? null,
  restore(state, value, { taskId }) {
    state.scope = taskId && value?.taskId === taskId ? value : null;
  },
  userMessage(state, { taskId, userText }) {
    const target = draftTarget(userText);
    if (!target) return;
    const conflicting = state.scope && state.scope.target !== target;
    state.scope = { taskId, target: conflicting ? "ambiguous" : target };
  },
};

export function matchesScope(scope, targets) {
  return !scope || (targets.length === 1 && targets[0].os === "windows" && desktopTarget(targets[0]) === scope.target);
}

export const wrongTarget = () => refused("This task is limited to its original computer. Nothing ran. Check the host inventory and start a new task for a different computer.");

// The dispatcher passes the same args object to assessment and execution.
// Re-check after async parsing, then pass only this snapshot to the runner.
export async function checkRemoteCall(args, names, assess, options, { executing = false, scope } = {}) {
  const read = () => options.hosts ?? readHosts();
  try {
    const hosts = read();
    const targets = resolveTargets(names, hosts);
    if (!matchesScope(scope, targets)) return wrongTarget();
    const key = targets.map(hostFingerprint).join(",");
    if (executing && approvals.has(args) && approvals.get(args) !== key) return changed();
    const assessment = await assess(args, { ...options, hosts });
    if (assessment?.blocked) return assessment;
    if (executing) {
      if (resolveTargets(names, read()).map(hostFingerprint).join(",") !== key) return changed();
      return { hosts };
    }
    approvals.set(args, key);
    if (!scope) return assessment;
    const reasons = [...(assessment?.policy?.reasons ?? []), "This saved task requires approval for each separate command on its original computer"];
    return { ...assessment, policy: { reasons }, targets: { ...assessment?.targets, reasons } };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return refused(`Not executed: ${error.message}`);
  }
}
