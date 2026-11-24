import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ftpDownloadBuffer, passivePort } from "../src/update/ftp.js";
import { downloadBuffer } from "../src/update/transport.js";
import { generateReleaseKeyPair, signRelease, verifyRelease } from "../src/update/signing.js";
import { RELEASE_PUBLIC_KEYS } from "../src/update/release-key.js";
import { currentRelease, isNewer, parseManifest, sameCommit } from "../src/update/release.js";
import { checkForUpdate, downloadRelease, installBlocker, launchApply, lockFingerprint, stageRelease } from "../src/update/updater.js";
import { applyUpdate } from "../scripts/apply-update.js";
import { createUpdateController } from "../src/desktop/updates.js";

// A small anonymous FTP server: files maps paths to Buffers.
async function fakeFtp(files, { epsv = true } = {}) {
  const commands = [];
  const server = net.createServer((control) => {
    let dataServer = null, dataSocket = null;
    const reply = (text) => control.write(`${text}\r\n`);
    const openData = () => new Promise((resolve) => {
      // The client resets the data connection when it stops a download early.
      dataServer = net.createServer((socket) => { socket.on("error", () => {}); dataSocket = socket; });
      dataServer.listen(0, "127.0.0.1", () => resolve(dataServer.address().port));
    });
    control.write("220-Welcome to the fixture\r\n220 ready\r\n");
    let buffer = "";
    control.on("data", async (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        const [verb, ...rest] = line.split(" ");
        commands.push(verb);
        if (verb === "USER") reply("331 Password please");
        else if (verb === "PASS") reply("230 Logged in");
        else if (verb === "TYPE") reply("200 Binary");
        else if (verb === "EPSV") epsv ? reply(`229 Entering Extended Passive Mode (|||${await openData()}|)`) : reply("500 Unknown");
        else if (verb === "PASV") { const port = await openData(); reply(`227 Entering Passive Mode (10,0,0,9,${port >> 8},${port & 255})`); }
        else if (verb === "RETR") {
          const content = files[rest.join(" ")];
          if (!content) { reply("550 Failed to open file."); dataServer?.close(); continue; }
          reply("150 Here it comes");
          while (!dataSocket) await new Promise((resolve) => setTimeout(resolve, 5));
          dataSocket.end(content, () => { reply("226 Done"); dataServer.close(); dataSocket = null; });
        } else if (verb === "QUIT") { reply("221 Bye"); control.end(); }
      }
    });
    control.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `ftp://127.0.0.1:${server.address().port}`, commands, close: () => server.close() };
}

