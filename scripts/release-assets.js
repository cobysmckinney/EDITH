// The fixed-asset GitHub Releases (docs/github-releases-plan.md, section 2.1
// and phase P1): files that do not change from one Orion release to the
// next, each kept once in a release of its own.
//
//   runtime-electron-v<version>-signed-<sha256:12>   the signed Electron archive
//                                                   that src/desktop/electron-runtime.json pins
//   model-<id>                                       the dictation model files that
//                                                   src/dictation/parakeet-model.json pins
//
// Each file is downloaded from the release tree that serves it today
// (https://agent.ascii.computer/content/), checked against its pin's size
// and SHA-256, and only then uploaded. The bytes are never rebuilt, re-signed
// or repacked (#827). The releases are pre-releases and never "Latest", so
// nothing takes them for an Orion release.
//
// Running it again is safe: a release whose assets all match is left as it
// is, missing assets are added, and an asset that differs from its pin (or
// one the pin does not name) stops the run before anything is changed.
//
//   node scripts/release-assets.js --which runtime|model|both --work <folder>
//        [--target <commit>] [--repo <owner/name>] [--dry-run]
//
// The Release assets workflow (.github/workflows/release-assets.yml) runs it
// with the workflow's own token. It uses the gh command line and Node.js
// built-ins only.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import { argument, isMain } from "./cli.js";

// Where the files are served now: the address installed copies use.
export const CONTENT_URL = "https://agent.ascii.computer/content/";
export const REPOSITORY = "cobysmckinney/orion";
export const WHICH = Object.freeze(["runtime", "model", "both"]);

const SHA256 = /^[0-9a-f]{64}$/;
// Tags and asset names stay inside one path segment of a download address.
const TAG = /^[a-z0-9][a-z0-9.-]{0,99}$/;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const readJson = (relative) => JSON.parse(readFileSync(new URL(`../${relative}`, import.meta.url), "utf8"));
export const runtimePin = () => readJson("src/desktop/electron-runtime.json");
export const modelPin = () => readJson("src/dictation/parakeet-model.json");

function checkedAsset(asset) {
  if (!ASSET.test(asset.name) || asset.name.includes("..") || !Number.isSafeInteger(asset.size) || asset.size <= 0 || !SHA256.test(asset.sha256)) {
    throw new Error(`The pin for ${asset.name} has an invalid name, size or SHA-256.`);
  }
  if (!asset.source.startsWith(CONTENT_URL)) throw new Error(`${asset.name} would be taken from outside ${CONTENT_URL}.`);
  return asset;
}

function checkedRelease(release) {
  if (!TAG.test(release.tag) || release.tag.includes("..")) throw new Error(`${release.tag} is not a valid tag.`);
  release.assets.forEach(checkedAsset);
  return release;
}

// The runtime's release: its tag carries the version and the start of the
// archive's SHA-256, as the folder it is installed in does
// (win32-x64-v44.4.5-8ea7670d94e5, src/desktop/launch.js).
export function runtimeRelease(runtime = runtimePin()) {
  const short = runtime.sha256.slice(0, 12);
  return checkedRelease({
    kind: "runtime",
    tag: `runtime-electron-v${runtime.version}-signed-${short}`,
    title: `Desktop runtime: Electron ${runtime.version} ${runtime.platform}-${runtime.arch}, signed`,
    notes: [
      `The signed Electron ${runtime.version} archive that Orion's desktop runs on (src/desktop/electron-runtime.json).`,
      "Desktop runtime only. Orion verifies the file size and SHA-256 before use.",
      "",
      `- ${runtime.archive}: ${runtime.size} bytes, SHA-256 ${runtime.sha256}`,
    ].join("\n"),
    assets: [{ name: runtime.archive, size: runtime.size, sha256: runtime.sha256,
      source: `${CONTENT_URL}electron/signed-${short}/${runtime.archive}` }],
  });
}

// The dictation model's release: one asset per file of the pin, under the
// file's own name.
export function modelRelease(model = modelPin()) {
  return checkedRelease({
    kind: "model",
    tag: `model-${model.id}`,
    title: `Dictation model: ${model.name}`,
    notes: [
      `The files of ${model.name} (${model.id}) that Orion's dictation downloads (src/dictation/parakeet-model.json).`,
      `${model.license}: ${model.licenseUrl}`,
      `Taken unchanged from ${model.source}`,
      "Dictation model only. Orion verifies the size and SHA-256 of each file before use.",
      "",
      ...model.files.map((file) => `- ${file.file}: ${file.size} bytes, SHA-256 ${file.sha256}`),
    ].join("\n"),
    assets: model.files.map((file) => ({ name: file.file, size: file.size, sha256: file.sha256,
      source: `${CONTENT_URL}models/${model.id}/${file.file}` })),
  });
}

