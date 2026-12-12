// Authenticode signatures for the release's PowerShell scripts on Linux (the
// release server), as scripts/code-signing.js makes them with SignTool on
// Windows: the same Azure Artifact Signing account, certificate profile and
// timestamp service. jsign (Java, https://github.com/ebourg/jsign, 7.0 or
// later) signs with Artifact Signing as its keystore; osslsigncode (2.8 or
// later) checks each signature and its timestamp against Microsoft's root.
//
// The tools and settings live outside the repository, in EDITH_SIGNING_DIR
// (default ~/.edith-release/signing; the release server's is
// /etc/wingman-release/signing):
//   metadata.json   the file SignTool's dlib reads: Endpoint,
//                   CodeSigningAccountName, CertificateProfileName
//   roots.pem       Microsoft Identity Verification Root Certificate
//                   Authority 2020 (public): the root of both the signing and
//                   the timestamp certificates
//   jsign.jar       jsign, run with java; without it, jsign on PATH
// The identity is the service principal of signingIdentity
// (scripts/code-signing.js): its certificate (or secret) gets an access token
// for Artifact Signing from Microsoft Entra ID here, and jsign reads the token
// from its environment, never from a command line other users could read.
import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, randomUUID, sign, X509Certificate } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export const TOKEN_VARIABLE = "WINGMAN_SIGNING_TOKEN";
export const SIGNING_SCOPE = "https://codesigning.azure.net/.default";
const TIMESTAMP_URL = "http://timestamp.acs.microsoft.com";
const AUTHORITY = "https://login.microsoftonline.com";
const ASSERTION_LIFETIME_SECONDS = 600;

// A command's full path on PATH, or "".
export function onPath(name, env = process.env, exists = existsSync) {
  for (const folder of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const path = join(folder, name);
    if (exists(path)) return path;
  }
  return "";
}

// The signing tools on this computer: { backend: "jsign", directory,
// metadata, roots, jsign: [command, ...arguments], osslsigncode } or
// { missing } naming what is not there.
export function jsignSetup({ env = process.env, home = homedir(), exists = existsSync } = {}) {
  const directory = env.EDITH_SIGNING_DIR || join(home, ".edith-release", "signing");
  if (!exists(directory)) return { missing: `no signing folder (${directory}; set EDITH_SIGNING_DIR)` };
  const metadata = join(directory, "metadata.json");
  const roots = join(directory, "roots.pem");
  const jar = join(directory, "jsign.jar");
  const fromJar = exists(jar);
  const command = onPath(fromJar ? "java" : "jsign", env, exists);
  const jsign = command ? (fromJar ? [command, "-jar", jar] : [command]) : null;
  const osslsigncode = onPath("osslsigncode", env, exists);
  const missing = [
    [exists(metadata), `metadata.json in ${directory}`],
    [exists(roots), `roots.pem in ${directory}`],
    [jsign, fromJar ? "java (for jsign.jar)" : "jsign"],
    [osslsigncode, "osslsigncode"],
  ].filter(([found]) => !found).map(([, name]) => name);
  if (missing.length) return { missing: `${missing.join(", ")} not found` };
  return { backend: "jsign", directory, metadata, roots, jsign, osslsigncode };
}

// { host, alias } from metadata.json: the endpoint's host name (jsign's
// keystore) and "<account>/<certificate profile>" (its alias).
export function readSigningMetadata(path, read = readFileSync) {
  let saved;
  try { saved = JSON.parse(read(path, "utf8").replace(/^﻿/, "")); }
  catch (error) { throw new Error(`Could not read ${path}: ${error.message}`, { cause: error }); }
  const endpoint = typeof saved?.Endpoint === "string" ? saved.Endpoint.trim() : "";
  const host = /^(?:https:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)\/?$/i.exec(endpoint)?.[1] ?? "";
  const names = [saved?.CodeSigningAccountName, saved?.CertificateProfileName];
  if (!host || !names.every((name) => typeof name === "string" && /^[A-Za-z0-9-]+$/.test(name))) {
    throw new Error(`${path} needs Endpoint (https://<region>.codesigning.azure.net), CodeSigningAccountName and CertificateProfileName.`);
  }
  return { host: host.toLowerCase(), alias: names.join("/") };
}

export function jsignArguments(setup, metadata, path) {
  return [...setup.jsign.slice(1), "--storetype", "TRUSTEDSIGNING", "--keystore", metadata.host,
    "--storepass", `env:${TOKEN_VARIABLE}`, "--alias", metadata.alias,
    "--alg", "SHA-256", "--tsaurl", TIMESTAMP_URL, "--tsmode", "RFC3161", path];
}

export function verifyArguments(setup, path) {
  return ["verify", "-in", path, "-CAfile", setup.roots, "-TSA-CAfile", setup.roots];
}

// jsign reads a script without a byte-order mark as UTF-8, and Windows
// hashes it in its own reading: they agree on ASCII. A script with other
// characters needs a byte-order mark.
export function assertSameReading(path, content) {
  const marked = content.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))
    || content.subarray(0, 2).equals(Buffer.from([0xff, 0xfe])) || content.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]));
  if (!marked && content.some((byte) => byte > 0x7e || (byte < 0x20 && ![0x09, 0x0a, 0x0d].includes(byte)))) {
    throw new Error(`${path} has characters other than ASCII and no byte-order mark: Windows and jsign could read it differently, and the signature would not verify.`);
  }
}