test("the FTP client downloads in binary, falls back to PASV on the control host, and enforces limits", async () => {
  const payload = Buffer.from(Array.from({ length: 70_000 }, (_, index) => index % 256));
  const server = await fakeFtp({ "/pub/file.bin": payload, "/pub/small.txt": Buffer.from("hello") }, { epsv: false });
  try {
    assert.deepEqual(await ftpDownloadBuffer(`${server.url}/pub/file.bin`), payload);
    assert.ok(server.commands.includes("PASV"), "EPSV refused, so PASV was used (its 10.0.0.9 address is ignored)");
    await assert.rejects(ftpDownloadBuffer(`${server.url}/pub/file.bin`, { maxBytes: 1000 }), /larger than expected/);
    await assert.rejects(ftpDownloadBuffer(`${server.url}/pub/missing.txt`), /550 Failed to open file/);
    await assert.rejects(ftpDownloadBuffer("http://example.invalid/x"), /ftp:\/\//);
  } finally { server.close(); }
  // A closed port reads as an unreachable server, not a raw socket error.
  const closed = net.createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const port = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  await assert.rejects(ftpDownloadBuffer(`ftp://127.0.0.1:${port}/x`), /Could not reach the update server 127\.0\.0\.1: it refused the connection/);
  assert.equal(passivePort({ code: 229, text: "Entering Extended Passive Mode (|||21001|)" }), 21001);
  assert.equal(passivePort({ code: 227, text: "Entering Passive Mode (1,2,3,4,82,9)" }), 82 * 256 + 9);
});

test("HTTP downloads stream with limits, report missing files, and never downgrade HTTPS", async (t) => {
  const payload = Buffer.alloc(200_000, 7);
  const server = http.createServer((request, response) => {
    if (request.url === "/pub/file.bin") return response.end(payload);
    if (request.url === "/old") { response.writeHead(308, { location: "/pub/file.bin" }); return response.end(); }
    response.writeHead(404); response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await downloadBuffer(`${base}/pub/file.bin`), payload);
  assert.deepEqual(await downloadBuffer(`${base}/old`), payload, "redirects within HTTP are followed");
  await assert.rejects(downloadBuffer(`${base}/pub/file.bin`, { maxBytes: 1000 }), /larger than expected/);
  await assert.rejects(downloadBuffer(`${base}/missing`), (error) => error.notFound === true);
  const downgrade = async () => new Response(null, { status: 302, headers: { location: "http://evil.invalid/latest.json" } });
  await assert.rejects(downloadBuffer("https://ftp.example/latest.json", { fetchImpl: downgrade }), /insecure address/);
  await assert.rejects(downloadBuffer("file:///etc/passwd"), /https:\/\/, http:\/\/ or ftp:\/\//);
  // A stale kept-alive connection is retried once on a fresh one.
  let attempts = 0;
  const stale = async () => {
    if (attempts++ === 0) throw new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
    return new Response("fresh");
  };
  assert.equal((await downloadBuffer("https://ftp.example/latest.json", { fetchImpl: stale })).toString(), "fresh");
  assert.equal(attempts, 2);
});

const keys = generateReleaseKeyPair();
const stamp = { version: "4.3.0", commit: "abcdef123456", releasedAt: "2026-11-25T10:00:00Z" };
function release(zip, overrides = {}) {
  const manifest = { format: 1, name: "EDITH", ...stamp, file: `EDITH-4.3.0-${stamp.commit}.zip`, size: zip.length,
    sha256: createHash("sha256").update(zip).digest("hex"), notes: "Faster replies", ...overrides };
  const bytes = Buffer.from(JSON.stringify(manifest));
  return { manifest, bytes, signature: signRelease(bytes, keys.privateKey) };
}

test("only releases signed by a trusted key verify, and manifests are validated", () => {
  const { bytes, signature } = release(Buffer.from("zip"));
  assert.equal(verifyRelease(bytes, signature, [keys.publicKey]), true);
  assert.equal(verifyRelease(Buffer.from(bytes.toString().replace("Faster", "Evil")), signature, [keys.publicKey]), false);
  assert.equal(verifyRelease(bytes, signature, RELEASE_PUBLIC_KEYS), false, "a different key is not trusted");
  assert.equal(verifyRelease(bytes, "not base64!", [keys.publicKey]), false);
  assert.equal(RELEASE_PUBLIC_KEYS.length >= 1, true, "the app ships a release key");
  assert.equal(parseManifest(bytes).version, "4.3.0");
  assert.throws(() => parseManifest(Buffer.from(JSON.stringify({ ...JSON.parse(bytes), file: "../evil.zip" }))), /invalid values/);
  assert.throws(() => parseManifest(Buffer.from("{")), /not valid JSON/);
  assert.equal(sameCommit("abcdef1", "abcdef123456"), true);
  assert.equal(isNewer({ commit: "bbbbbbb", releasedAt: "2026-11-25T00:00:00Z" }, { commit: "aaaaaaa", releasedAt: "2026-11-24T00:00:00Z" }), true);
  assert.equal(isNewer({ commit: "bbbbbbb", releasedAt: "2026-11-23T00:00:00Z" }, { commit: "aaaaaaa", releasedAt: "2026-11-24T00:00:00Z" }), false, "never a downgrade");
  assert.equal(isNewer({ commit: "aaaaaaa1", releasedAt: "2026-11-25T00:00:00Z" }, { commit: "aaaaaaa", releasedAt: "2026-11-24T00:00:00Z" }), false);
});

function installedCopy(root, { commit = "0123456789ab", releasedAt = "2026-11-24T00:00:00Z", lock = "lock-v1" } = {}) {
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "4.2.1" }));
  writeFileSync(join(root, "release.json"), JSON.stringify({ version: "4.2.1", commit, releasedAt }));
  writeFileSync(join(root, "package-lock.json"), lock);
  writeFileSync(join(root, "src", "main.js"), "// old");
  writeFileSync(join(root, "scripts", "apply-update.js"), readFileSync(new URL("../scripts/apply-update.js", import.meta.url)));
}

