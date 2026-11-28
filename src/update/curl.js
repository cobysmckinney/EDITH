// Downloads release files with curl (on Windows, the curl.exe that ships in
// System32). It uses the operating system's TLS and certificate store, so it
// works on networks that inspect HTTPS with a company certificate. Callers
// still verify everything they download (signing.js, the manifest's SHA-256).
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

// curl.exe from System32 on Windows (never one from PATH or the working
// folder), else curl on PATH; null when Windows has none.
export function findCurl({ env = process.env, platform = process.platform, exists = existsSync } = {}) {
  if (platform !== "win32") return "curl";
  const path = win32.join(env.SystemRoot || env.windir || "C:\\Windows", "System32", "curl.exe");
  return exists(path) ? path : null;
}

// Arguments for one download to `output`. HTTPS may only redirect to HTTPS.
export function curlArgs(url, output, { maxBytes = Infinity, platform = process.platform } = {}) {
  const secure = new URL(url).protocol === "https:";
  return [
    "--fail", "--silent", "--show-error", "--location", "--max-redirs", "5",
    "--proto", "=https,http,ftp", "--proto-redir", secure ? "=https" : "=https,http,ftp",
    "--connect-timeout", "30", "--speed-limit", "1", "--speed-time", "60",
    "--header", "Cache-Control: no-cache",
    // Networks that inspect HTTPS often break Windows' revocation check.
    ...(platform === "win32" ? ["--ssl-revoke-best-effort"] : []),
    ...(Number.isFinite(maxBytes) ? ["--max-filesize", String(maxBytes)] : []),
    "--output", output, url,
  ];
}

// On an FTP server curl exits with 78 for a file that is not there and with 9
// for a folder on the way to it that is not (the server's 550 reply, which
// the Node FTP transport also reads as "not found").
const FTP_NOT_FOUND = [78, 9];

// curl's exit code and message as a Wingman error. A missing file carries
// notFound, like the other transports.
export function curlError(url, code, stderr) {
  const detail = String(stderr ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1) ?? `exit ${code}`;
  const { host, protocol } = new URL(url);
  const missing = protocol === "ftp:" ? FTP_NOT_FOUND.includes(code) : code === 22 && /\b(404|410)\b/.test(detail);
  if (missing) return Object.assign(new Error(`${url} was not found on the update server.`), { notFound: true });
  if (code === 63) return new Error("The download is larger than expected, so it was stopped.");
  if ([35, 53, 54, 58, 59, 60, 66, 77, 80, 83, 90, 91].includes(code)) {
    return new Error(`The secure connection to ${host} failed (${detail}). If the network inspects HTTPS, ask IT whether its certificate is installed in Windows.`);
  }
  if ([5, 6, 7, 28, 56].includes(code)) return new Error(`Could not reach the update server ${host} (${detail}). Try again later.`);
  return new Error(`Downloading from ${host} failed (${detail}).`);
}

// Downloads url to path. onProgress({ received }) is called as it grows.
export function curlDownload(url, path, { curl = findCurl(), maxBytes, signal, onProgress = () => {}, run = spawn, platform = process.platform } = {}) {
  if (!curl) return Promise.reject(new Error("curl.exe was not found in Windows' System32 folder."));
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = run(curl, curlArgs(url, path, { maxBytes, platform }), { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (text) => { if (stderr.length < 4000) stderr += text; });
    const progress = setInterval(() => { try { onProgress({ received: statSync(path).size }); } catch { /* not created yet */ } }, 500);
    const abort = () => child.kill();
    signal?.addEventListener("abort", abort, { once: true });
    const finish = (error) => {
      clearInterval(progress);
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) return reject(signal.reason);
      if (error) return reject(error);
      try { const size = statSync(path).size; onProgress({ received: size }); resolve({ size }); }
      catch (failure) { reject(failure); }
    };
    child.once("error", (error) => finish(new Error(`Could not run curl: ${error.message}`)));
    child.once("close", (code) => finish(code === 0 ? null : curlError(url, code, stderr)));
  });
}

// A small file (the manifest or its signature) as a Buffer.
export async function curlDownloadBuffer(url, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "edith-curl-"));
  try {
    const path = join(directory, "download");
    await curlDownload(url, path, options);
    return readFileSync(path);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