export function plannedReleases(which, { runtime = runtimePin(), model = modelPin() } = {}) {
  if (!WHICH.includes(which)) throw new Error(`--which must be one of ${WHICH.join(", ")}.`);
  return [
    ...(which === "model" ? [] : [runtimeRelease(runtime)]),
    ...(which === "runtime" ? [] : [modelRelease(model)]),
  ];
}

// What an existing release lacks or gets wrong. existing: null, or
// { draft, prerelease, assets: [{ id, name, size, digest, state }] } (digest:
// "sha256:<hex>" when GitHub has one). Returns { problems, missing,
// unverified }: problems stop the run, missing assets are uploaded, and
// unverified ones (no digest) are downloaded and hashed.
export function compareRelease(planned, existing) {
  if (!existing) return { problems: [], missing: [...planned.assets], unverified: [] };
  const problems = [], missing = [], unverified = [];
  if (!existing.draft && !existing.prerelease) problems.push(`${planned.tag} is published but not marked as a pre-release.`);
  const byName = new Map(existing.assets.map((asset) => [asset.name, asset]));
  for (const asset of planned.assets) {
    const found = byName.get(asset.name);
    byName.delete(asset.name);
    if (!found) { missing.push(asset); continue; }
    if (found.state && found.state !== "uploaded") problems.push(`${planned.tag}/${asset.name} is not completely uploaded (${found.state}).`);
    else if (found.size !== asset.size) problems.push(`${planned.tag}/${asset.name} has ${found.size} bytes; its pin says ${asset.size}.`);
    else if (!found.digest) unverified.push({ ...asset, id: found.id });
    else if (found.digest !== `sha256:${asset.sha256}`) problems.push(`${planned.tag}/${asset.name} has ${found.digest}; its pin says sha256:${asset.sha256}.`);
  }
  for (const name of byName.keys()) problems.push(`${planned.tag} holds ${name}, which its pin does not name.`);
  return { problems, missing, unverified };
}

// size and SHA-256 of a file on disk.
export function hashFile(path) {
  return new Promise((done, fail) => {
    const hash = createHash("sha256");
    let size = 0;
    createReadStream(path, { highWaterMark: 8 << 20 }).on("data", (chunk) => { hash.update(chunk); size += chunk.length; })
      // Settled once the file is closed (an error rejects first).
      .once("error", fail).once("close", () => done({ size, sha256: hash.digest("hex") }));
  });
}

// Downloads url to path over HTTPS, stopping beyond maxBytes.
export async function downloadTo(url, path, maxBytes, { fetchImpl = fetch } = {}) {
  if (new URL(url).protocol !== "https:") throw new Error(`${url} is not an HTTPS address.`);
  const response = await fetchImpl(url, { redirect: "follow", headers: { "Cache-Control": "no-cache" } });
  if (response.url && new URL(response.url).protocol !== "https:") throw new Error(`${url} redirected to an insecure address.`);
  if (!response.ok) { await response.body?.cancel(); throw new Error(`${url} answered HTTP ${response.status}.`); }
  let received = 0;
  const limit = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      callback(received > maxBytes ? new Error(`${url} is larger than its pin (${maxBytes} bytes).`) : null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(path));
}

