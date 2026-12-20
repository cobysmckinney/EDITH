// Checks a copy of Orion that site/public/install.mjs just installed. The
// release workflow (.github/workflows/release.yml) runs it on the candidate
// served from the runner, so a release that cannot be installed or started
// fails the run before it is published, and again on the live release.
//   node scripts/verify-install.js --dir <folder> --commit <hex>
//        [--desktop] [--site <url>]
//   --commit   the commit that was published; the installed release.json
//              must name it.
//   --desktop  also unpack and test-start the pinned desktop runtime
//              (src/main.js check; Windows x64 only).
//   --site     also compare the installers the website serves
//              (install.mjs, install.ps1, install.sh) with this checkout and
//              warn when the site is behind. A warning never fails the run.
// Node.js built-ins only. It needs no signing key: the installer has already
// verified the manifest's signature and every file's SHA-256.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { argument, isMain } from "./cli.js";
import { displayVersion } from "../src/update/version-scheme.js";

const COMMIT = /^[0-9a-f]{7,40}$/;
// Modules whose import pulls in the agent, every tool and the model SDK.
export const LOAD_CHECK_MODULES = ["src/main.js", "src/cli.js", "src/tools.js", "src/api.js"];
export const SITE_INSTALLERS = ["install.mjs", "install.ps1", "install.sh"];
const FETCH_TIMEOUT_MS = 30_000;

// A release.json commit is the short form of the published commit, or the
// other way round.
export function sameCommit(installed, expected) {
  const a = String(installed ?? "").toLowerCase(), b = String(expected ?? "").toLowerCase();
  return COMMIT.test(a) && COMMIT.test(b) && (a.startsWith(b) || b.startsWith(a));
}

export function readInstalledRelease(directory) {
  let release;
  try { release = JSON.parse(readFileSync(join(directory, "release.json"), "utf8")); }
  catch (error) { throw new Error(`${directory} has no readable release.json (${error.code ?? error.message}), so nothing was installed there.`); }
  if (!release || typeof release.version !== "string" || typeof release.commit !== "string") {
    throw new Error(`${join(directory, "release.json")} does not name a version and commit.`);
  }
  return release;
}

export function checkInstalledCommit(release, expected) {
  if (!COMMIT.test(String(expected ?? "").toLowerCase())) throw new Error("--commit must be the published commit (7 to 40 hex digits).");
  if (!sameCommit(release.commit, expected)) {
    throw new Error(`The live server installed commit ${release.commit}, but ${expected} was published.`);
  }
}

// Imports the installed copy's main modules in a separate Node.js process
// with an empty home folder, so nothing of this machine's Orion is read.
export function loadInstalledCopy(directory, { run = spawnSync, node = process.execPath, env = process.env } = {}) {
  const home = mkdtempSync(join(tmpdir(), "orion-verify-home-"));
  const clean = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(?:ORION|WINGMAN|EDITH)_/i.test(name)));
  const urls = LOAD_CHECK_MODULES.map((file) => pathToFileURL(join(directory, file)).href);
  const bundle = join(directory, "src", "orion.js");
  const script = existsSync(bundle)
    ? `await import(${JSON.stringify(urls[0])});
       const { modules } = await import(${JSON.stringify(pathToFileURL(bundle).href)});
       for (const name of ["cli.js", "tools.js", "agent.js", "tui/index.js"]) await modules[name]();
       await (await modules["api.js"]()).loadModelSdk();
       console.log("loaded");`
    : `for (const url of ${JSON.stringify(urls)}) await import(url); console.log("loaded");`;
  try {
    const result = run(node, ["--input-type=module", "-e", script], {
      cwd: directory, encoding: "utf8", timeout: 120_000, windowsHide: true,
      env: { ...clean, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local") },
    });
    if (result.error) throw new Error(`The installed copy could not be started (${result.error.code ?? result.error.message}).`);
    if (result.status !== 0 || !/^loaded$/m.test(String(result.stdout ?? ""))) {
      // Node's own message, without the stack frames below it.
      const reason = String(result.stderr ?? "").split(/\r?\n/).filter((line) => line.trim() && !/^\s+at /.test(line)).slice(0, 12).join("\n");
      throw new Error(`The installed copy does not load (exit code ${result.status}).${reason ? `\n${reason}` : ""}`);
    }
  } finally { removeTreeSync(home, { maxRetries: 3, retryDelay: 200 }); }
}