test("checking the server finds a newer signed release and refuses an unsigned one", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  installedCopy(root);
  const zip = Buffer.from("zip bytes");
  const { bytes, signature } = release(zip);
  const server = await fakeFtp({ "/pub/edith/latest.json": bytes, "/pub/edith/latest.json.sig": Buffer.from(signature) });
  t.after(() => server.close());
  const env = { EDITH_NODE: process.execPath };
  const result = await checkForUpdate({ root, baseUrl: `${server.url}/pub/edith/`, publicKeys: [keys.publicKey], env });
  assert.equal(result.available, true);
  assert.equal(result.latest.version, "4.3.0");
  assert.equal(result.current.commit, "0123456789ab");
  assert.equal(result.blocker, null);
  await assert.rejects(checkForUpdate({ root, baseUrl: `${server.url}/pub/edith/`, publicKeys: RELEASE_PUBLIC_KEYS, env }), /not signed by the EDITH release key/);
  await assert.rejects(checkForUpdate({ root, baseUrl: `${server.url}/pub/empty/`, publicKeys: [keys.publicKey], env }), /No EDITH release has been published/);
  // The same release over HTTP, then downloaded and verified in full.
  const web = http.createServer((request, response) => {
    const files = { "/pub/edith/latest.json": bytes, "/pub/edith/latest.json.sig": Buffer.from(signature), [`/pub/edith/${result.latest.file}`]: zip };
    if (files[request.url]) return response.end(files[request.url]);
    response.writeHead(404); response.end();
  });
  await new Promise((resolve) => web.listen(0, "127.0.0.1", resolve));
  t.after(() => web.close());
  const baseUrl = `http://127.0.0.1:${web.address().port}/pub/edith/`;
  const overHttp = await checkForUpdate({ root, baseUrl, publicKeys: [keys.publicKey], env });
  assert.equal(overHttp.available, true);
  await downloadRelease(overHttp.latest, join(root, "release.zip"), { baseUrl });
  assert.deepEqual(readFileSync(join(root, "release.zip")), zip);
  await assert.rejects(checkForUpdate({ root, baseUrl: baseUrl.replace("edith", "none"), publicKeys: [keys.publicKey], env }), /No EDITH release has been published/);
  assert.match(installBlocker({ checkout: true }, env), /git checkout/);
  assert.match(installBlocker({ checkout: false }, {}), /shortcut/);
  assert.equal(currentRelease(root).checkout, false);
});

test("a download that does not match the signed checksum is discarded", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "edith-update-download-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { manifest } = release(Buffer.from("expected bytes"));
  const retrieve = async (_url, onChunk) => { onChunk(Buffer.from("tampered bytes")); };
  await assert.rejects(downloadRelease(manifest, join(directory, "r.zip"), { baseUrl: "ftp://x/", retrieve }), /did not match its signed checksum/);
  assert.equal(existsSync(join(directory, "r.zip")) || existsSync(join(directory, "r.zip.part")), false);
});

// A staged release as the zip would unpack it.
function fakeExtract({ lock = "lock-v1", commit = stamp.commit } = {}) {
  return (_archive, destination) => {
    const root = join(destination, "EDITH");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "main.js"), "// new");
    writeFileSync(join(root, "src", "added.js"), "// added");
    writeFileSync(join(root, "package-lock.json"), lock);
    writeFileSync(join(root, "release.json"), JSON.stringify({ ...stamp, commit }));
  };
}

test("staging downloads, verifies and unpacks; dependencies are installed only when the lockfile changed", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-stage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  installedCopy(join(root, "app"));
  const zip = Buffer.from("zip bytes");
  const { manifest } = release(zip);
  const retrieve = async (_url, onChunk) => { onChunk(zip); };
  const installs = [];
  const options = { root: join(root, "app"), updatesDir: join(root, "updates"), env: { EDITH_NODE: process.execPath }, baseUrl: "ftp://x/", retrieve,
    install: (directory) => installs.push(directory) };
  const same = await stageRelease(manifest, { ...options, extract: fakeExtract() });
  assert.equal(same.replaceModules, false);
  assert.equal(installs.length, 0);
  assert.ok(existsSync(join(same.source, "src", "added.js")));
  const changed = await stageRelease(manifest, { ...options, extract: fakeExtract({ lock: "lock-v2" }) });
  assert.equal(changed.replaceModules, true);
  assert.deepEqual(installs, [changed.source]);
  await assert.rejects(stageRelease(manifest, { ...options, extract: fakeExtract({ commit: "ffffffffffff" }) }), /expected EDITH files/);
});

