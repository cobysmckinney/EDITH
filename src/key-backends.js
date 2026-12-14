// The operating system's own stores for secrets, as Wingman uses them for
// saved API keys (src/key-store.js) and, outside Windows, for the Microsoft
// 365 sign-in (src/graph/token-store.js). Each backend keeps named secrets:
//
//   put([{ name, value }])  stores them (throws, naming no secret, on failure)
//   get([name])             Map of name -> value for the ones found (throws on failure)
//   remove([name])          deletes them; one that is not there is no error
//
// Windows: one file per secret in the store's folder, encrypted with
// current-user DPAPI by a PowerShell child (src/protected-store.js), with the
// folder and files restricted to the current user. Secrets cross to that
// child on stdin, never on a command line or in the environment.
// macOS: the login Keychain through /usr/bin/security; a secret is written
// through its interactive mode on stdin, so it never appears in a command
// line. Linux: the Secret Service (GNOME Keyring, KWallet) through
// secret-tool, which reads the secret from stdin. Elsewhere, or without
// those commands, there is no backend and keys stay where they were.
//
// Everything here is synchronous: keys are read where the configuration is.
// Values are stored base64-encoded, so no store sees a newline or quote.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ACL_FUNCTION, PROTECTED_DATA_FUNCTION, asciiJson, runWithStdinSync } from "./protected-store.js";

// Names a store keeps: "config:API_KEY", "provider:p-1a2b3c4d", "graph:signin".
export const SECRET_NAME = /^[a-z]{1,16}:[A-Za-z0-9_-]{1,64}$/;
// The Keychain and Secret Service entries carry this service name; their
// account is the secret's name. People see it in Keychain Access and Seahorse.
export const SERVICE = "Wingman";
const LABEL = "Wingman saved key"; // the Secret Service entry's label
const ENTROPY = "Wingman saved key v1";
const DATA_MARKER = "edith-key:";
const STORED_MARKER = "edith-stored";
// The Keychain's interactive mode reads one command per line; long values
// (a Microsoft 365 sign-in) are kept in parts that stay well inside it.
const KEYCHAIN_PART_CHARS = 1_500;
const MAX_PARTS = 100;

function checkName(name) {
  if (typeof name !== "string" || !SECRET_NAME.test(name)) throw new Error("Invalid saved key name.");
  return name;
}

const encode = (value) => Buffer.from(String(value), "utf8").toString("base64");
const decode = (text) => Buffer.from(String(text).trim(), "base64").toString("utf8");