// Runs gh; returns its standard output, or throws with its error output.
export function runGh(args, { input } = {}) {
  const result = spawnSync("gh", args, { encoding: "utf8", input, maxBuffer: 64 << 20, stdio: ["pipe", "pipe", "pipe"] });
  if (result.error) throw new Error(`Could not run gh: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout;
}

// The repository's releases with these tags (drafts included), by tag.
export function existingReleases(tags, { gh = runGh, repo = REPOSITORY } = {}) {
  const output = gh(["api", "--paginate", `repos/${repo}/releases?per_page=100`, "--jq",
    ".[] | {tag: .tag_name, draft: .draft, prerelease: .prerelease, assets: [.assets[] | {id, name, size, digest, state}]}"]);
  const found = new Map();
  for (const line of output.split(/\r?\n/).filter((text) => text.trim())) {
    const release = JSON.parse(line);
    if (tags.includes(release.tag)) found.set(release.tag, release);
  }
  return found;
}

async function verifyDownloaded(asset, path) {
  const actual = await hashFile(path);
  if (actual.size !== asset.size || actual.sha256 !== asset.sha256) {
    throw new Error(`${asset.name} from ${asset.source} does not match its pin (${actual.size} bytes, SHA-256 ${actual.sha256}); nothing was uploaded.`);
  }
}

// Brings the chosen releases to their pins. Nothing on GitHub changes until
// every existing asset and every downloaded file has been checked.
// Returns [{ tag, created, uploaded: [names], published }].
// pins: { runtime, model } in place of the files in the repository (tests).
export async function syncReleases({ work, ...options }) {
  // --work may already contain files. Own only a new folder inside it,
  // and release the large downloads even if verification or upload fails.
  mkdirSync(work, { recursive: true });
  const scratch = mkdtempSync(join(work, "orion-assets-"));
  try { return await syncInFolder({ ...options, work: scratch }); }
  finally { removeTreeSync(scratch, { maxRetries: 3 }); }
}

async function syncInFolder({ which, work, target = null, repo = REPOSITORY, dryRun = false, gh = runGh,
  download = downloadTo, log = (line) => console.log(line), pins = {} }) {
  const planned = plannedReleases(which, pins);
  const existing = existingReleases(planned.map((release) => release.tag), { gh, repo });
  const plans = planned.map((release) => ({ release, existing: existing.get(release.tag) ?? null, ...compareRelease(release, existing.get(release.tag) ?? null) }));
  const problems = plans.flatMap((plan) => plan.problems);
  if (problems.length) throw new Error(`Nothing was changed:\n${problems.join("\n")}`);

  // Existing assets GitHub has no digest for are hashed from a download.
  for (const plan of plans) {
    for (const asset of plan.unverified) {
      const folder = join(work, "existing", plan.release.tag);
      removeTreeSync(folder);
      mkdirSync(folder, { recursive: true });
      gh(["release", "download", plan.release.tag, "--repo", repo, "--pattern", asset.name, "--dir", folder]);
      const actual = await hashFile(join(folder, asset.name));
      if (actual.sha256 !== asset.sha256 || actual.size !== asset.size) {
        throw new Error(`Nothing was changed: ${plan.release.tag}/${asset.name} on GitHub has SHA-256 ${actual.sha256}; its pin says ${asset.sha256}.`);
      }
      log(`${plan.release.tag}/${asset.name}: on GitHub, matches its pin`);
    }
  }
  // Every missing file, downloaded and checked before anything is uploaded.
  const files = new Map();
  for (const plan of plans) {
    for (const asset of plan.missing) {
      const folder = join(work, plan.release.tag);
      mkdirSync(folder, { recursive: true });
      const path = join(folder, asset.name);
      log(`${plan.release.tag}/${asset.name}: downloading ${asset.source}`);
      await download(asset.source, path, asset.size);
      await verifyDownloaded(asset, path);
      log(`${plan.release.tag}/${asset.name}: ${asset.size} bytes, SHA-256 matches its pin`);
      files.set(asset, path);
    }
  }

  const results = [];
  for (const plan of plans) {
    const { release } = plan;
    const paths = plan.missing.map((asset) => files.get(asset));
    const result = { tag: release.tag, created: false, uploaded: plan.missing.map((asset) => asset.name), published: false };
    results.push(result);
    if (!plan.missing.length && plan.existing && !plan.existing.draft) { log(`${release.tag}: complete, nothing to do`); continue; }
    if (dryRun) { log(`${release.tag}: would ${plan.existing ? "upload" : "create with"} ${result.uploaded.join(", ") || "nothing"} (dry run)`); continue; }
    // A draft first: with immutable releases only a draft takes assets.
    if (!plan.existing) {
      gh(["release", "create", release.tag, "--repo", repo, "--draft", "--prerelease", "--latest=false", "--title", release.title,
        "--notes", release.notes, ...(target ? ["--target", target] : []), ...paths]);
      result.created = true;
    } else if (paths.length) {
      gh(["release", "upload", release.tag, "--repo", repo, ...paths]);
    }
    if (!plan.existing || plan.existing.draft) {
      gh(["release", "edit", release.tag, "--repo", repo, "--draft=false", "--prerelease", "--latest=false"]);
      result.published = true;
    }
    log(`${release.tag}: ${result.created ? "created" : "updated"}${result.uploaded.length ? `, uploaded ${result.uploaded.join(", ")}` : ""}`);
  }
  if (dryRun) return results;

  // What GitHub now holds, checked against the pins once more.
  const after = existingReleases(planned.map((release) => release.tag), { gh, repo });
  for (const release of planned) {
    const check = compareRelease(release, after.get(release.tag) ?? null);
    const wrong = [...check.problems, ...check.missing.map((asset) => `${release.tag}/${asset.name} is missing after the upload.`)];
    if (after.get(release.tag)?.draft) wrong.push(`${release.tag} is still a draft.`);
    if (wrong.length) throw new Error(wrong.join("\n"));
  }
  return results;
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  const work = argument(argv, "--work");
  if (!work) {
    console.error("Usage: node scripts/release-assets.js --which runtime|model|both --work <folder> [--target <commit>] [--repo <owner/name>] [--dry-run]");
    process.exit(2);
  }
  syncReleases({ which: argument(argv, "--which") ?? "both", work: resolve(work), target: argument(argv, "--target"),
    repo: argument(argv, "--repo") || REPOSITORY, dryRun: argv.includes("--dry-run") })
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}
