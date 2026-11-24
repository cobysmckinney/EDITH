import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import tls from "node:tls";
import { readFileSync } from "node:fs";
import { trustSystemCertificates } from "../src/system-ca.js";
import { downloadBuffer } from "../src/update/transport.js";

// A self-signed certificate standing in for a company root certificate that
// IT installed into the Windows store (test only; never trusted elsewhere).
const cert = readFileSync(new URL("./fixtures/tls/test-only-cert.pem", import.meta.url), "utf8");
const key = readFileSync(new URL("./fixtures/tls/test-only-key.pem", import.meta.url), "utf8");

test("certificates from the system store are trusted by fetch, as on a network that inspects HTTPS", async (t) => {
  const server = https.createServer({ cert, key }, (_request, response) => response.end("update manifest"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const original = tls.getCACertificates("default");
  t.after(() => { tls.setDefaultCACertificates(original); server.close(); });
  const url = `https://127.0.0.1:${server.address().port}/latest.json`;
  // Not trusted yet: the error says what is wrong and what to ask for.
  await assert.rejects(downloadBuffer(url), /certificate is not trusted on this computer.*Windows certificate store/s);
  const system = { getCACertificates: (store) => (store === "system" ? [cert] : tls.getCACertificates(store)),
    setDefaultCACertificates: (certs) => tls.setDefaultCACertificates(certs) };
  assert.deepEqual(trustSystemCertificates({ api: system, force: true }), { added: 1 });
  assert.equal((await downloadBuffer(url)).toString(), "update manifest");
  assert.deepEqual(trustSystemCertificates({ api: system, force: true }), { added: 0 }, "already trusted certificates are not added twice");
  assert.deepEqual(trustSystemCertificates({ api: {}, force: true }), { added: 0, unavailable: true });
  const broken = { getCACertificates: () => { throw new Error("store unreadable"); }, setDefaultCACertificates() {} };
  assert.equal(trustSystemCertificates({ api: broken, force: true }).error, "store unreadable");
});

test("a fetch that follows redirects itself (Electron) still refuses HTTPS to HTTP", async () => {
  const landing = (finalUrl) => async () => {
    const response = new Response("data");
    Object.defineProperty(response, "url", { value: finalUrl });
    return response;
  };
  await assert.rejects(downloadBuffer("https://ftp.example/latest.json", { fetchImpl: landing("http://evil.invalid/latest.json"), followsRedirects: true }), /insecure address/);
  assert.equal((await downloadBuffer("https://ftp.example/latest.json", { fetchImpl: landing("https://mirror.example/latest.json"), followsRedirects: true })).toString(), "data");
  assert.equal((await downloadBuffer("http://ftp.example/latest.json", { fetchImpl: landing("https://ftp.example/latest.json"), followsRedirects: true })).toString(), "data",
    "an upgrade from HTTP to HTTPS is fine");
});
