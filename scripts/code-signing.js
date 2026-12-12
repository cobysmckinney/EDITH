// Authenticode signatures for the PowerShell scripts a release ships, made
// with Azure Artifact Signing (SignTool and Microsoft's signing dlib), so
// they run where policy allows only signed scripts (AllSigned, App Control).
// scripts/release-ftp.js signs them before naming files by their content, so
// the signed manifest's SHA-256 covers the signed bytes.
//
// The signing tools live outside the repository, in EDITH_SIGNING_DIR
// (default %LOCALAPPDATA%\ArtifactSigning), laid out as Microsoft's packages
// unpack (see docs/maintaining.md):
//   metadata.json                               endpoint, account, certificate profile
//   client\bin\x64\Azure.CodeSigning.Dlib.dll   NuGet Microsoft.ArtifactSigning.Client
//   sdk-buildtools\bin\<version>\x64\signtool.exe  NuGet Microsoft.Windows.SDK.BuildTools
//   dotnet\                                     optional .NET runtime for the dlib
// The dlib signs in as this computer's signing identity when it has one: a
// service principal whose AZURE_ variables are in
// ~/.edith-release/azure-signing.json (signingIdentity, below), which needs
// no interactive sign-in. Without it, as whoever `az login` signed in. AZURE_
// variables already in the environment win over the file.
//
// Elsewhere (the release server) the scripts are signed with jsign and
// checked with osslsigncode, through the same account and identity
// (scripts/code-signing-jsign.js). scriptSigningSetup picks the one this
// computer has; the Electron runtime (scripts/sign-electron.js) is signed
// with SignTool only.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, extname, join } from "node:path";
import { jsignEnvironment, jsignSetup, jsignSigner } from "./code-signing-jsign.js";

export const SIGNED_EXTENSIONS = [".ps1", ".psm1", ".psd1"];
export const TIMESTAMP_URL = "http://timestamp.acs.microsoft.com";
const AZURE_CLI_BIN = "C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\wbin";
// What Azure's environment credential reads for a service principal.
const IDENTITY_VARIABLES = ["AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_CERTIFICATE_PATH", "AZURE_CLIENT_CERTIFICATE_PASSWORD", "AZURE_CLIENT_SECRET"];
const IDENTITY_WARNING_DAYS = 30;

export const needsSignature = (path) => SIGNED_EXTENSIONS.includes(extname(path).toLowerCase());

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Numeric order of Windows SDK version folders (10.0.28000.0 > 10.0.9999.0).
function compareVersions(a, b) {
  const left = a.split(".").map(Number), right = b.split(".").map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

// The signing tools on this computer: { signtool, dlib, metadata, dotnetRoot }
// or { missing } naming what is not there.
export function signingSetup({ env = process.env, platform = process.platform, exists = existsSync, list = readdirSync } = {}) {
  if (platform !== "win32") return { missing: "SignTool runs only on Windows" };
  const directory = env.EDITH_SIGNING_DIR || (env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "ArtifactSigning") : "");
  if (!directory || !exists(directory)) return { missing: `no signing tools folder (${directory || "set EDITH_SIGNING_DIR"})` };
  const metadata = join(directory, "metadata.json");
  const dlib = join(directory, "client", "bin", "x64", "Azure.CodeSigning.Dlib.dll");
  const sdkBin = join(directory, "sdk-buildtools", "bin");
  let versions = [];
  try { versions = list(sdkBin).filter((name) => /^\d+(\.\d+)+$/.test(name)).sort(compareVersions).reverse(); } catch { /* no SDK tools */ }
  const signtool = versions.map((version) => join(sdkBin, version, "x64", "signtool.exe")).find((path) => exists(path));
  const missing = [[metadata, "metadata.json"], [dlib, "the Artifact Signing dlib"], [signtool, "signtool.exe"]]
    .filter(([path]) => !path || !exists(path)).map(([, name]) => name);
  if (missing.length) return { missing: `${missing.join(", ")} not in ${directory}` };
  const dotnetRoot = exists(join(directory, "dotnet", "dotnet.exe")) ? join(directory, "dotnet") : null;
  return { directory, signtool, dlib, metadata, dotnetRoot };
}

