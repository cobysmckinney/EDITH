// CI (#803): what a pull request runs on Windows (scripts/ci-changes.js),
// the nightly's verdict (scripts/nightly-verdict.js), the gate the nightly
// beta waits on (scripts/nightly-gate.js), and ci.yml and nightly.yml as text.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifyChanges, mergeChanges, FULL_LABEL } from "../scripts/ci-changes.js";
import { flakyText, readReports, summaryText, verdict } from "../scripts/nightly-verdict.js";
import { nightlyGate } from "../scripts/nightly-gate.js";
import { POWERSHELL_LANE } from "./helpers/lanes.js";
import { temporaryFolder } from "./helpers/fixture-home.js";

const root = new URL("../", import.meta.url);
const read = (name) => readFileSync(new URL(`.github/workflows/${name}`, root), "utf8").replace(/\r\n/g, "\n");

test("Markdown alone checks the manual and release notes without installing dependencies or leaving required jobs pending", () => {
  const files = ["docs/releases/unreleased/a.md", "README.md"];
  assert.deepEqual(classifyChanges(files), { linux: false, windows: false, powershell: false });
  assert.deepEqual(classifyChanges([...files, ""]), { linux: false, windows: false, powershell: false });
  assert.deepEqual(classifyChanges(files, [FULL_LABEL]), { linux: true, windows: true, powershell: true });
  assert.deepEqual(classifyChanges([...files, "src/index.js"]), { linux: true, windows: true, powershell: false });
  const ci = read("ci.yml").split("  test-windows:")[0];
  assert.doesNotMatch(ci, /paths(?:-ignore)?:/);
  assert.match(ci, /if: steps\.classify\.outputs\.linux == 'false'\n\s+run: npm run docs:check/);
  const scripts = JSON.parse(readFileSync(new URL("package.json", root), "utf8")).scripts;
  assert.match(scripts["docs:check"], /--test test\/docs\.test\.js && node scripts\/release-notes\.js check/);
  const heavySteps = ci.split(/\n      - /).filter((step) => /run: npm (?:ci|test|run build)|git diff --quiet/.test(step));
  assert.equal(heavySteps.length, 4);
  for (const step of heavySteps) {
    assert.match(step, /if: steps\.classify\.outputs\.linux != 'false'/);
  }
});

test("a documentation-only pull request runs nothing on Windows", () => {
  assert.deepEqual(classifyChanges(["docs/providers.md", "README.md", "design/review.html", "docs/releases/unreleased/x.md", "site/index.html"]),
    { linux: true, windows: false, powershell: false });
});

test("a renderer-only pull request runs the Windows tests but not the 5.1 lane", () => {
  assert.deepEqual(classifyChanges(["src/desktop/renderer/App.jsx", "src/desktop/styles.css"]), { linux: true, windows: true, powershell: false });
  assert.deepEqual(classifyChanges(["src/agent/turn-loop.js"]), { linux: true, windows: true, powershell: false });
});

test("host selection, diagnostics, move recovery and notifications run their own checks in the 5.1 lane", () => {
  for (const [path, suite] of [
    ["src/constants.js", "shell-platform.test.js"],
    ["src/debug.js", "launcher-modes.test.js"],
    ["src/file-move.js", "file-tools.test.js"],
    ["src/notify.js", "notify.test.js"],
  ]) {
    assert.deepEqual(classifyChanges([path]), { linux: true, windows: true, powershell: true }, path);
    assert.ok(POWERSHELL_LANE.includes(suite), suite);
    assert.equal(classifyChanges([`test/${suite}`]).powershell, true, suite);
  }
});

test("what starts PowerShell, updates or installs runs the 5.1 lane", () => {
  for (const path of ["src/ps-session.js", "src/shell.js", "src/powershell-run.js", "src/script-check-worker.ps1", "src/windows-system.js",
    "src/features/remote-hosts.js", "src/features/windows-admin.js", "src/update/updater.js", "src/desktop/launch.js", "scripts/install-orion.ps1", "scripts/install-wingman.ps1", "scripts/install-edith.ps1",
    "site/public/install.ps1", "site/public/install.mjs", "test/helpers/lanes.js", "package-lock.json", ".github/workflows/ci.yml",
    ...POWERSHELL_LANE.map((name) => `test/${name}`)]) {
    assert.deepEqual(classifyChanges([path]), { linux: true, windows: true, powershell: true }, path);
  }
  assert.deepEqual(classifyChanges(["src\\update\\versions.js"]), { linux: true, windows: true, powershell: true }, "Windows separators");
});

