// Signs a sealed release (scripts/release-build.js --seal): the release
// workflow's sign-manifest job, which holds the release key and runs no npm
// code (docs/github-releases-plan.md, 3.1 and 3.2 step 5). Node.js built-ins,
// src/update and scripts/release-manifests.js only.
//
//   node scripts/release-sign.js --dir release/build/release [--now <ISO time>]
//
// Reads <dir>/unsigned.json and writes beside it:
//   <channel>.json, <channel>.json.sig  the format-2 manifest and its signature
//                                       (what /content/ serves to 6.4 and earlier)
//   <channel>.release.json              the format-3 envelope (what copies from
//                                       27.1 read at /releases/<channel>.json)
//   SHA256SUMS                          every asset of the release
// Both manifests carry the same releasedAt, the signing time (#725), and the
// same expiry. Each is opened again with the public keys in
// src/update/release-key.js before anything is written: a key the app does
// not trust signs nothing that leaves the job.
//
// The key: the environment variable EDITH_RELEASE_KEY_PEM (the release
// environment's secret, passed to this step only), else the file
// EDITH_RELEASE_KEY (default ~/.edith-release/edith-release-key.pem). The
// variable is removed from this process once read; the key is never written
// to disk here.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { envelopeText, readEnvelope, releaseManifest } from "../src/update/release-envelope.js";
import { expiresFrom, signManifest, signReleaseManifest } from "./release-manifests.js";

// Files of a release folder that are not assets.
const NOT_ASSETS = new Set(["unsigned.json", "SHA256SUMS"]);

export function readReleaseKey(env = process.env) {
  if (env.EDITH_RELEASE_KEY_PEM) {
    const pem = env.EDITH_RELEASE_KEY_PEM;
    delete env.EDITH_RELEASE_KEY_PEM;
    return pem;
  }
  const path = env.EDITH_RELEASE_KEY || join(homedir(), ".edith-release", "edith-release-key.pem");
  try { return readFileSync(path, "utf8"); }
  catch { throw new Error(`No release key: set EDITH_RELEASE_KEY_PEM, or put the key at ${path}.`); }
}

// The format-2 manifest with its dates, keys in the order releases have
// always had them.
export function datedManifest(manifest, now) {
  const { format, name, channel, version, commit, notes, files, source, modules, ...rest } = manifest;
  return { format, name, channel, version, commit, releasedAt: new Date(now).toISOString(), expires: expiresFrom(now), notes, files, source, modules, ...rest };
}

// { formatTwo, formatThree, envelope } for unsigned (unsigned.json's
// content). Throws when either manifest would not be accepted by copies.
export function signUnsigned(unsigned, privateKey, { now = Date.now(), publicKeys } = {}) {
  const dated = datedManifest(unsigned.manifest, now);
  const formatTwo = signManifest(dated, unsigned.channel, privateKey, publicKeys);
  const formatThree = signReleaseManifest(releaseManifest(dated, { tag: unsigned.tag, files: unsigned.assets }), unsigned.channel, privateKey, publicKeys);
  const envelope = envelopeText(formatThree.bytes.toString("utf8"), formatThree.signature);
  readEnvelope(Buffer.from(envelope), unsigned.channel, { publicKeys });
  return { formatTwo, formatThree, envelope };
}

const sha256File = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

// SHA256SUMS of a release folder: "<sha256>  <name>" for every asset.
export function checksums(directory) {
  return readdirSync(directory).filter((name) => !NOT_ASSETS.has(name) && statSync(join(directory, name)).isFile()).sort()
    .map((name) => `${sha256File(join(directory, name))}  ${name}`).join("\n") + "\n";
}

export function signReleaseFolder(directory, privateKey, options = {}) {
  const unsigned = JSON.parse(readFileSync(join(directory, "unsigned.json"), "utf8"));
  const { formatTwo, envelope } = signUnsigned(unsigned, privateKey, options);
  const { channel } = unsigned;
  writeFileSync(join(directory, `${channel}.json`), formatTwo.bytes);
  writeFileSync(join(directory, `${channel}.json.sig`), `${formatTwo.signature}\n`);
  writeFileSync(join(directory, `${channel}.release.json`), envelope);
  writeFileSync(join(directory, "SHA256SUMS"), checksums(directory));
  return { channel, version: formatTwo.manifest.version, commit: formatTwo.manifest.commit, releasedAt: formatTwo.manifest.releasedAt };
}

function argument(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] ?? "" : null;
}

function main(argv = process.argv.slice(2)) {
  const directory = argument(argv, "--dir");
  if (!directory) throw new Error("Usage: node scripts/release-sign.js --dir <sealed release folder> [--now <ISO time>]");
  const at = argument(argv, "--now");
  const now = at === null ? Date.now() : Date.parse(at);
  if (!Number.isFinite(now)) throw new Error("--now takes an ISO time.");
  const signed = signReleaseFolder(resolve(directory), readReleaseKey(), { now });
  console.log(`Signed ${signed.version} (${signed.commit}) for ${signed.channel}, released ${signed.releasedAt}: format 2 and the format-3 envelope.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); }
  catch (error) { console.error(`Signing failed: ${error.message}`); process.exitCode = 1; }
}