// The service principal this computer signs as: { path, variables, expires }
// from ~/.edith-release/azure-signing.json, or null when there is none. The
// file holds the AZURE_ variables by name (a certificate's path, never the
// key itself) and "expires", the day its credential ends. It stays beside
// the release key, outside the repository; WINGMAN_SIGNING_IDENTITY names
// another place (the release server's /etc/wingman-release).
export function signingIdentity({ home = homedir(), read = readFileSync, env = process.env } = {}) {
  const path = env.WINGMAN_SIGNING_IDENTITY || join(home, ".edith-release", "azure-signing.json");
  let saved;
  try { saved = JSON.parse(read(path, "utf8").replace(/^\uFEFF/, "")); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`Could not read the signing identity in ${path}: ${error.message}`, { cause: error });
  }
  const variables = Object.fromEntries(IDENTITY_VARIABLES
    .filter((name) => typeof saved?.[name] === "string" && saved[name]).map((name) => [name, saved[name]]));
  if (!variables.AZURE_CLIENT_ID) return null;
  return { path, variables, expires: typeof saved.expires === "string" ? saved.expires : null };
}

// A line to print when the identity's credential has ended or ends within
// 30 days, else "".
export function signingIdentityWarning(identity, now = Date.now()) {
  const ends = Date.parse(identity?.expires ?? "");
  if (Number.isNaN(ends)) return "";
  const days = Math.floor((ends - now) / 86_400_000);
  if (days >= IDENTITY_WARNING_DAYS) return "";
  const when = days < 0 ? `ended on ${identity.expires}` : `ends in ${days} day${days === 1 ? "" : "s"} (${identity.expires})`;
  return `Warning: the signing identity's credential ${when}. Renew it and update ${identity.path}.`;
}

// Environment for SignTool: the dlib's .NET runtime, the signing identity's
// variables unless the environment names an identity itself, and the Azure
// CLI on PATH for AzureCliCredential when this shell started before it was
// installed.
export function signingEnvironment(setup, env = process.env, exists = existsSync, identity = signingIdentity()) {
  const result = env.AZURE_CLIENT_ID ? { ...env } : { ...env, ...identity?.variables };
  if (setup.dotnetRoot) { result.DOTNET_ROOT = setup.dotnetRoot; result.DOTNET_ROOT_X64 = setup.dotnetRoot; }
  const pathKey = Object.keys(result).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const path = result[pathKey] ?? "";
  if (exists(AZURE_CLI_BIN) && !path.toLowerCase().split(delimiter).includes(AZURE_CLI_BIN.toLowerCase())) {
    result[pathKey] = path ? `${AZURE_CLI_BIN}${delimiter}${path}` : AZURE_CLI_BIN;
  }
  return result;
}

export function signArguments(setup, paths) {
  return ["sign", "/fd", "SHA256", "/tr", TIMESTAMP_URL, "/td", "SHA256", "/dlib", setup.dlib, "/dmdf", setup.metadata, ...paths];
}

function runSigntool(setup, args, run, env) {
  const result = run(setup.signtool, args, { encoding: "utf8", windowsHide: true, env, maxBuffer: 16_000_000, timeout: 600_000 });
  return { ok: !result.error && result.status === 0, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() || result.error?.message || "" };
}

// Whether SignTool accepts the file's Authenticode signature (a chain to a
// trusted root under the default Authenticode policy).
export function hasValidSignature(setup, path, { run = spawnSync, env = signingEnvironment(setup) } = {}) {
  return runSigntool(setup, ["verify", "/pa", "/q", path], run, env).ok;
}

// Signs files where they are, in one SignTool run, and checks each signature.
export function signFilesInPlace(paths, setup, { run = spawnSync, env = signingEnvironment(setup) } = {}) {
  if (!paths.length) return;
  const signed = runSigntool(setup, signArguments(setup, paths), run, env);
  if (!signed.ok) throw new Error(`SignTool could not sign ${paths.length} file${paths.length === 1 ? "" : "s"}:\n${signed.output}`);
  for (const path of paths) {
    const verified = runSigntool(setup, ["verify", "/pa", "/q", path], run, env);
    if (!verified.ok) throw new Error(`The signature on ${path} does not verify:\n${verified.output}`);
  }
}

