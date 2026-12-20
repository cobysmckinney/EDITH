// Where a path named in a shell command points: a system folder, a drive or
// profile root, the workspace, or somewhere else. This is the path half of
// command-safety.js (which decides what a command is allowed to do); nothing
// here looks at command names or approvals.
import { win32, posix } from "node:path";
import { homedir } from "node:os";

const SYSTEM_WINDOWS = /^(?:[a-z]:)?\/(?:windows|program files(?: \(x86\))?|programdata|system volume information|\$recycle\.bin|recovery|boot)(?:\/|$)/;
const SYSTEM_ENV = /^(?:\$env:|%|\$\{env:)(?:windir|systemroot|programfiles|programdata|programw6432|"?programfiles\(x86\)"?|commonprogramfiles|systemdrive)\b/;
const SYSTEM_UNIX = /^\/(?:etc|usr|bin|sbin|boot|lib|lib32|lib64|libx32|var|sys|proc|dev|opt|root|srv|system|library|applications|private)(?:\/|$)/;
export const DRIVE_ROOT = /^(?:[a-z]:\/?|\/)\*?(?:\.\*)?$|^\$env:systemdrive\/?\*?$|^%systemdrive%\/?\*?$/;
const PROFILE_ROOT = /^(?:~|\$home|\$\{?home\}?|\$env:userprofile|%userprofile%|\$env:home)\/?\*?(?:\.\*)?$|^(?:[a-z]:)?\/users(?:\/[^/]+)?\/?\*?$|^\/home(?:\/[^/]+)?\/?\*?$/;
const HOME_PREFIX = /^(?:~|\$home|\$\{?home\}?|\$env:userprofile|%userprofile%|\$env:home)(?=\/|$)/;
export const REGISTRY_PATH = /^(?:hk(?:lm|cu|cr|u|cc)|hkey_[a-z_]+|registry::|microsoft\.powershell\.core\\registry::)/;

// Discarding output or writing to the terminal changes no file.
export const DEVICE_SINK = /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/i;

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

export const pathArgs = (args) => args.filter((arg) => arg && !/^-/.test(arg) && !/^\/[a-z?]{1,2}(?::.*)?$/.test(arg) && arg !== "(...)");

// Names the shell does not resolve against the working directory: absolute
// and home paths, variables, drive- or provider-qualified names (C:x, env:X),
// substitutions, and the device names that discard or print output.
const NOT_RELATIVE = /^[~$%/]|^[a-z][\w.+-]*:|\(\.\.\.\)|^(?:nul|con|prn|aux)$/;

// A path the command writes to, as the shell will resolve it: a relative name
// is joined to the working directory. A relative name that stays inside the
// workspace is returned as written, so a workspace that itself lies under a
// system folder (/opt/project, /srv/app) is not a system target.
export function resolvedWriteTarget(value, ctx) {
  const lower = slashes(String(value).trim().toLowerCase());
  if (!lower || NOT_RELATIVE.test(lower) || !ctx?.cwd || ctx.remote || classifyPath(lower, ctx) === "inside") return lower;
  const path = ctx.shell === "bash" ? posix : win32;
  return slashes(path.resolve(ctx.cwd, lower).toLowerCase());
}
