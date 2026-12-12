// The old release server's path (scripts/release-server/), kept until it is
// retired (docs/github-releases-plan.md, P6): builds a release with
// scripts/release-build.js, signs it here, and uploads it over FTPS to the
// format-2 tree in release/ftp/edith/:
//   source/<sha256>.zip              every tracked file but the tests, in one archive
//                                    (scripts/zip.js), named by its content
//   objects/<sha256>                 the same files one by one, named by content: what
//                                    copies up to 6.1 download (see "Transition" below)
//   modules/<fingerprint>-<os-arch>-<sha256, 16 chars>.zip  node_modules for the lockfile, built
//                                    here with npm ci (installs then need no npm)
//   channels/<channel>.json(.sig)    the signed channel manifest (format 2)
// Releases are published by the release workflow (.github/workflows/release.yml)
// after the cut-over; this stays so the frozen server, or the desktop, can
// still renew, pause or roll back what it serves.
//
// Usage: node scripts/release-ftp.js [--channel stable|beta] [--fix] [--platform win32-x64[,linux-x64...]]
//                                   [--upload ftp://agent.ascii.computer:2121/content/] [--sign | --no-sign]
//                                   [--override-version <v> | --expect-version <v>]
//        node scripts/release-ftp.js --print-version [--channel stable|beta] [--fix]
//        node scripts/release-ftp.js --renew stable[,beta] [--within <days>] [--upload <url>]
//        node scripts/release-ftp.js --pause|--rollback <channel> [--to <commit>] [--force] [--upload <url>]
//        node scripts/release-ftp.js --check-rename --upload <url>
//   --platform, --fix, --override-version, --expect-version, --print-version:
//               as scripts/release-build.js
//   --sign / --no-sign    require / skip Authenticode signatures on the shipped
//                         PowerShell scripts (scripts/code-signing.js). Without
//                         either, they are signed when this computer has the
//                         signing tools, and the run says so when it has not.
//   EDITH_RELEASE_KEY     private key file (default ~/.edith-release/edith-release-key.pem)
//   EDITH_FTP_USER / EDITH_FTP_PASSWORD   the upload account (sent to curl on stdin;
//                         uploads require TLS, explicit FTPS)
//   EDITH_UPDATE_URL      where the published release is read back from (notes,
//                         files already on the server); default the public server
//   WINGMAN_RELEASE_MANIFESTS  where every manifest signed or read live is kept
//                         (default release/manifests; scripts/release-manifests.js)
// Uploads send only files the server does not have yet, and the manifest last,
// so a client never sees a manifest whose files are missing. The manifest and
// its signature go live together by renaming (goLive, scripts/release-upload.js).
// releasedAt is when the manifest is signed, so a release published later is
// newer to every installed copy (isNewer, src/update/release.js).
//   --renew      re-signs each live manifest named with a new expiry and
//                nothing else changed; --within <days> only those expiring
//                within that many days
//   --pause      re-signs the release before the channel's newest one with
//                its own releasedAt (nobody new takes the newest one)
//   --rollback   re-signs the release before the channel's newest one with
//                releasedAt now (every copy on the newest one moves back);
//                --to <commit> names a kept release instead, and going back
//                more than one release needs --force
//   Without --upload these write the manifest to release/ftp/edith/channels/
//   and change nothing on the server.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { updateBaseUrl } from "../src/update/updater.js";
import { downloadBuffer } from "../src/update/transport.js";
import { CHANNELS } from "../src/update/versions.js";
import { channelArg, parsePlatforms, publishedChannels, releaseVersion, sealRelease, signingMode, signStaged, stageRelease,
  versioningArgs } from "./release-build.js";
import { assertFilesPublished, keepManifest, liveManifest, readHistory, renewChannels, signManifest, withdrawRelease } from "./release-manifests.js";
import { datedManifest } from "./release-sign.js";
import { checkRename, goLive, uploadCredentials, uploadFile } from "./release-upload.js";

export { uploadArgs, uploadCredentials, uploadFile } from "./release-upload.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const outputDirectory = join(root, "release", "ftp", "edith");
const stagingDirectory = join(root, "release", "ftp", "build");
const keyPath = process.env.EDITH_RELEASE_KEY || join(homedir(), ".edith-release", "edith-release-key.pem");
const historyDirectory = process.env.WINGMAN_RELEASE_MANIFESTS || join(root, "release", "manifests");

function argument(name) {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] ?? "" : null;
}