test("the windows-full label, or a change list that could not be read, runs everything", () => {
  assert.deepEqual(classifyChanges(["docs/a.md"], [FULL_LABEL]), { linux: true, windows: true, powershell: true });
  assert.deepEqual(classifyChanges(null), { linux: true, windows: true, powershell: true });
  assert.deepEqual(classifyChanges([]), { linux: true, windows: true, powershell: true });
  assert.equal(FULL_LABEL, "windows-full");
});

test("the merge diff includes deletions and both sides of renames, and errors run both lanes", () => {
  const names = mergeChanges((command, args) => {
    assert.equal(command, "git");
    assert.deepEqual(args, ["diff", "--name-only", "-z", "--no-renames", "HEAD^1", "HEAD", "--"]);
    return { status: 0, stdout: "docs/renamed guide.md\0src/update/old.js\0" };
  });
  assert.deepEqual(names, ["docs/renamed guide.md", "src/update/old.js"]);
  assert.deepEqual(classifyChanges(names), { linux: true, windows: true, powershell: true });
  for (const result of [{ status: 1 }, { status: 0, stdout: "" }, { status: 0, stdout: "docs/a.md" },
    { status: 0, stdout: "docs/a\nb.md\0" }, { status: 0, stdout: "docs/a.md\0", error: new Error("truncated") }]) {
    assert.deepEqual(classifyChanges(mergeChanges(() => result)), { linux: true, windows: true, powershell: true });
  }
});

const report = (failed = [], lanes = { main: { passed: !failed.length, complete: true }, process: { passed: true, complete: true } }) =>
  ({ passed: !failed.length, lanes, files: {}, failed: failed.map((name) => ({ lane: "main", file: "test/a.test.js", name })) });

