// Downloads release files over HTTPS/HTTP (fetch) or FTP (ftp.js), chosen by
// the address. Every caller still verifies what it receives (signing.js);
// the transport only enforces limits, timeouts and cancellation.
import { ftpRetrieve } from "./ftp.js";

export const DOWNLOAD_IDLE_MS = 30_000;
const MAX_REDIRECTS = 5;

function notFound(url) {
  return Object.assign(new Error(`${url} was not found on the update server.`), { notFound: true });
}

// An idle timer restarted on every chunk, combined with the caller's signal.
function idleDeadline(signal, idleMs) {
  const controller = new AbortController();
  let timer = null;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new DOMException(`The update server sent nothing for ${Math.round(idleMs / 1000)} seconds.`, "TimeoutError")), idleMs);
    timer.unref?.();
  };
  touch();
  return { signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal, touch, dispose: () => clearTimeout(timer) };
}

// Follows redirects by hand so HTTPS is never downgraded to HTTP. A fetch
// that cannot hand back a redirect (Electron's net.fetch) follows them
// itself, and the final address is checked instead.
async function fetchFollowing(url, signal, fetchImpl, followsRedirects = false) {
  if (followsRedirects) {
    const response = await fetchImpl(String(url), { redirect: "follow", signal, headers: { "Cache-Control": "no-cache" } });
    const final = response.url ? new URL(response.url) : new URL(url);
    if (new URL(url).protocol === "https:" && final.protocol !== "https:") {
      await response.body?.cancel();
      throw new Error("The update server redirected from HTTPS to an insecure address; refused.");
    }
    return response;
  }
  let current = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetchImpl(current, { redirect: "manual", signal, headers: { "Cache-Control": "no-cache" } });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const next = new URL(response.headers.get("location") ?? "", current);
    if (current.protocol === "https:" && next.protocol !== "https:") throw new Error("The update server redirected from HTTPS to an insecure address; refused.");
    if (!["https:", "http:"].includes(next.protocol)) throw new Error("The update server redirected to an unsupported address.");
    current = next;
  }
  throw new Error("The update server redirected too many times.");
}

const UNREACHABLE = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH|certificate|CERT_/;
// A kept-alive connection the server already closed fails like this before
// any response; asking again opens a fresh connection.
const STALE_CONNECTION = /ECONNRESET|EPIPE|UND_ERR_SOCKET|other side closed/;

async function fetchOnce(url, signal, fetchImpl, followsRedirects) {
  try { return await fetchFollowing(url, signal, fetchImpl, followsRedirects); }
  catch (error) {
    if (signal.aborted || !STALE_CONNECTION.test(`${error.cause?.code ?? ""} ${error.cause?.message ?? ""}`)) throw error;
    return fetchFollowing(url, signal, fetchImpl, followsRedirects);
  }
}

// fetchImpl: the desktop app passes Electron's net.fetch (with
// followsRedirects), which uses Windows' certificates and proxy settings.
async function httpRetrieve(url, onChunk, { maxBytes = Infinity, timeoutMs = DOWNLOAD_IDLE_MS, signal, fetchImpl = fetch, followsRedirects = false } = {}) {
  const deadline = idleDeadline(signal, timeoutMs);
  try {
    let response;
    try { response = await fetchOnce(url, deadline.signal, fetchImpl, followsRedirects); }
    catch (error) {
      if (deadline.signal.aborted) throw deadline.signal.reason;
      const cause = `${error.cause?.code ?? ""} ${error.cause?.message ?? error.message}`;
      if (/CERT|certificate|self[- ]signed|issuer/i.test(cause)) {
        throw new Error(`The update server's certificate is not trusted on this computer (${cause.trim()}). This usually means the network inspects HTTPS ` +
          "with a company certificate. Wingman trusts the Windows certificate store, so ask IT to install the company root certificate there.", { cause: error });
      }
      if (UNREACHABLE.test(cause)) throw new Error(`Could not reach the update server ${new URL(url).host}: ${cause.trim()}. Try again later.`, { cause: error });
      throw error;
    }
    if (response.status === 404 || response.status === 410) { await response.body?.cancel(); throw notFound(url); }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`The update server answered HTTP ${response.status} for ${url}.`); }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) { await response.body?.cancel(); throw new Error(`The download is larger than expected (${declared} bytes).`); }
    let received = 0;
    for await (const chunk of response.body ?? []) {
      deadline.touch();
      received += chunk.length;
      if (received > maxBytes) throw new Error(`The download is larger than expected (over ${maxBytes} bytes).`);
      onChunk(Buffer.from(chunk));
    }
    return received;
  } catch (error) {
    throw deadline.signal.aborted && !signal?.aborted ? deadline.signal.reason : error;
  } finally { deadline.dispose(); }
}

// Streams url to onChunk(buffer). Rejects with error.notFound for a missing
// file, beyond maxBytes, on a timeout or on cancellation.
export async function retrieve(url, onChunk, options = {}) {
  const { protocol } = new URL(url);
  if (protocol === "https:" || protocol === "http:") return httpRetrieve(url, onChunk, options);
  if (protocol === "ftp:") {
    try { return await ftpRetrieve(url, onChunk, options); }
    catch (error) { throw error.ftpCode === 550 ? notFound(url) : error; }
  }
  throw new Error("Update addresses must start with https://, http:// or ftp://.");
}

export async function downloadBuffer(url, options = {}) {
  const chunks = [];
  await retrieve(url, (chunk) => chunks.push(chunk), options);
  return Buffer.concat(chunks);
}
