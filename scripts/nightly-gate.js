// Whether tonight's beta may be built (#803; docs/github-releases-plan.md,
// 3.2: "Nightly also needs the full Windows run to be green"). release.yml's
// scheduled run reads the newest scheduled run of nightly.yml on next from
// the Actions API and passes it here: the beta goes ahead only when that run
// finished green within the last day, and it is built from the commit that
// run tested, even when next has moved since.
//
//   gh api "repos/<repo>/actions/workflows/nightly.yml/runs?branch=next&event=schedule&per_page=1" \
//     | node scripts/nightly-gate.js
// writes green=true|false and sha=<commit> to $GITHUB_OUTPUT (else stdout),
// and says why when it is not green.
import { appendFileSync, readFileSync } from "node:fs";
import { isEntryPoint } from "../src/entry-point.js";

export const MAX_NIGHTLY_AGE_HOURS = 24;

// { green, sha, reason } for the API's list of runs (newest first).
export function nightlyGate(response, now = Date.now(), maxAgeHours = MAX_NIGHTLY_AGE_HOURS) {
  const run = response?.workflow_runs?.[0];
  if (!run) return { green: false, sha: "", reason: "no scheduled nightly of next has run" };
  const where = run.html_url ? ` (${run.html_url})` : "";
  if (run.status !== "completed") return { green: false, sha: "", reason: `the nightly is still ${run.status}${where}` };
  if (run.conclusion !== "success") return { green: false, sha: "", reason: `the nightly finished ${run.conclusion ?? "without a result"}${where}` };
  const age = now - Date.parse(run.created_at);
  if (!(age >= 0 && age <= maxAgeHours * 3_600_000)) return { green: false, sha: "", reason: `the newest nightly is older than ${maxAgeHours} hours${where}` };
  if (!/^[0-9a-f]{40}$/.test(run.head_sha ?? "")) return { green: false, sha: "", reason: `the nightly names no commit${where}` };
  return { green: true, sha: run.head_sha, reason: `the nightly${where} passed` };
}

function main() {
  let response = null;
  try { response = JSON.parse(readFileSync(0, "utf8")); } catch { response = null; }
  const gate = nightlyGate(response);
  const lines = `green=${gate.green}\nsha=${gate.sha}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
  else process.stdout.write(lines);
  console.log(gate.green ? `Building the beta from ${gate.sha}: ${gate.reason}.` : `::warning::No beta tonight: ${gate.reason}.`);
}

if (isEntryPoint(import.meta.url)) main();