function readPrivateKey() {
  try { return readFileSync(keyPath, "utf8"); }
  catch { throw new Error(`No release key at ${keyPath}. Create one with: node scripts/release-key.js`); }
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// The channel's manifest signed (a key the app does not trust would publish
// a release nobody can install) and written to release/ftp/edith/channels/.
function writeSigned(channel, value, privateKey) {
  let signed;
  try { signed = signManifest(value, channel, privateKey); }
  catch (error) { throw new Error(`${error.message} (key: ${keyPath})`, { cause: error }); }
  const path = manifestPath(channel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, signed.bytes);
  writeFileSync(`${path}.sig`, `${signed.signature}\n`);
  return signed;
}

const manifestPath = (channel) => join(outputDirectory, "channels", `${channel}.json`);

// Transition: copies up to 6.1 read only files[] and download objects/<sha256>;
// they ignore `source`. So each release publishes both until those copies
// have updated, and files[] stays in the manifest either way: newer copies
// check the unpacked archive against it.

async function buildRelease(channel, platforms, signing, { head, versioning = {} } = {}) {
  const privateKey = readPrivateKey();
  const previous = await publishedChannels();
  await stageRelease({ channel, platforms, versioning, out: stagingDirectory, head, previous });
  signStaged(stagingDirectory, signing);
  // signStaged checked each signature it made (scripts/code-signing.js).
  const { unsigned, source, files } = sealRelease({ out: stagingDirectory, mode: "off" });
  rmSync(outputDirectory, { recursive: true, force: true });
  for (const file of files) {
    const path = join(outputDirectory, "objects", sha256(file.content));
    if (!existsSync(path)) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, file.content); }
  }
  mkdirSync(join(outputDirectory, "source"), { recursive: true });
  writeFileSync(join(outputDirectory, source.file), source.bytes);
  mkdirSync(join(outputDirectory, "modules"), { recursive: true });
  for (const build of Object.values(unsigned.manifest.modules.builds)) {
    const local = join(stagingDirectory, ...build.file.split("/"));
    if (existsSync(local)) copyFileSync(local, join(outputDirectory, build.file));
  }
  // Released when signed, not when committed (#725): a release published
  // later is newer to every installed copy, whatever its commit's date.
  const manifest = datedManifest(unsigned.manifest, Date.now());
  const signed = writeSigned(channel, manifest, privateKey);
  // Already on the server: anything a published channel manifest lists.
  const published = new Set(Object.values(previous).filter(Boolean).flatMap((item) => [
    ...item.files.map((file) => `objects/${file.sha256}`), ...(item.source ? [item.source.file] : []), ...Object.values(item.modules?.builds ?? {}).map((build) => build.file)]));
  const builds = Object.values(manifest.modules.builds);
  const uploads = [...new Set([source.file, ...files.map((file) => `objects/${sha256(file.content)}`), ...builds.map((build) => build.file)])].filter((path) => !published.has(path));
  return { manifest, signed, uploads };
}

function upload(url, files, credentials) {
  const base = url.endsWith("/") ? url : `${url}/`;
  for (const [index, file] of files.entries()) {
    console.log(`Uploading ${file} (${index + 1}/${files.length})...`);
    try { uploadFile(join(outputDirectory, ...file.split("/")), `${base}${file}`, credentials); }
    catch (error) { throw new Error(`Upload of ${file} failed: ${error.message}`); }
  }
}

// Throws unless the server now serves exactly these signed bytes.
async function assertLive(channel, signed, { base = updateBaseUrl(), download = downloadBuffer } = {}) {
  const live = await liveManifest(channel, { base, download });
  if (!live?.bytes.equals(signed.bytes)) {
    throw new Error(`${base}channels/${channel}.json is not the manifest just uploaded. Check the server, then run this again.`);
  }
}

// Makes the channel's manifest in release/ftp/edith/channels/ live (goLive)
// and checks the server serves it.
async function publishManifest(url, channel, signed, credentials) {
  console.log(`Making channels/${channel}.json live...`);
  goLive(url, channel, { json: manifestPath(channel), sig: `${manifestPath(channel)}.sig` }, credentials);
  await assertLive(channel, signed);
}

const parseChannels = (value) => {
  const channels = [...new Set(String(value).split(",").map((item) => item.trim()).filter(Boolean))];
  if (!channels.length || channels.some((channel) => !CHANNELS.includes(channel))) throw new Error("Name the channels: stable, beta or stable,beta.");
  return channels;
};

