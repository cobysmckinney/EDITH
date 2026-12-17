// Where the Microsoft 365 sign-in is kept between runs, in the main process.
//
// Windows: ~/.edith/graph/token.bin holds the sign-in record (refresh token
// included) encrypted with current-user DPAPI, so only this Windows account
// on this machine can read it. The folder and file get the same protected
// ACL as stored host credentials (shared helpers in src/protected-store.js).
// A PowerShell child does the encryption; the record crosses to it on stdin,
// never on a command line or in the environment. Both editions use the same
// DPAPI call (current user, same entropy), so a record saved by Windows
// PowerShell 5.1 is read by PowerShell 7 and the other way round.
//
// account.json beside it is a non-secret summary (who is signed in, which
// cloud, which permissions) so status checks need no decryption.
//
// Every process saves and removes the sign-in under one lock (token.bin.lock,
// or token.stamp.lock beside a keyring), so a renewal that finishes after
// another process signed out, or signed in anew, writes nothing.
//
// macOS and Linux keep the record in the Keychain or the desktop's keyring
// (Secret Service) where there is one (src/key-backends.js), with the same
// account.json beside a stamp file. Elsewhere the sign-in lives in memory
// and ends when Wingman closes. Access tokens are never written anywhere.
import { mkdirSync, rmSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { defineStore, writeWholeFile } from "../core/store.js";
import { renameWithRetry, withStoreLockAsync } from "../store-file.js";
import { CONFIG_DIR } from "../constants.js";
import { ACL_FUNCTION, PROTECTED_DATA_FUNCTION, asciiJson, runWithStdin } from "../protected-store.js";
import { systemSecretBackend } from "../key-backends.js";
import { CLOUD_NAMES } from "./clouds.js";

export const GRAPH_DIR = join(CONFIG_DIR, "graph");
const TOKEN_FILE = "token.bin";
const ACCOUNT_FILE = "account.json";
const STAMP_FILE = "token.stamp";
const KEYRING_NAME = "graph:signin";
const ENTROPY = "EDITH Microsoft Graph sign-in v1";
const MAX_RECORD_CHARS = 100_000;
const DATA_MARKER = "edith-data:";

// Reads { path, directory, data (base64), entropy } as JSON from stdin and
// writes the sealed record to path, a new file beside token.bin that Wingman
// then moves into place under the lock.
const PROTECT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${ACL_FUNCTION}
${PROTECTED_DATA_FUNCTION}
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
try {
  Import-EdithProtectedData
  if (-not (Test-Path -LiteralPath $request.directory)) { New-Item -ItemType Directory -Path $request.directory -Force | Out-Null }
  Protect-EdithPath $request.directory $true
  $plain = [Convert]::FromBase64String([string]$request.data)
  $request.data = $null
  $entropy = [Text.Encoding]::UTF8.GetBytes([string]$request.entropy)
  $sealed = [Security.Cryptography.ProtectedData]::Protect($plain, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Array]::Clear($plain, 0, $plain.Length)
  [IO.File]::WriteAllBytes($request.path, $sealed)
  Protect-EdithPath $request.path $false
  [Console]::Out.Write('edith-stored')
} catch {
  [Console]::Error.Write($_.Exception.Message)
  exit 1
}
`;

// Reads { path, entropy } from stdin; writes the marker and base64 plaintext.
const UNPROTECT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${PROTECTED_DATA_FUNCTION}
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
try {
  Import-EdithProtectedData
  $sealed = [IO.File]::ReadAllBytes([string]$request.path)
  $entropy = [Text.Encoding]::UTF8.GetBytes([string]$request.entropy)
  $plain = [Security.Cryptography.ProtectedData]::Unprotect($sealed, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Out.Write('${DATA_MARKER}' + [Convert]::ToBase64String($plain))
  [Array]::Clear($plain, 0, $plain.Length)
} catch {
  [Console]::Error.Write($_.Exception.Message)
  exit 1
}
`;

const text = (value, limit = 256) => typeof value === "string" ? value.slice(0, limit) : "";

// The non-secret part of a sign-in record, safe to show and to keep in plain text.
export function accountSummary(record) {
  if (!record || typeof record !== "object" || !CLOUD_NAMES.includes(record.cloud)) return null;
  return {
    username: text(record.account?.username), name: text(record.account?.name), cloud: record.cloud, tenant: text(record.tenant),
    permissions: Array.isArray(record.permissions) ? record.permissions.filter((name) => typeof name === "string").slice(0, 100).map((name) => name.slice(0, 80)) : [],
    signed_in_at: text(record.signed_in_at, 40),
  };
}

// A record read back from disk is checked like any other untrusted input.
function validRecord(value) {
  if (!accountSummary(value) || typeof value.refresh_token !== "string" || !value.refresh_token) return null;
  if (typeof value.client_id !== "string" || typeof value.tenant !== "string" || typeof value.scope !== "string") return null;
  return value;
}

function memoryOnlyStore() {
  return { persistent: false, description: "kept in memory until Wingman closes (no encrypted store on this computer)", readAccount: () => null, version: () => 0, load: async () => null, save: async () => {}, clear: () => false };
}

function failure(prefix, result) {
  const detail = String(result.stderr || "").replace(/\s+/g, " ").trim().slice(0, 300);
  // Without a detail, a prefix ending in a lead-in ("...; sign in again. Windows said") stops at its sentence.
  return new Error(detail ? `${prefix}: ${detail}` : `${prefix.replace(/\. Windows said$/, "")}.`);
}

// The summary is a record (src/core/store.js): rebuilt by the next sign-in,
// so a damaged one is set aside and read as no summary, with no copy kept.
// The sealed record (token.bin, or the keyring's secret) is never a store:
// no copy of it is ever made.
const accountStore = (path) => defineStore({ name: "graph-account", path, kind: "record", empty: () => null });

const writeAccountFile = (path, record) => accountStore(path).replace(accountSummary(record));

function readAccountFile(path) {
  try {
    // The file holds a summary; check it like the record it came from.
    const saved = accountStore(path).read();
    return saved ? accountSummary({ ...saved, account: { username: saved?.username, name: saved?.name } }) : null;
  } catch { return null; }
}

// Writes the sign-in while no other Wingman process saves or removes it.
// `over`, when given, is the store version the write must replace: once
// another process saved or removed the sign-in, nothing is written and the
// result is null. Otherwise the version written.
function saveLocked(path, version, { over, signal }, write) {
  return withStoreLockAsync(path, () => {
    // The user can cancel while the record is being sealed or while
    // another process holds the lock. Only the synchronous write commits it.
    signal?.throwIfAborted();
    if (over !== undefined && version() !== over) return null;
    write();
    return version();
  });
}

// The time of the file that changes with every save; 0 when there is none.
function fileVersion(path) {
  try { return statSync(path).mtimeMs; } catch { return 0; }
}

// macOS and Linux: the record is kept in the Keychain or the Secret Service
// (src/key-backends.js), as the secret "graph:signin". token.stamp beside
// account.json changes with every save, so other processes notice one.
function keyringStore(directory, backend) {
  const stampPath = join(directory, STAMP_FILE);
  const accountPath = join(directory, ACCOUNT_FILE);
  const version = () => fileVersion(stampPath);
  return {
    persistent: true,
    description: `saved ${backend.description}; kept across restarts`,
    version,
    readAccount() {
      return version() ? readAccountFile(accountPath) : null;
    },
    async load() {
      if (!version()) return null;
      let text;
      try { text = backend.get([KEYRING_NAME]).get(KEYRING_NAME); }
      catch (error) { throw new Error(`The saved Microsoft 365 sign-in could not be read; sign in again. ${error.message}`); }
      if (text === undefined) throw new Error("The saved Microsoft 365 sign-in is no longer in the keyring; sign in again.");
      let record = null;
      try { record = validRecord(JSON.parse(text)); } catch { /* reported below */ }
      if (!record) throw new Error("The saved Microsoft 365 sign-in is not in a format this version understands.");
      return record;
    },
    async save(record, options = {}) {
      options.signal?.throwIfAborted();
      const plain = JSON.stringify(record);
      if (!validRecord(record) || plain.length > MAX_RECORD_CHARS) throw new Error("The Microsoft 365 sign-in record is not valid; nothing was saved.");
      return saveLocked(stampPath, version, options, () => {
        try { backend.put([{ name: KEYRING_NAME, value: plain }]); }
        catch (error) { throw new Error(`The Microsoft 365 sign-in could not be saved: ${error.message}`); }
        writeAccountFile(accountPath, record);
        writeWholeFile(stampPath, `${randomUUID()}\n`);
      });
    },
    clear() {
      return withStoreLockAsync(stampPath, () => {
        const existed = version() !== 0;
        try { backend.remove([KEYRING_NAME]); } catch { /* the stamp goes below, so it is not read again */ }
        rmSync(stampPath, { force: true });
        accountStore(accountPath).remove();
        return existed;
      });
    },
  };
}

// The keyring backend outside Windows, or null. Under the test runner only
// the one a test passes (the suite never touches the real keyring).
function keyringBackend(platform) {
  if (process.env.NODE_TEST_CONTEXT) return null;
  return systemSecretBackend({ platform });
}

//   backend (macOS and Linux): src/key-backends.js; tests pass their own.
export function createTokenStore({ directory = GRAPH_DIR, platform = process.platform, spawnProcess, backend } = {}) {
  if (platform !== "win32") {
    const keyring = backend === undefined ? keyringBackend(platform) : backend;
    return keyring ? keyringStore(directory, keyring) : memoryOnlyStore();
  }
  const tokenPath = join(directory, TOKEN_FILE);
  const accountPath = join(directory, ACCOUNT_FILE);
  // Changes whenever any process saves or clears the sign-in.
  const version = () => fileVersion(tokenPath);

  return {
    persistent: true,
    description: "saved encrypted for this Windows account (DPAPI); kept across restarts",
    version,
    readAccount() {
      return version() ? readAccountFile(accountPath) : null;
    },
    async load() {
      if (!version()) return null;
      const result = await runWithStdin(UNPROTECT_SCRIPT, asciiJson({ path: tokenPath, entropy: ENTROPY }), { spawnProcess, maxOutputChars: MAX_RECORD_CHARS * 2 });
      const start = result.stdout.indexOf(DATA_MARKER);
      if (result.code !== 0 || start < 0) throw failure("The saved Microsoft 365 sign-in could not be read on this computer; sign in again. Windows said", result);
      let record = null;
      try { record = validRecord(JSON.parse(Buffer.from(result.stdout.slice(start + DATA_MARKER.length).trim(), "base64").toString("utf8"))); } catch { /* reported below */ }
      if (!record) throw new Error("The saved Microsoft 365 sign-in is not in a format this version understands.");
      return record;
    },
    async save(record, options = {}) {
      options.signal?.throwIfAborted();
      const plain = JSON.stringify(record);
      if (!validRecord(record) || plain.length > MAX_RECORD_CHARS) throw new Error("The Microsoft 365 sign-in record is not valid; nothing was saved.");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      // Sealing takes a PowerShell child, too long to hold the lock for: it
      // writes a new file, and only moving that into place is locked.
      const sealed = `${tokenPath}.${randomUUID()}.tmp`;
      try {
        const input = asciiJson({ path: sealed, directory, data: Buffer.from(plain, "utf8").toString("base64"), entropy: ENTROPY });
        const result = await runWithStdin(PROTECT_SCRIPT, input, { spawnProcess });
        if (result.code !== 0 || !result.stdout.includes("edith-stored")) throw failure("The Microsoft 365 sign-in could not be saved", result);
        return await saveLocked(tokenPath, version, options, () => {
          renameWithRetry(sealed, tokenPath);
          writeAccountFile(accountPath, record);
        });
      } finally { rmSync(sealed, { force: true }); }
    },
    clear() {
      return withStoreLockAsync(tokenPath, () => {
        const existed = version() !== 0;
        rmSync(tokenPath, { force: true });
        accountStore(accountPath).remove();
        return existed;
      });
    },
  };
}
