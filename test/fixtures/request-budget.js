// The request budget snapshot (#783): what Wingman's requests cost, per
// surface, protocol and request, recorded in request-budget.json and
// checked by test/request-budget.test.js.
//
// A change that makes requests larger or smaller on purpose updates the
// snapshot in the same commit:
//   npm run budget:update
// (or UPDATE_REQUEST_BUDGET=1 node --test test/request-budget.test.js).
// That measures this machine's platform family as it is and the other one
// by standing in for its platform, and rewrites only "families": the
// budgets, prefix targets and the 6.4.0 baseline are edited by hand.
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const FIXTURE_PATH = fileURLToPath(new URL("./request-budget.json", import.meta.url));
const RUNNER = fileURLToPath(new URL("./request-budget-run.js", import.meta.url));
export const SURFACES = ["terminal", "desktop"];
// The platform each family is measured as when it is not this machine's.
const STAND_IN = { win32: "win32", posix: "linux" };

export const familyOf = (platform = process.platform) => (platform === "win32" ? "win32" : "posix");

// One surface of one family, from its own process. dump: a folder to write
// each measured request to (REQUEST_BUDGET_DUMP).
async function measureSurface(surface, family, dump = "") {
  const platform = family === familyOf() ? process.platform : STAND_IN[family];
  const { stdout } = await promisify(execFile)(process.execPath, [RUNNER, surface, platform, dump],
    { maxBuffer: 16 * 1024 * 1024, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  return JSON.parse(stdout);
}

export async function measureFamily(family = familyOf(), dump = process.env.REQUEST_BUDGET_DUMP ?? "") {
  const results = await Promise.all(SURFACES.map((surface) => measureSurface(surface, family, dump)));
  return Object.fromEntries(SURFACES.map((surface, index) => [surface, results[index]]));
}

export function readFixture() {
  return JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
}

// Rewrites the measured families, keeping everything else in the file.
export async function updateFixture() {
  const fixture = readFixture();
  const families = {};
  for (const family of ["win32", "posix"]) families[family] = await measureFamily(family);
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ ...fixture, families }, null, 2)}\n`);
  return families;
}

// Every number that differs between two snapshots, as "path: old -> new".
export function snapshotDifferences(recorded, measured, path = "") {
  if (typeof recorded !== "object" || recorded === null || typeof measured !== "object" || measured === null) {
    return JSON.stringify(recorded) === JSON.stringify(measured) ? [] : [`${path}: ${JSON.stringify(recorded)} -> ${JSON.stringify(measured)}`];
  }
  const keys = [...new Set([...Object.keys(recorded), ...Object.keys(measured)])];
  return keys.flatMap((key) => snapshotDifferences(recorded[key], measured[key], path ? `${path}.${key}` : key));
}

// Entries of one family's snapshot whose "surface.protocol.request" matches
// a pattern with * for any one part.
export function matching(snapshot, pattern) {
  const [surface, protocol, request] = pattern.split(".");
  const any = (part, value) => part === "*" || part === value;
  return Object.entries(snapshot).flatMap(([surfaceName, protocols]) => Object.entries(protocols)
    .flatMap(([protocolName, requests]) => Object.entries(requests)
      .filter(([requestName]) => any(surface, surfaceName) && any(protocol, protocolName) && any(request, requestName))
      .map(([requestName, entry]) => [`${surfaceName}.${protocolName}.${requestName}`, entry])));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--update")) {
  const families = await updateFixture();
  for (const [family, surfaces] of Object.entries(families)) {
    console.log(`${family}: terminal native first request ${surfaces.terminal.native.turn1_round1.chars} characters`);
  }
  console.log(`Wrote ${FIXTURE_PATH}`);
}