// The hooks renewChannels and withdrawRelease run with (scripts/release-manifests.js).
function manifestHooks(target) {
  const credentials = target === null ? null : uploadCredentials();
  const privateKey = readPrivateKey();
  const base = updateBaseUrl();
  rmSync(join(outputDirectory, "channels"), { recursive: true, force: true });
  return {
    live: (channel) => liveManifest(channel, { base, download: downloadBuffer }),
    history: (channel) => readHistory(historyDirectory, channel),
    sign: (channel, value) => writeSigned(channel, value, privateKey),
    publish: async (channel, signed) => {
      if (target === null) { console.log(`Not uploaded (no --upload): ${manifestPath(channel)}`); return; }
      await publishManifest(target, channel, signed, credentials);
    },
    // What is live is kept either way; what was signed here only once it is.
    keep: (channel, signed, action) => { if (action === "live" || target !== null) keepManifest(historyDirectory, channel, signed, action); },
    filesPublished: (raw) => assertFilesPublished(raw, { base }),
  };
}

async function renewMain(value) {
  const within = argument("--within");
  if (within !== null && !/^\d{1,3}$/.test(within)) throw new Error("--within takes a number of days.");
  await renewChannels(parseChannels(value), { within: within === null ? null : Number(within), ...manifestHooks(argument("--upload")) });
}

async function withdrawMain(action, channel) {
  if (!CHANNELS.includes(channel)) throw new Error(`--${action} takes a channel: stable or beta.`);
  await withdrawRelease(action, channel, { to: argument("--to"), force: process.argv.includes("--force"), ...manifestHooks(argument("--upload")) });
}

function checkRenameMain() {
  const target = argument("--upload");
  if (!target) throw new Error("--check-rename needs --upload <url>.");
  const work = mkdtempSync(join(tmpdir(), "wingman-release-check-"));
  try {
    writeFileSync(join(work, "probe"), "wingman-release check\n");
    checkRename(target, join(work, "probe"), uploadCredentials());
  } finally { rmSync(work, { recursive: true, force: true }); }
}

async function releaseMain() {
  const channel = channelArg();
  if (process.argv.includes("--print-version")) {
    // Only the version on stdout, for a script to read.
    console.log(releaseVersion(channel, await publishedChannels({ log: console.error }), versioningArgs()).version);
    return;
  }
  const platforms = parsePlatforms(argument("--platform") ?? undefined);
  const target = argument("--upload");
  const credentials = target === null ? null : uploadCredentials();
  const { manifest, signed, uploads } = await buildRelease(channel, platforms, signingMode(), { versioning: versioningArgs() });
  const size = manifest.files.reduce((sum, [, , bytes]) => sum + bytes, 0);
  console.log(`Release ${manifest.version} (${manifest.commit}) on ${channel}: ${manifest.files.length} files, ${(size / 1_000_000).toFixed(1)} MB (${manifest.source.file}, ${(manifest.source.size / 1_000_000).toFixed(1)} MB), signed.`);
  console.log(`New on the server: ${uploads.length} files, then the manifest. Files in ${outputDirectory}.`);
  if (target !== null) {
    upload(target, uploads, credentials);
    // The manifest going out is kept too: pause and rollback go back to it.
    const outgoing = await liveManifest(channel, { base: updateBaseUrl(), download: downloadBuffer }).catch((error) => {
      console.log(`Warning: the live ${channel} manifest was not kept: ${error.message}`);
      return null;
    });
    if (outgoing) keepManifest(historyDirectory, channel, outgoing, "live");
    await publishManifest(target, channel, signed, credentials);
    keepManifest(historyDirectory, channel, signed, "publish");
    console.log(`Uploaded. Installed copies on ${channel} download it within a few hours, or at once from Settings, Updates.`);
  } else {
    console.log("Copy these to /content/ on the release server (https://agent.ascii.computer/content/), then make the manifest live:");
    for (const file of [...uploads, `channels/${channel}.json.sig`, `channels/${channel}.json`]) console.log(`  ${file}`);
  }
}

async function main() {
  const renew = argument("--renew"), pause = argument("--pause"), rollback = argument("--rollback");
  const modes = [renew, pause, rollback].filter((value) => value !== null).length + (process.argv.includes("--check-rename") ? 1 : 0);
  if (modes > 1) throw new Error("Pass one of --renew, --pause, --rollback and --check-rename.");
  if (renew !== null) return renewMain(renew);
  if (pause !== null) return withdrawMain("pause", pause);
  if (rollback !== null) return withdrawMain("rollback", rollback);
  if (process.argv.includes("--check-rename")) return checkRenameMain();
  return releaseMain();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Release failed: ${error.message}`);
    process.exitCode = 1;
  });
}
