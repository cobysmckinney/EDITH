// Builds a signed release for the update server from the last commit:
//   release/ftp/edith/EDITH-<version>-<commit>.zip
//   release/ftp/edith/latest.json      what the newest release is
//   release/ftp/edith/latest.json.sig  Ed25519 signature of latest.json
// Copy the three files to /pub/edith on the server (zip first, latest.json
// last), or pass --upload <ftp-url> to send them with curl.
//
// Usage: node scripts/release-ftp.js [--upload ftp://host:2121/pub/edith/]
//   EDITH_RELEASE_KEY     private key file (default ~/.edith-release/edith-release-key.pem)
//   EDITH_FTP_USER / EDITH_FTP_PASSWORD   the upload account (sent to curl on stdin)
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertCommittedTree, committedElectronManifest, git, releaseStamp, sha256File, writeArchive } from "./bundle.js";
import { signRelease, verifyRelease } from "../src/update/signing.js";
import { parseManifest, MANIFEST_FORMAT } from "../src/update/release.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const outputDirectory = join(root, "release", "ftp", "edith");
const keyPath = process.env.EDITH_RELEASE_KEY || join(homedir(), ".edith-release", "edith-release-key.pem");

function readPrivateKey() {
  try { return readFileSync(keyPath, "utf8"); }
  catch { throw new Error(`No release key at ${keyPath}. Create one with: node scripts/release-key.js`); }
}

async function buildRelease() {
  assertCommittedTree();
  // Release zips carry no Electron; installs download the archive this
  // committed manifest names (src/desktop/launch.js), so it must be there.
  committedElectronManifest();
  const stamp = releaseStamp();
  const file = `EDITH-${stamp.version}-${stamp.commit}.zip`;
  const archive = join(outputDirectory, file);
  rmSync(outputDirectory, { recursive: true, force: true });
  writeArchive(archive, stamp);
  const manifest = { format: MANIFEST_FORMAT, name: "EDITH", ...stamp, file, size: statSync(archive).size,
    sha256: await sha256File(archive), notes: git("log", "-1", "--format=%s", "HEAD").slice(0, 2000) };
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  parseManifest(bytes);
  const signature = signRelease(bytes, readPrivateKey());
  // A key the app does not trust would publish a release nobody can install.
  if (!verifyRelease(bytes, signature)) {
    throw new Error(`The key at ${keyPath} does not match the public key in src/update/release-key.js.`);
  }
  writeFileSync(join(outputDirectory, "latest.json"), bytes);
  writeFileSync(join(outputDirectory, "latest.json.sig"), `${signature}\n`);
  return { manifest, files: [file, "latest.json.sig", "latest.json"] };
}

// The zip goes first and latest.json last, so a client never sees a
// manifest for a zip that is not there yet.
// A value inside double quotes in a curl config file: backslash and quote
// are its escape characters.
const curlQuoted = (value) => value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');

function upload(url, files) {
  const user = process.env.EDITH_FTP_USER, password = process.env.EDITH_FTP_PASSWORD;
  if (!user || !password) throw new Error("Set EDITH_FTP_USER and EDITH_FTP_PASSWORD for the upload account.");
  const base = url.endsWith("/") ? url : `${url}/`;
  for (const file of files) {
    console.log(`Uploading ${file}...`);
    const result = spawnSync("curl", ["--fail", "--silent", "--show-error", "--ftp-create-dirs", "-K", "-", "-T", join(outputDirectory, file), `${base}${file}`],
      { input: `user = "${curlQuoted(user)}:${curlQuoted(password)}"\n`, encoding: "utf8", stdio: ["pipe", "inherit", "pipe"] });
    if (result.error || result.status !== 0) throw new Error(`Upload of ${file} failed: ${(result.error?.message || result.stderr || "").trim()}`);
  }
}

async function main() {
  const { manifest, files } = await buildRelease();
  console.log(`Release ${manifest.version} (${manifest.commit}), ${(manifest.size / 1_000_000).toFixed(1)} MB, signed.`);
  console.log(`Files in ${outputDirectory}: ${files.join(", ")}`);
  const uploadIndex = process.argv.indexOf("--upload");
  if (uploadIndex > 0) {
    upload(process.argv[uploadIndex + 1] ?? "", files);
    console.log("Uploaded. Installed copies see it under Settings, Updates.");
  } else {
    console.log("Copy them to /pub/edith on the update server: the zip first, latest.json last.");
  }
}

main().catch((error) => {
  console.error(`Release failed: ${error.message}`);
  process.exitCode = 1;
});
