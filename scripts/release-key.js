// Creates the release signing key, once, for whoever publishes Wingman updates.
// The private key is written outside the repository (~/.edith-release) and
// must never be committed or shared; back it up. The public key is printed
// for src/update/release-key.js, which every installed copy trusts.
// Usage: node scripts/release-key.js [--force]
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { generateReleaseKeyPair } from "../src/update/signing.js";

export const DEFAULT_RELEASE_KEY_PATH = join(homedir(), ".edith-release", "edith-release-key.pem");

function main() {
  const path = process.env.EDITH_RELEASE_KEY || DEFAULT_RELEASE_KEY_PATH;
  if (existsSync(path) && !process.argv.includes("--force")) {
    throw new Error(`A release key already exists at ${path}. Replacing it would stop installed copies from accepting updates; pass --force only if you mean to.`);
  }
  const { publicKey, privateKey } = generateReleaseKeyPair();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, privateKey, { mode: 0o600, flag: process.argv.includes("--force") ? "w" : "wx" });
  console.log(`Private key written to ${path}. Back it up somewhere safe; never commit or share it.`);
  console.log("Public key for src/update/release-key.js:\n");
  console.log(publicKey.trim());
}

try { main(); } catch (error) {
  console.error(`Release key: ${error.message}`);
  process.exitCode = 1;
}
