import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { curlArgs, curlDownload, curlDownloadBuffer, curlError, findCurl } from "../src/update/curl.js";
import { channelManifest, downloadRelease } from "../src/update/updater.js";
import { updateDownloads } from "../src/desktop/updates.js";

const curl = findCurl();
const usable = Boolean(curl) && spawnSync(curl, ["--version"]).status === 0;

async function server(files) {
  const instance = http.createServer((request, response) => {
    const body = files[request.url];
    if (request.url === "/moved") { response.writeHead(302, { location: "/pub/edith/latest.json" }); return response.end(); }
    if (!body) { response.writeHead(404); return response.end(); }
    response.writeHead(200, { "content-length": body.length });
    response.end(body);
  });
  await new Promise((resolve) => instance.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${instance.address().port}`, close: () => instance.close() };
}

// A small FTP server for the commands curl sends: files maps full paths to
// Buffers, and only the folders on the way to them exist.
async function ftpServer(t, files, { login = true } = {}) {
  const folders = new Set(["/"]);
  for (const path of Object.keys(files)) path.split("/").slice(1, -1).reduce((folder, name) => { folders.add(`${folder}/${name}`); return `${folder}/${name}`; }, "");
  const open = new Set();
  const instance = net.createServer((control) => {
    let listener = null, data = null, folder = "/";
    const reply = (text) => control.write(`${text}\r\n`);
    const full = (name) => (name.startsWith("/") ? name : `${folder === "/" ? "" : folder}/${name}`);
    const passive = () => new Promise((ready) => {
      listener?.close();
      listener = net.createServer((socket) => { socket.on("error", () => {}); data = socket; });
      listener.listen(0, "127.0.0.1", () => ready(listener.address().port));
    });
    open.add(control);
    control.on("error", () => {});
    control.on("close", () => { open.delete(control); listener?.close(); data?.destroy(); });
    reply("220 ready");
    let buffer = "";
    control.on("data", async (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const [verb, ...rest] = buffer.slice(0, end).split(" ");
        buffer = buffer.slice(end + 2);
        const path = full(rest.join(" "));
        if (verb === "USER") reply("331 Password please");
        else if (verb === "PASS") reply(login ? "230 Logged in" : "530 Login incorrect");
        else if (verb === "PWD") reply(`257 "${folder}" is the current folder`);
        else if (verb === "CWD") { if (folders.has(path)) { folder = path; reply("250 OK"); } else reply("550 Failed to change directory."); }
        else if (verb === "TYPE") reply("200 Binary");
        else if (verb === "SIZE") reply(files[path] ? `213 ${files[path].length}` : "550 Could not get file size.");
        else if (verb === "EPSV") reply(`229 Entering Extended Passive Mode (|||${await passive()}|)`);
        else if (verb === "RETR" && files[path]) {
          reply("150 Here it comes");
          while (!data) await new Promise((wait) => setTimeout(wait, 5));
          data.end(files[path], () => { reply("226 Done"); data = null; });
        } else if (verb === "RETR") reply("550 Failed to open file.");
        else if (verb === "QUIT") { reply("221 Bye"); control.end(); }
        else reply("500 Unknown");
      }
    });
  });
  await new Promise((resolve) => instance.listen(0, "127.0.0.1", resolve));
  t.after(() => { instance.close(); for (const control of open) control.destroy(); });
  return { base: `ftp://127.0.0.1:${instance.address().port}` };
}

test("curl.exe comes from System32 only, and HTTPS may only redirect to HTTPS", () => {
  assert.equal(findCurl({ platform: "win32", env: { SystemRoot: "C:\\Windows" }, exists: () => true }), "C:\\Windows\\System32\\curl.exe");
  assert.equal(findCurl({ platform: "win32", env: { SystemRoot: "C:\\Windows" }, exists: () => false }), null);
  const secure = curlArgs("https://ftp.example/pub/edith/latest.json", "out", { maxBytes: 100, platform: "win32" });
  assert.deepEqual(secure.slice(secure.indexOf("--proto-redir"), secure.indexOf("--proto-redir") + 2), ["--proto-redir", "=https"]);
  assert.ok(secure.includes("--ssl-revoke-best-effort") && secure.includes("--fail"));
  assert.deepEqual(secure.slice(secure.indexOf("--max-filesize"), secure.indexOf("--max-filesize") + 2), ["--max-filesize", "100"]);
  assert.equal(curlArgs("https://x.example/a", "out", { platform: "linux" }).includes("--ssl-revoke-best-effort"), false);
  assert.equal(curlError("https://x.example/a", 22, "curl: (22) The requested URL returned error: 404").notFound, true);
  assert.match(curlError("https://x.example/a", 60, "curl: (60) schannel: SEC_E_UNTRUSTED_ROOT").message, /secure connection.*IT/);
  assert.match(curlError("https://x.example/a", 7, "curl: (7) Failed to connect").message, /Could not reach the update server x\.example/);
  // FTP: a missing file (78) or folder (9) is "not found"; anything else, and the same codes over HTTPS, is an error.
  assert.equal(curlError("ftp://x.example/content/channels/beta.json", 78, "curl: (78) The file does not exist").notFound, true);
  assert.equal(curlError("ftp://x.example/content/channels/beta.json", 9, "curl: (9) Server denied you to change to the given directory").notFound, true);
  assert.equal(curlError("ftp://x.example/a", 67, "curl: (67) Access denied: 530").notFound, undefined);
  assert.equal(curlError("https://x.example/a", 78, "curl: (78) odd").notFound, undefined);
  assert.equal(curlError("ftp://x.example/a", 22, "curl: (22) 404").notFound, undefined);
});

test("the desktop downloads updates with curl.exe on Windows and falls back to fetch without it", () => {
  assert.equal(updateDownloads({ platform: "win32", curl: "C:\\Windows\\System32\\curl.exe" }).via, "curl");
  assert.equal(updateDownloads({ platform: "win32", curl: null }).via, "fetch");
  assert.equal(updateDownloads({ platform: "linux" }).via, "fetch");
});

test("curl downloads files, reports missing ones and stops oversized ones", { skip: !usable && "curl is not available" }, async (t) => {
  const manifest = Buffer.from('{"version":"4.4.0"}');
  const site = await server({ "/pub/edith/latest.json": manifest, "/big.bin": Buffer.alloc(50_000, 1) });
  t.after(() => site.close());
  assert.deepEqual(await curlDownloadBuffer(`${site.base}/pub/edith/latest.json`, { curl }), manifest);
  assert.deepEqual(await curlDownloadBuffer(`${site.base}/moved`, { curl }), manifest, "redirects are followed");
  await assert.rejects(curlDownloadBuffer(`${site.base}/pub/edith/missing.json`, { curl }), (error) => error.notFound === true);
  await assert.rejects(curlDownloadBuffer(`${site.base}/big.bin`, { curl, maxBytes: 1000 }), /larger than expected/);
});

test("curl reports a file or folder missing from an FTP server as not found", { skip: !usable && "curl is not available" }, async (t) => {
  const manifest = Buffer.from('{"version":"5.2.0"}');
  const site = await ftpServer(t, { "/content/channels/stable.json": manifest });
  const download = (url, options) => curlDownloadBuffer(url, { ...options, curl });
  assert.deepEqual(await download(`${site.base}/content/channels/stable.json`, { maxBytes: 1000 }), manifest);
  await assert.rejects(download(`${site.base}/content/channels/beta.json`, { maxBytes: 1000 }), (error) => error.notFound === true, "the file is missing");
  await assert.rejects(download(`${site.base}/mirror/channels/beta.json`, { maxBytes: 1000 }), (error) => error.notFound === true, "its folder is missing");
  // So a server without a beta channel reads as one, not as a failed check.
  assert.equal(await channelManifest("beta", { baseUrl: `${site.base}/content/`, download }), null);
  const closed = await ftpServer(t, { "/content/channels/stable.json": manifest }, { login: false });
  await assert.rejects(download(`${closed.base}/content/channels/stable.json`, { maxBytes: 1000 }), (error) => !error.notFound && /Downloading from/.test(error.message), "a refused login is an error");
});

test("a release downloaded with curl is checked against the signed size and SHA-256 before it is kept", { skip: !usable && "curl is not available" }, async (t) => {
  const zip = Buffer.alloc(300_000, 7);
  const site = await server({ "/pub/edith/Wingman-4.4.0-abc.zip": zip });
  const directory = mkdtempSync(join(tmpdir(), "edith-curl-release-"));
  t.after(() => { site.close(); rmSync(directory, { recursive: true, force: true }); });
  const manifest = { file: "Wingman-4.4.0-abc.zip", size: zip.length, sha256: createHash("sha256").update(zip).digest("hex") };
  const progress = [];
  const downloadFile = (url, path, options) => curlDownload(url, path, { ...options, curl });
  await downloadRelease(manifest, join(directory, "release.zip"), { baseUrl: `${site.base}/pub/edith/`, downloadFile, onProgress: (p) => progress.push(p) });
  assert.deepEqual(readFileSync(join(directory, "release.zip")), zip);
  assert.deepEqual(progress.at(-1), { phase: "downloading", received: zip.length, total: zip.length });
  await assert.rejects(downloadRelease({ ...manifest, sha256: "0".repeat(64) }, join(directory, "tampered.zip"), { baseUrl: `${site.base}/pub/edith/`, downloadFile }),
    /did not match its signed checksum/);
  assert.equal(existsSync(join(directory, "tampered.zip")) || existsSync(join(directory, "tampered.zip.part")), false);
});

// Serves body, resetting the connection part way through the first `drops`
// responses. ranges: honour "Range: bytes=N-" with a 206.
async function flakyServer(t, body, { drops = 1, ranges = true } = {}) {
  const requests = [];
  const instance = http.createServer((request, response) => {
    const start = ranges ? Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? "")?.[1] ?? 0) : 0;
    requests.push({ range: request.headers.range ?? null });
    const part = body.subarray(start);
    response.writeHead(start ? 206 : 200, { "content-length": part.length, ...(start ? { "content-range": `bytes ${start}-${body.length - 1}/${body.length}` } : {}) });
    if (requests.length > drops) return response.end(part);
    response.write(part.subarray(0, Math.floor(part.length / 3)), () => setTimeout(() => request.socket.resetAndDestroy(), 50));
  });
  await new Promise((resolve) => instance.listen(0, "127.0.0.1", resolve));
  t.after(() => instance.close());
  return { url: `http://127.0.0.1:${instance.address().port}/objects/a`, requests };
}

