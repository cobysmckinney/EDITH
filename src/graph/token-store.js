// Where the Microsoft 365 sign-in is kept between runs, in the main process.
//
// Windows: ~/.edith/graph/token.bin holds the sign-in record (refresh token
// included) encrypted with current-user DPAPI, so only this Windows account
// on this machine can read it. The folder and file get the same protected
// ACL as stored host credentials (shared helpers in src/protected-store.js).
// A powershell.exe child does the encryption; the record crosses to it on
// stdin, never on a command line or in the environment.
//
// account.json beside it is a non-secret summary (who is signed in, which
// cloud, which permissions) so status checks need no decryption.
//
// Other platforms have no store yet: the sign-in lives in memory and ends
// when Wingman closes. Access tokens are never written anywhere.
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { CONFIG_DIR } from "../constants.js";
import { ACL_FUNCTION, asciiJson, runWithStdin } from "../protected-store.js";
import { CLOUD_NAMES } from "./clouds.js";

export const GRAPH_DIR = join(CONFIG_DIR, "graph");
const TOKEN_FILE = "token.bin";
const ACCOUNT_FILE = "account.json";
const ENTROPY = "EDITH Microsoft Graph sign-in v1";
const MAX_RECORD_CHARS = 100_000;
const DATA_MARKER = "edith-data:";

// Reads { path, directory, data (base64), entropy } as JSON from stdin.
const PROTECT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${ACL_FUNCTION}
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$temporary = $null
try {
  Add-Type -AssemblyName System.Security
  if (-not (Test-Path -LiteralPath $request.directory)) { New-Item -ItemType Directory -Path $request.directory -Force | Out-Null }
  Protect-EdithPath $request.directory $true
  $plain = [Convert]::FromBase64String([string]$request.data)
  $request.data = $null
  $entropy = [Text.Encoding]::UTF8.GetBytes([string]$request.entropy)
  $sealed = [Security.Cryptography.ProtectedData]::Protect($plain, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Array]::Clear($plain, 0, $plain.Length)
  $temporary = $request.path + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
  [IO.File]::WriteAllBytes($temporary, $sealed)
  Protect-EdithPath $temporary $false
  Move-Item -LiteralPath $temporary -Destination $request.path -Force
  Protect-EdithPath $request.path $false
  [Console]::Out.Write('edith-stored')
} catch {
  [Console]::Error.Write($_.Exception.Message)
  if ($temporary) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
  exit 1
}
`;

// Reads { path, entropy } from stdin; writes the marker and base64 plaintext.
const UNPROTECT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
try {
  Add-Type -AssemblyName System.Security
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
  return { persistent: false, readAccount: () => null, version: () => 0, load: async () => null, save: async () => {}, clear: () => false };
}

function failure(prefix, result) {
  const detail = String(result.stderr || "").replace(/\s+/g, " ").trim().slice(0, 300);
  // Without a detail, a prefix ending in a lead-in ("...; sign in again. Windows said") stops at its sentence.
  return new Error(detail ? `${prefix}: ${detail}` : `${prefix.replace(/\. Windows said$/, "")}.`);
}

export function createTokenStore({ directory = GRAPH_DIR, platform = process.platform, spawnProcess } = {}) {
  if (platform !== "win32") return memoryOnlyStore();
  const tokenPath = join(directory, TOKEN_FILE);
  const accountPath = join(directory, ACCOUNT_FILE);

  function writeAccount(record) {
    const temporary = `${accountPath}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(accountSummary(record), null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, accountPath);
  }

  return {
    persistent: true,
    // Changes whenever any process saves or clears the sign-in.
    version() {
      try { return statSync(tokenPath).mtimeMs; } catch { return 0; }
    },
    readAccount() {
      if (!this.version()) return null;
      try {
        // The file holds a summary; check it like the record it came from.
        const saved = JSON.parse(readFileSync(accountPath, "utf8"));
        return accountSummary({ ...saved, account: { username: saved?.username, name: saved?.name } });
      } catch { return null; }
    },
    async load() {
      if (!this.version()) return null;
      const result = await runWithStdin(UNPROTECT_SCRIPT, asciiJson({ path: tokenPath, entropy: ENTROPY }), { spawnProcess, maxOutputChars: MAX_RECORD_CHARS * 2 });
      const start = result.stdout.indexOf(DATA_MARKER);
      if (result.code !== 0 || start < 0) throw failure("The saved Microsoft 365 sign-in could not be read on this computer; sign in again. Windows said", result);
      let record = null;
      try { record = validRecord(JSON.parse(Buffer.from(result.stdout.slice(start + DATA_MARKER.length).trim(), "base64").toString("utf8"))); } catch { /* reported below */ }
      if (!record) throw new Error("The saved Microsoft 365 sign-in is not in a format this version understands.");
      return record;
    },
    async save(record) {
      const plain = JSON.stringify(record);
      if (!validRecord(record) || plain.length > MAX_RECORD_CHARS) throw new Error("The Microsoft 365 sign-in record is not valid; nothing was saved.");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const input = asciiJson({ path: tokenPath, directory, data: Buffer.from(plain, "utf8").toString("base64"), entropy: ENTROPY });
      const result = await runWithStdin(PROTECT_SCRIPT, input, { spawnProcess });
      if (result.code !== 0 || !result.stdout.includes("edith-stored")) throw failure("The Microsoft 365 sign-in could not be saved", result);
      writeAccount(record);
    },
    clear() {
      const existed = this.version() !== 0;
      rmSync(tokenPath, { force: true });
      rmSync(accountPath, { force: true });
      return existed;
    },
  };
}