test("the nightly: a test failing in every run is broken, in some runs flaky", () => {
  const result = verdict({
    "powershell-7": [report(["always", "once"]), report(["always"]), report(["always", "twice"])],
    "powershell-5.1": [report(), report(["twice"]), report()],
  });
  assert.equal(result.red, true);
  assert.deepEqual(result.broken.map((entry) => `${entry.edition} ${entry.test}`), ["powershell-7 test/a.test.js › always"]);
  assert.deepEqual(result.flaky.map((entry) => `${entry.edition} ${entry.test} ${entry.failures}/${entry.runs}`),
    ["powershell-7 test/a.test.js › once 1/3", "powershell-5.1 test/a.test.js › twice 1/3", "powershell-7 test/a.test.js › twice 1/3"]);
  assert.match(summaryText(result), /## Nightly: red[\s\S]*Failed in every run:[\s\S]*Failed only sometimes/);
  assert.match(flakyText(result, { commit: "abc", date: "2026-12-12" }), /^Nightly 2026-12-12 at abc: these tests failed only in some runs\.\n\n- `test\/a\.test\.js › once`/);
});

test("the nightly: flaky tests alone stay green; a run that did not finish is red", () => {
  const flakyOnly = verdict({ "powershell-7": [report(["once"]), report(), report()] });
  assert.equal(flakyOnly.red, false);
  assert.equal(flakyOnly.flaky.length, 1);
  assert.equal(verdict({ "powershell-7": [report(), report(), report()] }).red, false);
  assert.equal(flakyText(verdict({ "powershell-7": [report()] })), "");
  const missing = verdict({ "powershell-7": [report(), null, report()] });
  assert.equal(missing.red, true);
  assert.match(missing.incomplete[0].reason, /did not finish/);
  const crashed = verdict({ "powershell-7": [report([], { main: { passed: false, complete: false } }), report(), report()] });
  assert.equal(crashed.red, true);
  const unnamed = verdict({ "powershell-7": [report([], { main: { passed: false, complete: true } }), report(), report()] });
  assert.match(unnamed.incomplete[0].reason, /failed without a named test/);
});

test("the nightly reads each run's report, as artifacts download them", (t) => {
  const folder = temporaryFolder("edith-nightly-", t);
  mkdirSync(join(folder, "powershell-7-1"));
  writeFileSync(join(folder, "powershell-7-1", "powershell-7-1.json"), JSON.stringify(report(["x"])));
  writeFileSync(join(folder, "powershell-7-2.json"), "not json");
  const reports = readReports(folder, 2, ["powershell-7"]);
  assert.equal(reports["powershell-7"][0].failed[0].name, "x");
  assert.equal(reports["powershell-7"][1], null);
});

test("the nightly beta waits for a green scheduled nightly of the last day, and takes its commit", () => {
  const now = Date.parse("2026-12-12T11:17:00Z");
  const run = { status: "completed", conclusion: "success", head_sha: "a".repeat(40), created_at: "2026-12-12T08:17:00Z", html_url: "https://example.test/run" };
  assert.deepEqual(nightlyGate({ workflow_runs: [run] }, now), { green: true, sha: "a".repeat(40), reason: "the nightly (https://example.test/run) passed" });
  assert.match(nightlyGate({ workflow_runs: [{ ...run, conclusion: "failure" }] }, now).reason, /finished failure/);
  assert.match(nightlyGate({ workflow_runs: [{ ...run, status: "in_progress", conclusion: null }] }, now).reason, /still in_progress/);
  assert.match(nightlyGate({ workflow_runs: [{ ...run, created_at: "2026-12-10T08:17:00Z" }] }, now).reason, /older than 24 hours/);
  assert.match(nightlyGate({ workflow_runs: [{ ...run, head_sha: "next" }] }, now).reason, /no commit/);
  assert.equal(nightlyGate({ workflow_runs: [] }, now).green, false);
  assert.equal(nightlyGate(null, now).green, false);
});

test("ci.yml: Windows runs on the desktop runtime's Node, and only what the Linux job asks for", () => {
  const ci = read("ci.yml");
  assert.match(ci, /needs: test-linux\n\s+if: needs\.test-linux\.outputs\.windows != 'false'/);
  assert.equal((ci.match(/runs-on: ubuntu-latest/g) ?? []).length, 1);
  assert.match(ci, /fetch-depth: 2[\s\S]*gh api --paginate [^\n]*windows-full[\s\S]*unset GH_TOKEN\n\s+node scripts\/ci-changes\.js --merge --labels "\$labels"/);
  assert.doesNotMatch(ci, /pulls\/\$PR\/files/);
  assert.match(ci, /ELECTRON_RUN_AS_NODE: '1'\n\s+run: \|\n\s+& \$env:ORION_TEST_ELECTRON scripts\/run-tests\.js \| Out-Host\n\s+if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/);
  assert.match(ci, /if: needs\.test-linux\.outputs\.powershell != 'false'\n\s+env:\n\s+ELECTRON_RUN_AS_NODE: '1'\n\s+ProgramW6432: .*\n\s+run: \|\n.*\n\s+& \$env:ORION_TEST_ELECTRON scripts\/run-tests\.js --lane powershell \| Out-Host\n\s+if \(\$LASTEXITCODE -ne 0\)/);
  assert.doesNotMatch(ci.slice(ci.indexOf("  test-windows:")), /- run: npm test\n/, "Windows does not run the tests on setup-node's Node");
});

// electron.exe is a Windows GUI program: PowerShell starts one without waiting
// for it or reading its exit code unless its output is piped, so an unpiped
// test step passes after the first few tests (wave 8's first Windows run).
test("every workflow pipes electron.exe, so PowerShell waits for the tests and reads their exit code", () => {
  let steps = 0;
  for (const file of ["ci.yml", "nightly.yml", "release.yml"]) {
    for (const line of read(file).split("\n").filter((text) => /^\s*(run: '?)?& \$env:ORION_TEST_ELECTRON\b/.test(text))) {
      steps += 1;
      assert.match(line, /\| Out-Host'?$/, `${file}: ${line.trim()}`);
    }
  }
  assert.ok(steps >= 4, `found ${steps} electron.exe test steps`);
});

test("nightly.yml: three runs on each PowerShell edition, a verdict, and the flaky-tests issue", () => {
  const nightly = read("nightly.yml");
  assert.match(nightly, /schedule:\n\s+# .*\n\s+- cron: '17 8 \* \* \*'/);
  assert.match(nightly, /edition: \[powershell-7, powershell-5\.1\]\n\s+run: \[1, 2, 3\]/);
  assert.match(nightly, /scripts\/run-tests\.js @lane --report/);
  assert.match(nightly, /node scripts\/nightly-verdict\.js --reports reports --runs 3/);
  assert.match(nightly, /--title "Flaky tests \(nightly\)" --label flaky/);
  assert.match(nightly, /\npermissions:\n {2}contents: read\n/);
  // Only the verdict may write issues.
  assert.equal((nightly.match(/issues: write/g) ?? []).length, 1);
  assert.doesNotMatch(nightly, /pull_request|workflow_run|secrets\./);
  for (const [, action, comment] of nightly.matchAll(/uses:\s*(\S+)(.*)$/gm)) {
    assert.match(action, /^actions\/[a-z-]+@[0-9a-f]{40}$/, action);
    assert.match(comment, /^ # v\d+\.\d+\.\d+$/, action);
  }
});