// Unpacks and test-starts the desktop runtime the installed copy pins,
// through the launcher's check mode, which speaks for the active release.
export function checkDesktopRuntime(directory, { run = spawnSync, node = process.execPath } = {}) {
  const result = run(node, [join(directory, "src", "main.js"), "check", "--every-percent"], {
    cwd: directory, encoding: "utf8", timeout: 900_000, windowsHide: true, stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) throw new Error(`The desktop runtime check could not run (${result.error.code ?? result.error.message}).`);
  if (result.status !== 0) throw new Error(`The installed copy's desktop runtime does not start (exit code ${result.status}).`);
  return String(result.stdout ?? "").trim();
}

const sameText = (a, b) => a.replace(/\r\n/g, "\n") === b.replace(/\r\n/g, "\n");

// Names of the installers the site serves that differ from this checkout
// (or could not be fetched). The site is deployed by hand, so it can lag.
export async function staleSiteInstallers(siteUrl, { read = readFileSync, fetchText = fetchSiteText, root = repositoryRoot() } = {}) {
  const base = siteUrl.endsWith("/") ? siteUrl : `${siteUrl}/`;
  const stale = [];
  for (const name of SITE_INSTALLERS) {
    let live;
    try { live = await fetchText(new URL(name, base).href); }
    catch (error) { stale.push({ name, reason: `could not be fetched (${error.message})` }); continue; }
    if (!sameText(live, read(join(root, "site", "public", name), "utf8"))) stale.push({ name, reason: "differs from the released commit" });
  }
  return stale;
}

async function fetchSiteText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: "error" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

function repositoryRoot() {
  return fileURLToPath(new URL("../", import.meta.url));
}

// GitHub Actions shows ::warning:: lines on the run's summary page.
const warn = (message) => console.log(process.env.GITHUB_ACTIONS ? `::warning::${message}` : `Warning: ${message}`);

export async function main(argv = process.argv.slice(2), steps = {}) {
  const directory = argument(argv, "--dir"), commit = argument(argv, "--commit");
  if (!directory || !commit) throw new Error("Usage: node scripts/verify-install.js --dir <folder> --commit <hex> [--desktop] [--site <url>]");
  const target = resolve(directory);
  const release = readInstalledRelease(target);
  checkInstalledCommit(release, commit);
  const shown = displayVersion(release.version);
  const version = shown === release.version ? shown : `${shown} (${release.version})`;
  console.log(`Installed from the live server on ${process.platform}-${process.arch}: Orion ${version}, commit ${release.commit}, channel ${release.channel ?? "unknown"}.`);
  (steps.loadInstalledCopy ?? loadInstalledCopy)(target);
  console.log("The installed copy loads: " + LOAD_CHECK_MODULES.join(", ") + ".");
  if (argv.includes("--desktop")) console.log((steps.checkDesktopRuntime ?? checkDesktopRuntime)(target));
  const site = argument(argv, "--site");
  if (site) {
    const stale = await (steps.staleSiteInstallers ?? staleSiteInstallers)(site);
    for (const { name, reason } of stale) warn(`${new URL(name, site.endsWith("/") ? site : `${site}/`).href} ${reason}. Deploy site/public so new installs use the current installer.`);
    if (!stale.length) console.log(`The installers served by ${site} match the released commit.`);
  }
}

if (isMain(import.meta.url)) {
  main().catch((error) => {
    console.error(process.env.GITHUB_ACTIONS ? `::error::${error.message.split("\n")[0]}` : `Verification failed: ${error.message}`);
    if (process.env.GITHUB_ACTIONS) console.error(error.message);
    process.exitCode = 1;
  });
}