// A signed script is the unsigned one with a signature block appended, and
// the signing tools accept it (chain to a trusted root, timestamp included).
function checkSigned(signer, path, unsigned) {
  const signed = readFileSync(path);
  if (signed.length <= unsigned.length || !signed.subarray(0, unsigned.length).equals(unsigned)) {
    throw new Error(`Signing changed ${path} beyond appending a signature.`);
  }
  if (!signer.verify(path)) throw new Error(`The signature on ${path} does not verify.`);
  return signed;
}

// The PowerShell signing tools on this computer: SignTool on Windows
// (signingSetup), jsign and osslsigncode elsewhere, which sign only as a
// service principal. { missing } names what is not there.
export function scriptSigningSetup({ env = process.env, platform = process.platform, identity = () => signingIdentity({ env }), ...options } = {}) {
  if (platform === "win32") return signingSetup({ env, platform, ...options });
  const setup = jsignSetup({ env, ...options });
  if (setup.missing || env.AZURE_CLIENT_ID || identity()) return setup;
  return { missing: "no signing identity (azure-signing.json; see Code signing in docs/maintaining.md)" };
}

// The environment the setup's tools sign in: for jsign, with an access token
// fetched for the identity (scripts/code-signing-jsign.js).
export async function scriptSigningEnvironment(setup, { env = process.env, identity = signingIdentity({ env }), ...options } = {}) {
  if (setup.backend !== "jsign") return signingEnvironment(setup, env, existsSync, identity);
  const variables = env.AZURE_CLIENT_ID ? Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith("AZURE_"))) : identity?.variables;
  return jsignEnvironment(variables, { env, ...options });
}

// sign(paths) -> { ok, output } and verify(path) -> boolean for the setup's
// tools.
function scriptSigner(setup, run, env) {
  if (setup.backend === "jsign") return jsignSigner(setup, { run, env });
  return {
    sign: (paths) => runSigntool(setup, signArguments(setup, paths), run, env),
    verify: (path) => hasValidSignature(setup, path, { run, env }),
  };
}

// files: [{ path, content }]. Returns the same list with every PowerShell
// script replaced by its signed copy, and { signed, reused } counts. Signed
// copies are kept in cacheDirectory by the unsigned content's SHA-256, so an
// unchanged script keeps the same bytes (and object name) across releases.
export function signScripts(files, setup, { cacheDirectory, run = spawnSync, env = signingEnvironment(setup) } = {}) {
  const targets = files.filter((file) => needsSignature(file.path));
  const signer = scriptSigner(setup, run, env);
  const signedByHash = new Map();
  let reused = 0;
  const work = mkdtempSync(join(tmpdir(), "edith-sign-"));
  try {
    const pending = [];
    for (const file of targets) {
      const key = sha256(file.content);
      if (signedByHash.has(key) || pending.some((item) => item.key === key)) continue;
      const name = `${key}${extname(file.path).toLowerCase()}`;
      const cached = join(cacheDirectory, name);
      if (existsSync(cached)) {
        try { signedByHash.set(key, checkSigned(signer, cached, file.content)); reused += 1; continue; }
        catch { rmSync(cached, { force: true }); }
      }
      const path = join(work, name);
      writeFileSync(path, file.content);
      pending.push({ key, name, path, content: file.content });
    }
    if (pending.length) {
      const signed = signer.sign(pending.map((item) => item.path));
      if (!signed.ok) throw new Error(`${setup.backend === "jsign" ? "jsign" : "SignTool"} could not sign the release's PowerShell scripts:\n${signed.output}`);
      mkdirSync(cacheDirectory, { recursive: true });
      // checkSigned verifies each one.
      for (const item of pending) {
        signedByHash.set(item.key, checkSigned(signer, item.path, item.content));
        copyFileSync(item.path, join(cacheDirectory, item.name));
      }
    }
  } finally { rmSync(work, { recursive: true, force: true }); }
  return {
    files: files.map((file) => (needsSignature(file.path) ? { ...file, content: signedByHash.get(sha256(file.content)) } : file)),
    signed: targets.length, reused,
  };
}
