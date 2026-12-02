import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (name) => readFileSync(join(root, "scripts", "release-server", name), "utf8").replace(/\r\n/g, "\n");
const body = (script, name) => {
  const start = script.indexOf(`\n${name}() {\n`);
  assert.ok(start > 0, `function ${name}`);
  return script.slice(start, script.indexOf("\n}\n", start));
};

test("a release is tested, uploaded and checked live before the site and GitHub change", () => {
  const script = read("wingman-release");
  for (const name of ["publish_stable", "publish_beta"]) {
    const steps = ["require_secrets", "run_tests", "upload", "deploy_site", "verify_install", "record"].map((step) => body(script, name).indexOf(step));
    assert.ok(steps.every((index, i) => index > 0 && (i === 0 || index > steps[i - 1])), `${name} runs its steps in order`);
  }
  const upload = body(script, "upload");
  assert.match(upload, /scripts\/release-ftp\.js --channel "\$channel" --platform "\$PLATFORMS" --upload "\$UPLOAD_URL"/);
  assert.match(upload, /\[ "\$published" = "\$\(short HEAD\)" \]/, "the live manifest must name the commit");
  assert.match(body(script, "verify_install"), /install\.mjs --dir[^\n]*--channel "\$channel" --base "\$CONTENT_URL"/);
  assert.match(body(script, "publish_stable"), /is already released/, "a version is published to stable once");
  assert.match(body(script, "logged"), /flock -n 9/, "one release at a time: both channels write one tree");
});

// docs/maintaining.md, "Branches": the nightly is cut from next and stable
// comes from master with its PowerShell scripts signed.
test("beta is cut from next, and stable is never rebuilt unsigned", () => {
  const script = read("wingman-release");
  assert.match(script, /nightly\) [^\n]*publish_beta origin\/next nightly/);
  assert.match(script, /beta\) [^\n]*publish_beta "\$\{1:-origin\/next\}"/);
  assert.match(body(script, "fetch"), /refs\/heads\/master:[^\n]*refs\/heads\/next:/);
  assert.match(body(script, "publish_beta"), /on_branch "\$sha" next \|\| on_branch "\$sha" master \|\| fail/);
  const stable = body(script, "publish_stable");
  assert.match(stable, /rev-parse origin\/master/);
  assert.match(stable, /upload stable --sign/);
  assert.ok(stable.indexOf("require_signing") > 0 && stable.indexOf("require_signing") < stable.indexOf("run_tests"), "a stable this computer cannot sign stops before the tests");
  // Published with --sign from another computer: nothing is built again.
  const served = stable.indexOf('if [ "$(live_field stable commit)" = "$(short HEAD)" ]; then');
  const otherwise = stable.indexOf("\n  else\n", served);
  assert.ok(served > 0 && otherwise > served && otherwise < stable.indexOf("run_tests"), "tests and upload run only when stable does not serve the commit yet");
  assert.ok(stable.indexOf("\n  fi\n", otherwise) < stable.indexOf("deploy_site"), "the website and the GitHub release follow either way");
});

