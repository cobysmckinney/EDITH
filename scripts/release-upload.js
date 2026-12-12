// Uploads to the release server over FTPS with curl (scripts/release-ftp.js).
// Release files are named by content and go up as they are. A channel's
// manifest and its signature go live together (goLive): both are uploaded
// under temporary names and then renamed, the .json last, so a client never
// reads a new manifest with the old signature or the other way round while
// one of them is still being written (#725).
import { spawnSync } from "node:child_process";

// A value inside double quotes in a curl config file: backslash and quote
// are its escape characters.
const curlQuoted = (value) => value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');

// curl arguments for one upload. --ssl-reqd: the login and the files go over
// TLS (explicit FTPS) or not at all; the account and password come on stdin.
// --tls-max 1.2: over TLS 1.3 the server answers 426 to most uploads above
// about 16 KB (seen 2026-11-30, every attempt for some files); TLS 1.2 works.
// after: FTP commands sent once the file is stored, in the folder it was
// stored in (curl -Q with a leading "-"); curl runs them only when the upload
// worked, and fails when one of them does.
export function uploadArgs(localPath, remoteUrl, { after = [] } = {}) {
  return ["--fail", "--silent", "--show-error", "--ssl-reqd", "--tls-max", "1.2", "--ftp-create-dirs",
    ...after.flatMap((command) => ["-Q", `-${command}`]), "-K", "-", "-T", localPath, remoteUrl];
}

// The server drops about one data transfer in a hundred (curl error 18,
// reply 426); sending the same file again replaces it whole.
export const UPLOAD_ATTEMPTS = 3;

// run: spawnSync, or a stand-in in tests.
export function uploadFile(localPath, remoteUrl, credentials, { attempts = UPLOAD_ATTEMPTS, after = [], run = spawnSync, log = console.log } = {}) {
  let failure = "";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = run("curl", uploadArgs(localPath, remoteUrl, { after }),
      { input: credentials, encoding: "utf8", stdio: ["pipe", "inherit", "pipe"] });
    if (!result.error && result.status === 0) return;
    failure = (result.error?.message || result.stderr || `curl exit ${result.status}`).trim();
    if (attempt < attempts) log(`  attempt ${attempt} failed (${failure}); retrying...`);
  }
  throw new Error(failure);
}

// The upload account as a curl config line, for curl's stdin.
export function uploadCredentials(env = process.env) {
  const user = env.EDITH_FTP_USER, password = env.EDITH_FTP_PASSWORD;
  if (!user || !password) throw new Error("Set EDITH_FTP_USER and EDITH_FTP_PASSWORD for the upload account.");
  return `user = "${curlQuoted(user)}:${curlQuoted(password)}"\n`;
}

const withSlash = (url) => (url.endsWith("/") ? url : `${url}/`);

// The temporary names a channel's manifest and signature are uploaded under.
export function temporaryManifestNames(channel, suffix) {
  return { sig: `${channel}.json.sig.${suffix}`, json: `${channel}.json.${suffix}` };
}

// Makes a signed manifest live: the signature and then the manifest are
// uploaded under temporary names in channels/, and the upload of the
// manifest ends with the two renames, the signature first and the manifest
// last. A rename replaces the live file in one step. An attempt that fails
// sends both files again, so a retry never depends on what the failed one
// left. files: { json, sig }, the local paths.
export function goLive(url, channel, files, credentials, { run = spawnSync, log = console.log, suffix = `part-${Date.now()}-${process.pid}` } = {}) {
  const base = `${withSlash(url)}channels/`;
  const temporary = temporaryManifestNames(channel, suffix);
  const renames = [`RNFR ${temporary.sig}`, `RNTO ${channel}.json.sig`, `RNFR ${temporary.json}`, `RNTO ${channel}.json`];
  let failure = null;
  for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt += 1) {
    try {
      uploadFile(files.sig, `${base}${temporary.sig}`, credentials, { attempts: 1, run, log });
      uploadFile(files.json, `${base}${temporary.json}`, credentials, { attempts: 1, after: renames, run, log });
      return;
    } catch (error) {
      failure = error;
      if (attempt < UPLOAD_ATTEMPTS) log(`  attempt ${attempt} failed (${error.message}); sending channels/${channel}.json again...`);
    }
  }
  throw new Error(`channels/${channel}.json did not go live: ${failure.message}`);
}

// Checks that the upload account may rename a file over another one, which
// goLive needs: a probe file is uploaded and renamed twice to the same name
// (the second rename replaces the first), then deleted. local: a small file.
export function checkRename(url, local, credentials, { run = spawnSync, log = console.log, suffix = `part-${Date.now()}-${process.pid}` } = {}) {
  const base = `${withSlash(url)}channels/`;
  const probe = ".wingman-release-check";
  for (const [index, extra] of [[1, []], [2, [`DELE ${probe}`]]]) {
    const temporary = `${probe}.${suffix}-${index}`;
    try { uploadFile(local, `${base}${temporary}`, credentials, { after: [`RNFR ${temporary}`, `RNTO ${probe}`, ...extra], run, log }); }
    catch (error) {
      throw new Error(`The upload account could not ${index === 1 ? "rename a file" : "rename a file over another one, then delete it,"} in channels/ (${error.message}), so a manifest cannot go live in one step.`);
    }
  }
  log("  renames replace a file in one step: manifests go live atomically");
}
