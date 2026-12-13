// Downloads release files with curl (on Windows, the curl.exe that ships in
// System32). It uses the operating system's TLS and certificate store, so it
// works on networks that inspect HTTPS with a company certificate. Callers
// still verify everything they download (signing.js, the manifest's SHA-256).
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowsSystemTool } from "../windows-system.js";

// curl.exe from System32 on Windows (never one from PATH, the working folder
// or a folder an environment variable names), else curl on PATH; null when
// Windows has none.
export function findCurl({ platform = process.platform, exists = existsSync } = {}) {
  if (platform !== "win32") return "curl";
  const path = windowsSystemTool("curl.exe");
  return exists(path) ? path : null;
}

// Arguments for one download to `output`. HTTPS may only redirect to HTTPS.
// resume: continue from the end of what `output` already holds.
export function curlArgs(url, output, { maxBytes = Infinity, platform = process.platform, resume = false } = {}) {
  const secure = new URL(url).protocol === "https:";
  return [
    "--fail", "--silent", "--show-error", "--location", "--max-redirs", "5",
    "--proto", "=https,http", "--proto-redir", secure ? "=https" : "=https,http",
    "--connect-timeout", "30", "--speed-limit", "1", "--speed-time", "60",
    "--header", "Cache-Control: no-cache",
    // Networks that inspect HTTPS often break Windows' revocation check.
    ...(platform === "win32" ? ["--ssl-revoke-best-effort"] : []),
    ...(Number.isFinite(maxBytes) ? ["--max-filesize", String(maxBytes)] : []),
    ...(resume ? ["--continue-at", "-"] : []),
    "--output", output, url,
  ];
}

// A connection that dropped or stalled part way (7 could not connect, 18
// transfer cut short, 28 stalled, 52 empty reply, 55/56 send/receive failed
// (connection reset), 16/92 HTTP/2 framing): the download continues from
// where it stopped, a few times, after a short wait. 33: the server would not
// continue part way, so that attempt starts the file again.
const INTERRUPTED = new Set([7, 16, 18, 28, 52, 55, 56, 92]);
const RANGE_REFUSED = 33;
export const CURL_ATTEMPTS = 5;
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];

const sizeOf = (path) => { try { return statSync(path).size; } catch { return 0; } };

function waitBeforeRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const done = () => { signal?.removeEventListener("abort", stop); resolve(); };
    const timer = setTimeout(done, ms);
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    signal?.addEventListener("abort", stop, { once: true });
  });
}

// curl's exit code and message as a Wingman error. A missing file carries
// notFound, like the other transports.
export function curlError(url, code, stderr) {
  const detail = String(stderr ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1) ?? `exit ${code}`;
  const { host } = new URL(url);
  const missing = code === 22 && /\b(404|410)\b/.test(detail);
  if (missing) return Object.assign(new Error(`${url} was not found on the update server.`), { notFound: true });
  if (code === 63) return new Error("The download is larger than expected, so it was stopped.");
  if ([35, 53, 54, 58, 59, 60, 66, 77, 80, 83, 90, 91].includes(code)) {
    return new Error(`The secure connection to ${host} failed (${detail}). If the network inspects HTTPS, ask IT whether its certificate is installed in Windows.`);
  }
  if ([5, 6, 7, 28, 56].includes(code)) return new Error(`Could not reach the update server ${host} (${detail}). Try again later.`);
  return new Error(`Downloading from ${host} failed (${detail}).`);
}

// Downloads url to path. onProgress({ received }) is called as it grows.
// A transfer that is interrupted continues where it stopped (INTERRUPTED);
// the caller still checks the whole file's size and SHA-256.
export async function curlDownload(url, path, { curl = findCurl(), maxBytes, signal, onProgress = () => {}, run = spawn, platform = process.platform,
  attempts = CURL_ATTEMPTS, delays = RETRY_DELAYS_MS } = {}) {
  if (!curl) throw new Error("curl.exe was not found in Windows' System32 folder.");
  rmSync(path, { force: true });
  let resume = false;
  for (let attempt = 1; ; attempt++) {
    try {
      return await curlTransfer(url, path, { curl, maxBytes, signal, onProgress, run, platform, resume });
    } catch (error) {
      const retryable = INTERRUPTED.has(error.curlCode) || error.curlCode === RANGE_REFUSED;
      if (signal?.aborted || attempt >= attempts || !retryable) throw error;
      // Already complete (the connection dropped as it closed): the caller's checksum decides.
      if (error.curlCode !== RANGE_REFUSED && Number.isFinite(maxBytes) && sizeOf(path) === maxBytes) {
        onProgress({ received: maxBytes });
        return { size: maxBytes };
      }
      resume = error.curlCode !== RANGE_REFUSED && sizeOf(path) > 0;
      if (!resume) rmSync(path, { force: true });
      await waitBeforeRetry(delays[Math.min(attempt - 1, delays.length - 1)] ?? 0, signal);
    }
  }
}

// One run of curl, writing to (or with resume, appending to) path.
function curlTransfer(url, path, { curl, maxBytes, signal, onProgress, run, platform, resume }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = run(curl, curlArgs(url, path, { maxBytes, platform, resume }), { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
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
    child.once("close", (code) => finish(code === 0 ? null : Object.assign(curlError(url, code, stderr), { curlCode: code })));
  });
}

// A small file (the manifest or its signature) as a Buffer.
export async function curlDownloadBuffer(url, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "wingman-curl-"));
  const path = join(directory, "download");
  try {
    await curlDownload(url, path, options);
    return readFileSync(path);
  } finally {
    // The one file, then the folder only if that left it empty: the update
    // task runs this as SYSTEM, and standard users may add entries to a
    // folder in its temporary folder (C:\Windows\Temp). What someone else
    // put there is left, never walked into (#967). unlink removes a link
    // itself, never what it points to.
    try { unlinkSync(path); } catch { /* not downloaded */ }
    try { rmdirSync(directory); } catch { /* not empty: left */ }
  }
}