const output = (result) => `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() || result.error?.message || "";

// What scripts/code-signing.js's signScripts signs and checks with:
// sign(paths) -> { ok, output }, verify(path) -> boolean. One jsign run per
// script; env must carry the access token (jsignEnvironment).
export function jsignSigner(setup, { run = spawnSync, env = process.env, read = readFileSync } = {}) {
  const options = { encoding: "utf8", env, maxBuffer: 16_000_000, timeout: 600_000 };
  return {
    sign(paths) {
      const metadata = readSigningMetadata(setup.metadata, read);
      for (const path of paths) {
        assertSameReading(path, read(path));
        const result = run(setup.jsign[0], jsignArguments(setup, metadata, path), options);
        if (result.error || result.status !== 0) return { ok: false, output: `${path}: ${output(result)}` };
      }
      return { ok: true, output: "" };
    },
    verify(path) {
      const result = run(setup.osslsigncode, verifyArguments(setup, path), options);
      return !result.error && result.status === 0;
    },
  };
}

const base64url = (bytes) => Buffer.from(bytes).toString("base64url");
const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]+?-----END \1-----/g;

// { privateKey, thumbprint } from a PEM file holding the certificate and its
// RSA private key (the form AZURE_CLIENT_CERTIFICATE_PATH names).
export function readCertificateCredential(pem, password) {
  const blocks = [...pem.matchAll(PEM_BLOCK)];
  const certificate = blocks.find((block) => block[1] === "CERTIFICATE")?.[0];
  const key = blocks.find((block) => /PRIVATE KEY$/.test(block[1]))?.[0];
  if (!certificate || !key) throw new Error("the certificate file needs the certificate and its private key, in PEM");
  const privateKey = createPrivateKey(password ? { key, passphrase: password } : key);
  if (privateKey.asymmetricKeyType !== "rsa") throw new Error("the certificate's key must be an RSA key");
  const x509 = new X509Certificate(certificate);
  if (!x509.checkPrivateKey(privateKey)) throw new Error("the private key is not the certificate's");
  return { privateKey, thumbprint: base64url(createHash("sha1").update(x509.raw).digest()) };
}

// A client assertion (RFC 7523) Microsoft Entra ID accepts for a
// certificate credential: RS256, the certificate's SHA-1 thumbprint as x5t.
export function clientAssertion({ clientId, audience, privateKey, thumbprint, now = Date.now(), id = randomUUID() }) {
  const issued = Math.floor(now / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT", x5t: thumbprint }));
  const claims = base64url(JSON.stringify({ aud: audience, iss: clientId, sub: clientId, jti: id, nbf: issued, iat: issued, exp: issued + ASSERTION_LIFETIME_SECONDS }));
  const signature = sign("sha256", Buffer.from(`${header}.${claims}`), privateKey);
  return `${header}.${claims}.${base64url(signature)}`;
}

// An access token for Artifact Signing, for the service principal the AZURE_
// variables name (client credentials: its certificate, else its secret).
export async function accessToken(variables, { fetcher = fetch, read = readFileSync, now = Date.now() } = {}) {
  const tenant = variables.AZURE_TENANT_ID ?? "", clientId = variables.AZURE_CLIENT_ID ?? "";
  if (!/^[A-Za-z0-9.-]+$/.test(tenant) || !clientId) throw new Error("The signing identity needs AZURE_TENANT_ID and AZURE_CLIENT_ID.");
  const audience = `${AUTHORITY}/${tenant}/oauth2/v2.0/token`;
  const form = new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, scope: SIGNING_SCOPE });
  if (variables.AZURE_CLIENT_CERTIFICATE_PATH) {
    let credential;
    try { credential = readCertificateCredential(read(variables.AZURE_CLIENT_CERTIFICATE_PATH, "utf8"), variables.AZURE_CLIENT_CERTIFICATE_PASSWORD); }
    catch (error) { throw new Error(`Could not use the signing certificate ${variables.AZURE_CLIENT_CERTIFICATE_PATH}: ${error.message}`, { cause: error }); }
    form.set("client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
    form.set("client_assertion", clientAssertion({ clientId, audience, now, ...credential }));
  } else if (variables.AZURE_CLIENT_SECRET) {
    form.set("client_secret", variables.AZURE_CLIENT_SECRET);
  } else {
    throw new Error("The signing identity needs AZURE_CLIENT_CERTIFICATE_PATH or AZURE_CLIENT_SECRET.");
  }
  let response, body;
  try {
    response = await fetcher(audience, { method: "POST", body: form, signal: AbortSignal.timeout(30_000) });
    body = await response.json().catch(() => ({}));
  } catch (error) { throw new Error(`Could not reach Microsoft Entra ID for a signing token: ${error.message}`, { cause: error }); }
  if (!response.ok || typeof body.access_token !== "string" || !body.access_token) {
    const why = String(body.error_description || body.error || `HTTP ${response.status}`).split(/\r?\n/)[0];
    throw new Error(`Microsoft Entra ID gave no signing token for client ${clientId}: ${why}`);
  }
  return body.access_token;
}

// jsign's environment: this one with the access token added.
export async function jsignEnvironment(variables, { env = process.env, ...options } = {}) {
  if (!variables?.AZURE_CLIENT_ID) throw new Error("No signing identity: jsign signs as a service principal (see Code signing in docs/maintaining.md).");
  return { ...env, [TOKEN_VARIABLE]: await accessToken(variables, options) };
}