// What a failed command said, short and on one line, with every value removed.
function detailOf(result, values = []) {
  let text = String(result?.stderr || result?.error?.message || "");
  for (const value of values) if (value) text = text.replaceAll(value, "[redacted]");
  return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

function failure(action, result, values) {
  const detail = detailOf(result, values);
  return new Error(`${action}${detail ? `: ${detail}` : "."}`);
}

// --- Windows: DPAPI files -------------------------------------------------

// Reads { directory, entropy, items: [{ path, data (base64) }] } from stdin.
const PROTECT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${ACL_FUNCTION}
${PROTECTED_DATA_FUNCTION}
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$temporary = $null
try {
  Import-EdithProtectedData
  if (-not (Test-Path -LiteralPath $request.directory)) { New-Item -ItemType Directory -Path $request.directory -Force | Out-Null }
  Protect-EdithPath $request.directory $true
  $entropy = [Text.Encoding]::UTF8.GetBytes([string]$request.entropy)
  foreach ($item in $request.items) {
    $plain = [Convert]::FromBase64String([string]$item.data)
    $item.data = $null
    $sealed = [Security.Cryptography.ProtectedData]::Protect($plain, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Array]::Clear($plain, 0, $plain.Length)
    $temporary = [string]$item.path + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    [IO.File]::WriteAllBytes($temporary, $sealed)
    Protect-EdithPath $temporary $false
    Move-Item -LiteralPath $temporary -Destination ([string]$item.path) -Force
    $temporary = $null
    Protect-EdithPath ([string]$item.path) $false
  }
  [Console]::Out.Write('${STORED_MARKER}')
} catch {
  [Console]::Error.Write($_.Exception.Message)
  if ($temporary) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
  exit 1
}
`;

// Reads { entropy, paths } from stdin; writes one marker line per file found:
// the marker, the path's index, a colon and the base64 plaintext.
const UNPROTECT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${PROTECTED_DATA_FUNCTION}
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
try {
  Import-EdithProtectedData
  $entropy = [Text.Encoding]::UTF8.GetBytes([string]$request.entropy)
  $index = 0
  foreach ($path in $request.paths) {
    if (Test-Path -LiteralPath ([string]$path)) {
      $sealed = [IO.File]::ReadAllBytes([string]$path)
      $plain = [Security.Cryptography.ProtectedData]::Unprotect($sealed, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
      [Console]::Out.Write('${DATA_MARKER}' + $index + ':' + [Convert]::ToBase64String($plain) + [Environment]::NewLine)
      [Array]::Clear($plain, 0, $plain.Length)
    }
    $index++
  }
} catch {
  [Console]::Error.Write($_.Exception.Message)
  exit 1
}
`;

// The file a secret is kept in: "config:API_KEY" -> config-API_KEY.bin.
export function dpapiFile(directory, name) {
  return join(directory, `${checkName(name).replace(":", "-")}.bin`);
}

export function dpapiBackend({ directory, run = runWithStdinSync } = {}) {
  return {
    kind: "dpapi",
    description: "encrypted for this Windows account (DPAPI)",
    put(items) {
      if (!items.length) return;
      const values = items.map((item) => String(item.value));
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const input = asciiJson({ directory, entropy: ENTROPY, items: items.map((item) => ({ path: dpapiFile(directory, item.name), data: encode(item.value) })) });
      const result = run(PROTECT_SCRIPT, input);
      if (result.code !== 0 || !String(result.stdout).includes(STORED_MARKER)) throw failure("Windows could not encrypt the key", result, values);
    },
    get(names) {
      const found = new Map();
      const wanted = names.filter((name) => existsSync(dpapiFile(directory, name)));
      if (!wanted.length) return found;
      const result = run(UNPROTECT_SCRIPT, asciiJson({ entropy: ENTROPY, paths: wanted.map((name) => dpapiFile(directory, name)) }), { maxOutputChars: 2_000_000 });
      if (result.code !== 0) throw failure("Windows could not decrypt the saved key on this computer", result);
      for (const line of String(result.stdout).split(/\r?\n/)) {
        const match = new RegExp(`^${DATA_MARKER}(\\d+):([A-Za-z0-9+/=]*)$`).exec(line.trim());
        if (match && wanted[Number(match[1])]) found.set(wanted[Number(match[1])], decode(match[2]));
      }
      return found;
    },
    remove(names) {
      for (const name of names) rmSync(dpapiFile(directory, name), { force: true });
    },
  };
}

// --- macOS: the Keychain ----------------------------------------------------

export const SECURITY_COMMAND = "/usr/bin/security";

export function keychainBackend({ command = SECURITY_COMMAND, run = spawnSync } = {}) {
  const exec = (args, input) => run(command, args, { encoding: "utf8", input, timeout: 30_000, windowsHide: true });
  const account = (name, part) => (part ? `${name}#${part}` : name);
  // One value: "<parts>." then the first part; parts 1.. hold the rest.
  function readParts(name) {
    const first = exec(["find-generic-password", "-s", SERVICE, "-a", name, "-w"]);
    if (first.status !== 0) return null;
    const text = String(first.stdout).trim();
    const dot = text.indexOf(".");
    const count = Number(text.slice(0, dot));
    if (dot < 1 || !Number.isInteger(count) || count < 1 || count > MAX_PARTS) return null;
    let data = text.slice(dot + 1);
    for (let part = 1; part < count; part++) {
      const next = exec(["find-generic-password", "-s", SERVICE, "-a", account(name, part), "-w"]);
      if (next.status !== 0) return null;
      data += String(next.stdout).trim();
    }
    return { count, data };
  }
  return {
    kind: "keychain",
    description: "in the macOS Keychain",
    put(items) {
      if (!items.length) return;
      const values = [];
      const lines = [];
      for (const item of items) {
        const data = encode(item.value);
        values.push(String(item.value), data);
        const parts = [];
        for (let start = 0; start < data.length || !parts.length; start += KEYCHAIN_PART_CHARS) parts.push(data.slice(start, start + KEYCHAIN_PART_CHARS));
        if (parts.length > MAX_PARTS) throw new Error("The key is too long to keep in the Keychain.");
        parts.forEach((part, index) => {
          const value = index === 0 ? `${parts.length}.${part}` : part;
          lines.push(`add-generic-password -U -s ${SERVICE} -a ${account(checkName(item.name), index)} -w ${value}`);
        });
      }
      const result = exec(["-i"], `${lines.join("\n")}\n`);
      if (result.status !== 0 || /error|fail/i.test(String(result.stderr))) throw failure("The Keychain did not save the key", result, values);
    },
    get(names) {
      const found = new Map();
      for (const name of names) {
        const parts = readParts(checkName(name));
        if (parts) found.set(name, decode(parts.data));
      }
      return found;
    },
    remove(names) {
      for (const name of names) {
        const parts = readParts(checkName(name));
        for (let part = 0; part < (parts?.count ?? 1); part++) exec(["delete-generic-password", "-s", SERVICE, "-a", account(name, part)]);
      }
    },
  };
}

// --- Linux: the Secret Service ------------------------------------------------

// Absolute paths only: never a secret-tool found first on PATH.
export const SECRET_TOOL_PATHS = Object.freeze(["/usr/bin/secret-tool", "/usr/local/bin/secret-tool", "/bin/secret-tool"]);

export function secretServiceBackend({ command, run = spawnSync } = {}) {
  const exec = (args, input) => run(command, args, { encoding: "utf8", input, timeout: 30_000, windowsHide: true });
  const attributes = (name) => ["service", SERVICE, "account", checkName(name)];
  return {
    kind: "secret-service",
    description: "in the desktop's keyring (Secret Service)",
    put(items) {
      for (const item of items) {
        const data = encode(item.value);
        const result = exec(["store", `--label=${LABEL}`, ...attributes(item.name)], data);
        if (result.status !== 0) throw failure("The keyring did not save the key", result, [String(item.value), data]);
      }
    },
    get(names) {
      const found = new Map();
      for (const name of names) {
        const result = exec(["lookup", ...attributes(name)]);
        // secret-tool exits 1 with no output when there is no such secret.
        if (result.status === 0 && String(result.stdout).trim()) found.set(name, decode(result.stdout));
        else if (result.status !== 0 && String(result.stderr).trim()) throw failure("The keyring could not be read", result);
      }
      return found;
    },
    remove(names) {
      for (const name of names) exec(["clear", ...attributes(name)]);
    },
  };
}

// The backend this computer has, or null.
//   directory: where the Windows store keeps its files.
export function systemSecretBackend({ directory, platform = process.platform, exists = existsSync } = {}) {
  if (platform === "win32") return dpapiBackend({ directory });
  if (platform === "darwin") return exists(SECURITY_COMMAND) ? keychainBackend() : null;
  if (platform === "linux") {
    const command = SECRET_TOOL_PATHS.find((path) => exists(path));
    return command ? secretServiceBackend({ command }) : null;
  }
  return null;
}