test("applying replaces files and dependencies, records the result and restarts; a failure restores everything", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-apply-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, "app");
  installedCopy(target);
  mkdirSync(join(target, "node_modules", "old-dep"), { recursive: true });
  fakeExtract({ lock: "lock-v2" })(null, root);
  const staged = join(root, "EDITH");
  mkdirSync(join(staged, "node_modules", "new-dep"), { recursive: true });
  const starts = [];
  const start = (command, args) => { starts.push([command, ...args]); return { unref() {} }; };
  const plan = { source: staged, target, pids: [123456], node: process.execPath, replaceModules: true,
    backupDir: join(root, "backup"), resultPath: join(root, "result.json"), from: "0123456789ab", to: stamp.commit };
  let checks = 0;
  const result = await applyUpdate(plan, { start, running: () => checks++ < 2 });
  assert.equal(result.ok, true, result.error);
  assert.equal(readFileSync(join(target, "src", "main.js"), "utf8"), "// new");
  assert.ok(existsSync(join(target, "src", "added.js")));
  assert.ok(existsSync(join(target, "node_modules", "new-dep")) && !existsSync(join(target, "node_modules", "old-dep")));
  assert.equal(JSON.parse(readFileSync(plan.resultPath, "utf8")).ok, true);
  assert.deepEqual(starts[0].slice(1), [join(target, "src", "main.js"), "desktop"]);

  // A failure part-way (a file where the copy needs a folder) is rolled back.
  installedCopy(target);
  writeFileSync(join(target, "src", "main.js"), "// old");
  const broken = join(root, "broken");
  mkdirSync(join(broken, "src"), { recursive: true });
  writeFileSync(join(broken, "src", "main.js"), "// new");
  writeFileSync(join(broken, "release.json"), "{}");
  mkdirSync(join(broken, "package.json", "oops"), { recursive: true });
  writeFileSync(join(broken, "package.json", "oops", "x"), "x");
  const failed = await applyUpdate({ ...plan, source: broken, replaceModules: false }, { start, running: () => false });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /previous version was restored/);
  assert.equal(readFileSync(join(target, "src", "main.js"), "utf8"), "// old");
  assert.equal(starts.length, 2, "the previous version starts again after a failure");
});

test("the Updates controller checks, stages, hands over and quits; installing needs idle chats", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-controller-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  installedCopy(root);
  const { manifest } = release(Buffer.from("zip"));
  let quits = 0, idle = false;
  const applied = [];
  const controller = createUpdateController({
    root, env: { EDITH_NODE: process.execPath },
    quit: () => { quits++; },
    assertIdle: () => { if (!idle) throw new Error("Finish or stop the tasks in every chat first."); },
    check: async () => ({ latest: manifest, available: true, blocker: null }),
    stage: async (_manifest, { onProgress }) => { onProgress({ phase: "unpacking" }); return { source: "staged", replaceModules: false }; },
    apply: (staged) => applied.push(staged),
  });
  assert.equal(controller.view().current.commit, "0123456789ab");
  await assert.rejects(controller.install(), /Check for updates first/);
  const checked = await controller.checkNow();
  assert.equal(checked.available, true);
  assert.equal(checked.latest.version, "4.3.0");
  assert.equal(JSON.stringify(checked).includes("sha256"), false, "the view carries no transfer details");
  await assert.rejects(controller.install(), /Finish or stop/);
  idle = true;
  const installing = await controller.install();
  assert.equal(installing.phase, "restarting");
  assert.equal(applied[0].source, "staged");
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(quits, 1);
});

test("a version bump alone does not count as changed dependencies", (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lock = (version, dependency = "1.0.0") => JSON.stringify({ name: "EDITH", version, lockfileVersion: 3,
    packages: { "": { name: "EDITH", version }, "node_modules/x": { version: dependency } } });
  const write = (name, text) => { writeFileSync(join(root, name), text); return join(root, name); };
  assert.equal(lockFingerprint(write("a.json", lock("4.2.1"))), lockFingerprint(write("b.json", lock("4.3.0"))));
  assert.notEqual(lockFingerprint(write("c.json", lock("4.2.1"))), lockFingerprint(write("d.json", lock("4.2.1", "2.0.0"))));
  assert.equal(lockFingerprint(join(root, "missing.json")), null);
});

test("launching the updater copies it out of the install folder and passes a plan", (t) => {
  const root = mkdtempSync(join(tmpdir(), "edith-update-launch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  installedCopy(join(root, "app"));
  mkdirSync(join(root, "updates"));
  const started = [];
  const plan = launchApply({ source: "staged", replaceModules: false, current: { commit: "a" }, latest: { commit: "b" } },
    { root: join(root, "app"), updatesDir: join(root, "updates"), env: { EDITH_NODE: "node.exe" }, pids: [1, 2],
      start: (command, args, options) => { started.push({ command, args, options }); return { unref() {} }; } });
  assert.equal(started[0].command, "node.exe");
  assert.equal(started[0].args[0], join(root, "updates", "apply-update.mjs"));
  assert.equal(started[0].options.detached, true);
  assert.ok(existsSync(join(root, "updates", "apply-update.mjs")));
  assert.deepEqual(JSON.parse(readFileSync(started[0].args[1], "utf8")).pids, [1, 2]);
  assert.equal(plan.target, join(root, "app"));
});
