// Serves a signed release that is not published yet from this computer, in
// both layouts copies read (docs/github-releases-plan.md 3.2 step 7), so it
// can be installed and updated to before anything is live:
//
//   <base>releases/<channel>.json                  the format-3 envelope (27.1 and later)
//   <base>releases/download/<tag>/<asset>          its assets
//   <base>channels/<channel>.json, .json.sig       the format-2 manifest (6.4 and earlier)
//   <base>source/<sha256>.zip, <base>modules/<file>.zip   its files at their format-2 paths
//
// Both read the same asset files. An asset that is not in the folders (a
// dependencies archive an earlier release published) is answered with a
// redirect to its public GitHub address; copies follow redirects from HTTP
// to HTTPS. Everything else is 404. Only 127.0.0.1 is listened on.
//
//   node scripts/release-candidate.js serve --release <signed release folder> [--deps <folder>]
//        [--port <port>] [--base-file <file>]
//     prints the base address (and writes it to --base-file), then serves
//     until stopped. Install from it with
//       node site/public/install.mjs --dir <folder> --channel <c> --base <base>
//     or point an installed copy at it with ORION_UPDATE_URL=<base> (6.4:
//     EDITH_UPDATE_URL) and run its update.
//   node scripts/release-candidate.js check-active --dir <install folder> --channel <c> --commit <commit>
//     the installed copy's versions/active.json names the commit for the channel
//   node scripts/release-candidate.js bridge-test --state <release-state checkout> --channel <c> --base <base>
//        --commit <candidate commit> --work <folder> [--bridge-base <format-2 tree>]
//     #826 before anything is live: installs what the bridge serves the
//     channel (a bridge target in bridge.json) with that release's own
//     installer, from --bridge-base (default: the live /content/, read as
//     format 2 only, so an installer from 27.1 on gets the bridge target too),
//     then runs that copy's own update with its update address set to the
//     candidate, and checks it now runs the candidate.
//   node scripts/release-candidate.js check-signatures --dir <install folder>
//     every PowerShell script of the installed release carries a valid
//     Authenticode signature (Windows, SignTool)
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assetReference, assetUrl, DEFAULT_CONTENT_URL, parseEnvelope, RELEASE_ASSET_URL } from "../src/update/release-envelope.js";
import { hasValidSignature, needsSignature } from "./code-signing.js";
import { readInstalledRelease, sameCommit } from "./verify-install.js";

// path -> { file } (a local file) or { redirect } (a public address).
export function candidateRoutes(release, deps = null, { assetBase = RELEASE_ASSET_URL } = {}) {
  const unsigned = JSON.parse(readFileSync(join(release, "unsigned.json"), "utf8"));
  const { channel, tag } = unsigned;
  const routes = new Map();
  const envelope = join(release, `${channel}.release.json`);
  const manifest = JSON.parse(parseEnvelope(readFileSync(envelope)).manifest.toString("utf8"));
  routes.set(`/releases/${channel}.json`, { file: envelope, type: "application/json" });
  routes.set(`/channels/${channel}.json`, { file: join(release, `${channel}.json`), type: "application/json" });
  routes.set(`/channels/${channel}.json.sig`, { file: join(release, `${channel}.json.sig`), type: "text/plain" });
  for (const [path, value] of Object.entries(manifest.assets.files)) {
    const reference = assetReference(value, manifest.assets.tag);
    if (!reference) throw new Error(`The envelope names ${path} outside Orion's releases.`);
    const folder = reference.tag === tag ? release : deps;
    const local = folder ? join(folder, reference.name) : null;
    const route = local && existsSync(local) ? { file: local, type: "application/zip" } : { redirect: assetUrl(reference.tag, reference.name, assetBase) };
    routes.set(`/releases/download/${reference.tag}/${reference.name}`, route);
    routes.set(`/${path}`, route);
  }
  return routes;
}

// Starts the server on 127.0.0.1. Resolves to { base, server }.
export function serveCandidate(routes, { port = 0 } = {}) {
  const server = createServer((request, response) => {
    const path = new URL(request.url, "http://127.0.0.1").pathname;
    const route = routes.get(path);
    if (!route || (request.method !== "GET" && request.method !== "HEAD")) { response.writeHead(404).end(); return; }
    if (route.redirect) { response.writeHead(302, { location: route.redirect }).end(); return; }
    const size = statSync(route.file).size;
    response.writeHead(200, { "content-type": route.type, "content-length": size, "cache-control": "no-store" });
    if (request.method === "HEAD") { response.end(); return; }
    createReadStream(route.file).pipe(response);
  });
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", () => done({ base: `http://127.0.0.1:${server.address().port}/`, server }));
  });
}

// Throws unless <dir>/versions/active.json names commit for channel.
export function checkActive(directory, channel, commit) {
  let active;
  try { active = JSON.parse(readFileSync(join(directory, "versions", "active.json"), "utf8")); }
  catch (error) { throw new Error(`${directory} has no readable versions/active.json (${error.code ?? error.message}).`); }
  const named = String(active?.[channel] ?? "");
  const same = named && commit && (named.startsWith(commit) || commit.startsWith(named));
  if (!same) throw new Error(`versions/active.json names ${named || "nothing"} for ${channel}, not ${commit}.`);
  return named;
}