const git = (directory, ...args) => {
  const result = spawnSync("git", ["-C", directory, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

// #631: a clone of a repository whose default branch is next has a local
// next, which the command's fetch never moves.
test("a branch name given to beta or site means the branch on GitHub, not the checkout's own stale one", { skip: process.platform === "win32" }, (t) => {
  const script = read("wingman-release");
  const home = mkdtempSync(join(tmpdir(), "wingman-release-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const remote = join(home, "remote"), checkout = join(home, "EDITH");
  git(home, "init", "--quiet", "--initial-branch=next", remote);
  git(remote, "commit", "--quiet", "--allow-empty", "-m", "first");
  git(remote, "branch", "master");
  git(home, "clone", "--quiet", remote, checkout);
  const cloned = git(checkout, "rev-parse", "next");
  git(remote, "commit", "--quiet", "--allow-empty", "-m", "second");
  git(remote, "tag", "nightly-20261201");
  const head = git(remote, "rev-parse", "next");
  assert.notEqual(head, cloned);

  const resolve = (ref) => spawnSync("bash", ["-c", [`CHECKOUT='${checkout}'`, `${body(script, "fetch")}\n}`, `${body(script, "resolve_ref")}\n}`,
    'fetch; resolve_ref "$1"'].join("\n"), "bash", ref], { encoding: "utf8" });
  assert.equal(resolve("next").stdout.trim(), head);
  assert.equal(git(checkout, "rev-parse", "next"), cloned, "the checkout's own branch is still where the clone left it");
  assert.equal(resolve("origin/next").stdout.trim(), head);
  assert.equal(resolve("master").stdout.trim(), cloned, "a branch the checkout has no local copy of");
  assert.equal(resolve("nightly-20261201").stdout.trim(), head, "a tag");
  assert.equal(resolve(cloned.slice(0, 12)).stdout.trim(), cloned, "a commit");
  assert.deepEqual([resolve("nowhere").status, resolve("nowhere").stdout], [1, ""]);
  for (const name of ["publish_beta", "deploy_site_ref"]) assert.match(body(script, name), /sha=\$\(resolve_ref "\$(ref|1)"\) \|\| fail "unknown ref/, name);
});

// Runs the command's own `logged` and `verify_install` around stand-in steps.
function runLogged(steps) {
  const script = read("wingman-release");
  const home = mkdtempSync(join(tmpdir(), "wingman-release-test-"));
  const harness = [
    "set -euo pipefail",
    `STATE_DIR='${home}'; LOG_DIR=$STATE_DIR/logs; HISTORY=$STATE_DIR/history; CHECKOUT=$STATE_DIR; CONTENT_URL=; SITE_URL=`,
    `export TMPDIR='${home}'`,
    "say() { printf '%s\\n' \"$*\"; }; step() { say \"== $*\"; }; fail() { say \"$*\" >&2; exit 1; }",
    "short() { echo abc; }; node() { say \"node $1\"; }",
    `${body(script, "logged")}\n}`,
    `${body(script, "verify_install")}\n}`,
    steps,
    "logged beta release",
  ].join("\n");
  try {
    const result = spawnSync("bash", ["-c", harness], { encoding: "utf8" });
    return { ...result, history: readFileSync(join(home, "history"), "utf8"), left: readdirSync(home).filter((name) => name.startsWith("wingman-verify.")) };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("a step that fails stops the release, and a release that worked says so", { skip: process.platform === "win32" }, () => {
  const failed = runLogged("run_tests() { say testing; false; }\nrelease() { run_tests; say uploaded; }");
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout, /testing/);
  assert.doesNotMatch(failed.stdout, /uploaded/, "nothing is uploaded after failed tests");
  assert.match(failed.history, /beta\s+FAILED/);

  const worked = runLogged("record() { say recorded; }\nrelease() { verify_install beta; record; }");
  assert.equal(worked.status, 0, worked.stderr);
  assert.match(worked.stdout, /node site\/public\/install\.mjs\nnode scripts\/verify-install\.js\nrecorded/);
  assert.match(worked.history, /beta\s+ok/);
  assert.deepEqual(worked.left, [], "the trial install is removed");

  const notInstalled = runLogged("node() { return 3; }\nrecord() { say recorded; }\nrelease() { verify_install beta; record; }");
  assert.equal(notInstalled.status, 3);
  assert.doesNotMatch(notInstalled.stdout, /recorded/, "a release that does not install is not recorded");
  assert.deepEqual(notInstalled.left, []);
});

test("the nightly beta runs at midnight Pacific as the service account", () => {
  assert.match(read("wingman-release-nightly.timer"), /OnCalendar=\*-\*-\* 00:00:00 America\/Los_Angeles/);
  const service = read("wingman-release-nightly.service");
  assert.match(service, /User=wingman/);
  assert.match(service, /ExecStart=\/usr\/local\/bin\/wingman-release nightly/);
});

test("the release server's key can only deploy the site from a full commit id", { skip: process.platform === "win32" }, () => {
  const command = join(root, "scripts", "release-server", "site-deploy-command");
  for (const request of ["", "master", "abc123", "check; id", `${"a".repeat(40)} && id`, `${"a".repeat(40)}\nid`]) {
    const result = spawnSync("sh", [command], { env: { PATH: process.env.PATH, SSH_ORIGINAL_COMMAND: request }, encoding: "utf8" });
    assert.notEqual(result.status, 0, JSON.stringify(request));
    assert.match(result.stderr, /refused/, JSON.stringify(request));
  }
});
