// What a safe change (src/changes.js) can target: one descriptor per target
// type, the only place the types are listed. TARGET_TYPES, change_plan's
// validation, artifact names, the diff (src/change-records.js) and whether a
// snapshot can restore the type all read it. The PowerShell that snapshots
// and restores each type is in src/changes-powershell.js (PROGRAMS, keyed by
// the same names; test/change-snapshots.test.js checks they match).
import { win32 } from "node:path";
import { isSystemPath } from "./command-safety.js";

const HIVES = {
  HKLM: "HKLM", HKEY_LOCAL_MACHINE: "HKLM", HKCU: "HKCU", HKEY_CURRENT_USER: "HKCU",
  HKCR: "HKCR", HKEY_CLASSES_ROOT: "HKCR", HKU: "HKU", HKEY_USERS: "HKU", HKCC: "HKCC", HKEY_CURRENT_CONFIG: "HKCC",
};

// "/" is legal inside a key name (...\Ciphers\RC4 128/128), so it separates
// keys only in a path written without any backslash (HKLM:/SOFTWARE/X).
export function normalizeRegistryPath(input) {
  const trimmed = String(input ?? "").trim();
  const text = (trimmed.includes("\\") ? trimmed : trimmed.replace(/\//g, "\\")).replace(/^Registry::/i, "").replace(/\\+$/, "");
  const match = text.match(/^([A-Za-z_]+):?\\+(.+)$/);
  const hive = match && HIVES[match[1].toUpperCase()];
  if (!hive) throw new Error(`Registry path "${input}" must start with a hive such as HKLM:\\ or HKCU:\\ and name a key below it.`);
  const subkey = match[2].replace(/\\{2,}/g, "\\");
  if (/[*?]/.test(subkey)) throw new Error(`Registry path "${input}" must not contain wildcards.`);
  if (hive === "HKLM" && /^(SAM|SECURITY)(\\|$)/i.test(subkey)) throw new Error(`${hive}\\${subkey} holds credentials and is not supported.`);
  return { hive, subkey, reg_path: `${hive}\\${subkey}` };
}

// Per type:
//   normalize({ raw, index, named }) -> the target's own fields and label
//     (named(field, pattern) reads a required one-line text field)
//   artifact: suffix of the raw artifact a snapshot keeps (t<index>-<type><suffix>)
//   textField: a state field that holds long text, compared line by line
//   transient: state fields that are not configuration (left out of the diff)
//   newerFields: snapshots record more fields than older ones did; a field
//     only one of two existing states has is not a difference
//   restorable: false when a snapshot cannot put the target back
const TARGETS = {
  registry: {
    artifact: ".reg",
    normalize({ named }) {
      const key = normalizeRegistryPath(named("path", /^.{1,1024}$/));
      return { path: key.reg_path, ...key, label: `registry ${key.reg_path}`, needs_admin: key.hive !== "HKCU" };
    },
  },
  service: {
    artifact: "-qc.txt", newerFields: true,
    normalize({ named }) {
      const name = named("name", /^[^\\/"]{1,256}$/);
      return { name, label: `service ${name}`, needs_admin: true };
    },
  },
  file: {
    artifact: ".bin",
    normalize({ index, named }) {
      const value = named("path", /^.{1,1024}$/);
      if (!win32.isAbsolute(value) || !/^([a-zA-Z]:\\|\\\\)/.test(value.replace(/\//g, "\\"))) throw new Error(`targets[${index}].path must be an absolute Windows file path.`);
      if (/[*?]/.test(value)) throw new Error(`targets[${index}].path must not contain wildcards.`);
      const path = win32.normalize(value);
      return { path, label: `file ${path}`, needs_admin: isSystemPath(path) };
    },
  },
  scheduled_task: {
    artifact: ".xml", textField: "xml", transient: ["state"], // Ready/Running is not configuration
    normalize({ named }) {
      const path = named("path", /^\\[^*?]{0,512}[^\\]$/);
      return { path, label: `scheduled_task ${path}`, needs_admin: path.lastIndexOf("\\") !== 0 };
    },
  },
  firewall_rule: {
    artifact: "-rule.json", newerFields: true,
    normalize({ named }) {
      const name = named("name");
      return { name, label: `firewall_rule ${name}`, needs_admin: true };
    },
  },
  local_policy: {
    artifact: "", // the program adds .inf and .csv
    normalize: () => ({ label: "local_policy (security policy + audit policy)", needs_admin: true }),
  },
  windows_feature: {
    artifact: ".txt",
    normalize({ named }) {
      const name = named("name", /^[\w.-]{1,128}$/);
      return { name, label: `windows_feature ${name}`, needs_admin: true };
    },
  },
  custom: {
    artifact: "-output.txt", textField: "output", restorable: false,
    normalize({ raw, index }) {
      const readCommand = typeof raw.read_command === "string" ? raw.read_command.trim() : "";
      if (!readCommand || readCommand.length > 4000) throw new Error(`targets[${index}] (custom) needs a read_command (PowerShell, up to 4000 characters) that prints the current state.`);
      const firstLine = readCommand.split(/\r?\n/, 1)[0];
      return { read_command: readCommand, label: `custom ${firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine}`, needs_admin: raw.requires_admin === true };
    },
  },
};

export const TARGET_TYPES = Object.freeze(Object.keys(TARGETS));

// The descriptor of a type (see TARGETS); {} for one this version does not know.
export const targetType = (type) => (Object.hasOwn(TARGETS, type) ? TARGETS[type] : {});

const noControl = (value) => !/[\u0000-\u001f]/.test(value);

export function normalizeTarget(raw, index) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`targets[${index}] must be an object.`);
  const type = raw.type;
  if (!TARGET_TYPES.includes(type)) throw new Error(`targets[${index}].type must be one of ${TARGET_TYPES.join(", ")}.`);
  const named = (field, pattern = /^.{1,256}$/) => {
    const value = typeof raw[field] === "string" ? raw[field].trim() : "";
    if (!value || !pattern.test(value) || !noControl(value)) throw new Error(`targets[${index}] (${type}) needs a valid ${field}.`);
    return value;
  };
  return { index, type, ...TARGETS[type].normalize({ raw, index, named }) };
}

// The file name a snapshot gives the target's raw artifact (.reg export, file
// copy, task XML, ...). It starts with t<index>-, so names never collide.
export const artifactName = (target) => `t${target.index}-${target.type}${targetType(target.type).artifact ?? ""}`;

// The file name of the target's state JSON in a snapshot folder.
export const stateName = (target) => `t${target.index}-${target.type}.json`;

// The fields a snapshot or restore program reads.
export function targetArgs(target) {
  const { hive, subkey, reg_path: regPath, path, name, read_command: readCommand } = target;
  return { hive, subkey, reg_path: regPath, path, name, read_command: readCommand };
}