// The live /content/ tree, written so that no installer takes it for its
// default address: for that one a 27.x installer reads the website's format-3
// releases, which name the newest release, not the bridge target. Under any
// other it looks for releases/ inside the tree, finds none and reads the
// format-2 manifests, as copies up to 6.4 do.
export const LIVE_BRIDGE_BASE = DEFAULT_CONTENT_URL.replace("://agent.ascii.computer/", "://agent.ascii.computer:443/");

// The bridge test. run(command, args, options) as spawnSync.
export function bridgeTest({ state, channel, base, commit, work, bridgeBase = null, run = spawnSync, log = console.log }) {
  const targets = JSON.parse(readFileSync(join(state, "bridge.json"), "utf8")).targets ?? {};
  const target = targets[channel] ?? targets.stable;
  if (!target?.commit) throw new Error(`bridge.json names no bridge target for ${channel}.`);
  const step = (what, command, args, options = {}) => {
    const result = run(command, args, { stdio: "inherit", ...options });
    if (result.error || result.status !== 0) throw new Error(`${what} failed (exit code ${result.status ?? result.error?.message}).`);
    return result;
  };
  mkdirSync(work, { recursive: true });
  const installer = join(work, "bridge-install.mjs");
  const shown = run("git", ["show", `${target.commit}:site/public/install.mjs`], { encoding: "utf8", maxBuffer: 16_000_000 });
  if (shown.status !== 0) throw new Error(`The bridge target ${target.commit} is not in this checkout (git fetch it first).`);
  writeFileSync(installer, shown.stdout);
  const copy = join(work, "copy");
  const from = !bridgeBase || bridgeBase === DEFAULT_CONTENT_URL ? LIVE_BRIDGE_BASE : bridgeBase;
  step("Installing the bridge target", process.execPath, [installer, "--dir", copy, "--channel", channel, "--base", from]);
  const installed = readInstalledRelease(copy);
  if (!Object.values(targets).some((entry) => sameCommit(installed.commit, entry.commit))) {
    throw new Error(`The bridge installed ${installed.commit}, which bridge.json does not name.`);
  }
  log(`Installed ${installed.version} (${installed.commit}) the way copies on the bridge were installed.`);
  // Its own update code, pointed at the candidate. Copies up to 6.4 read EDITH_UPDATE_URL.
  step("The bridge copy's update", process.execPath, [join(copy, "src", "main.js"), "update", "--channel", channel],
    { cwd: copy, env: { ...process.env, EDITH_UPDATE_URL: base, WINGMAN_UPDATE_URL: base, ORION_UPDATE_URL: base } });
  const named = checkActive(copy, channel, commit);
  log(`${installed.version} (${installed.commit}) updated itself to the candidate ${named}.`);
  return named;
}

function files(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : files(path);
    return [path];
  });
}

// The PowerShell scripts of an installed release that SignTool does not accept.
export function unsignedScripts(directory, verify) {
  return files(directory).filter((path) => needsSignature(path) && !verify(path));
}

function argument(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] ?? "" : null;
}

async function main(argv = process.argv.slice(2)) {
  const [command] = argv;
  if (command === "serve") {
    const release = argument(argv, "--release");
    if (!release) throw new Error("serve needs --release <signed release folder>.");
    const port = Number(argument(argv, "--port") ?? 0);
    const { base } = await serveCandidate(candidateRoutes(release, argument(argv, "--deps")), { port });
    const baseFile = argument(argv, "--base-file");
    if (baseFile) writeFileSync(baseFile, `${base}\n`);
    console.log(`Serving the candidate at ${base}`);
    return;
  }
  if (command === "check-active") {
    const named = checkActive(argument(argv, "--dir"), argument(argv, "--channel"), argument(argv, "--commit"));
    console.log(`versions/active.json names ${named}.`);
    return;
  }
  if (command === "bridge-test") {
    bridgeTest({ state: argument(argv, "--state"), channel: argument(argv, "--channel"), base: argument(argv, "--base"), commit: argument(argv, "--commit"),
      work: argument(argv, "--work"), bridgeBase: argument(argv, "--bridge-base") || null });
    return;
  }
  if (command === "check-signatures") {
    const { findSigntool } = await import("./release-build.js");
    const signtool = findSigntool();
    if (!signtool) throw new Error("No SignTool on this computer.");
    const directory = argument(argv, "--dir");
    const unsigned = unsignedScripts(directory, (path) => hasValidSignature({ signtool }, path, { env: process.env }));
    if (unsigned.length) throw new Error(`Not validly signed: ${unsigned.join(", ")}`);
    console.log(`Every PowerShell script in ${directory} carries a valid signature.`);
    return;
  }
  throw new Error("Usage: node scripts/release-candidate.js serve|check-active|bridge-test|check-signatures ...");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`release-candidate: ${error.message}`); process.exitCode = 1; });
}