test("a curl download that is reset part way continues where it stopped", { skip: !usable && "curl is not available" }, async (t) => {
  const body = Buffer.from(Array.from({ length: 400_000 }, (_, index) => index % 251));
  const directory = mkdtempSync(join(tmpdir(), "edith-curl-resume-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const site = await flakyServer(t, body, { drops: 2 });
  await curlDownload(site.url, join(directory, "a"), { curl, maxBytes: body.length, delays: [0] });
  assert.deepEqual(readFileSync(join(directory, "a")), body);
  assert.equal(site.requests.length, 3);
  assert.equal(site.requests[0].range, null);
  assert.match(site.requests[1].range, /^bytes=\d+-$/, "the second attempt asks for the rest");

  // A server that will not continue part way: the file is fetched again whole.
  const whole = await flakyServer(t, body, { drops: 1, ranges: false });
  await curlDownload(whole.url, join(directory, "b"), { curl, maxBytes: body.length, delays: [0] });
  assert.deepEqual(readFileSync(join(directory, "b")), body);

  // It gives up after the last attempt with the usual message.
  const broken = await flakyServer(t, body, { drops: 99 });
  await assert.rejects(curlDownload(broken.url, join(directory, "c"), { curl, maxBytes: body.length, attempts: 3, delays: [0] }), /Could not reach the update server/);
  assert.equal(broken.requests.length, 3);
});
