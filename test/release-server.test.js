import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
// comes from master; both ship their PowerShell scripts signed (#734).
test("beta is cut from next, and neither channel is built unsigned", () => {
  const script = read("wingman-release");
  assert.match(script, /nightly\) [^\n]*publish_beta origin\/next nightly/);
  assert.match(script, /beta\) [^\n]*publish_beta "\$\{1:-origin\/next\}"/);
  assert.match(body(script, "fetch"), /refs\/heads\/master:[^\n]*refs\/heads\/next:/);
  assert.match(body(script, "publish_beta"), /on_branch "\$sha" next \|\| on_branch "\$sha" master \|\| fail/);
  const beta = body(script, "publish_beta");
  assert.match(beta, /upload beta --sign/);
  assert.ok(beta.indexOf("require_signing") > 0 && beta.indexOf("require_signing") < beta.indexOf("run_tests"), "a beta this computer cannot sign stops before the tests");
  const stable = body(script, "publish_stable");
  assert.match(stable, /rev-parse origin\/master/);
  assert.match(stable, /upload stable --sign/);
  assert.ok(stable.indexOf("require_signing") > 0 && stable.indexOf("require_signing") < stable.indexOf("run_tests"), "a stable this computer cannot sign stops before the tests");
  assert.ok(stable.indexOf("require_release_notes") > 0 && stable.indexOf("require_release_notes") < stable.indexOf("run_tests"), "a stable without its release notes stops before the tests");
  // The commit's own signing code decides, and one from before jsign still answers.
  assert.match(body(script, "require_signing"), /signing\.scriptSigningSetup \?\? signing\.signingSetup/);
  assert.match(body(script, "main"), /export EDITH_SIGNING_DIR=\$SIGNING_DIR WINGMAN_SIGNING_IDENTITY=\$SIGNING_IDENTITY/);
  assert.match(script, /\nSIGNING_DIR=\$CONFIG_DIR\/signing\nSIGNING_IDENTITY=\$CONFIG_DIR\/azure-signing\.json\n/);
  assert.match(body(script, "check"), /check_signing/);
  // Published with --sign from another computer: nothing is built again.
  const served = stable.indexOf('if [ "$(live_field stable commit)" = "$(short HEAD)" ]; then');
  const otherwise = stable.indexOf("\n  else\n", served);
  assert.ok(served > 0 && otherwise > served && otherwise < stable.indexOf("run_tests"), "tests and upload run only when stable does not serve the commit yet");
  assert.ok(stable.indexOf("\n  fi\n", otherwise) < stable.indexOf("deploy_site"), "the website and the GitHub release follow either way");
});

// env: more environment for the command (a commit's dates).
const git = (directory, ...args) => {
  const env = typeof args.at(-1) === "object" ? args.pop() : {};
  const result = spawnSync("git", ["-C", directory, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args],
    { encoding: "utf8", env: { ...process.env, ...env } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
// A function the command defines on one line.
const oneLine = (script, name) => {
  const line = script.split("\n").find((text) => text.startsWith(`${name}() { `) && text.endsWith(" }"));
  assert.ok(line, `function ${name}`);
  return line;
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

// #682 (a): beta copies run whichever of beta and stable was released later
// (the commit's date), so the install check after uploading an older commit
// installed stable and failed, with the release already live and unrecorded.
test("a commit the live stable release is not older than is not published to beta", { skip: process.platform === "win32" }, (t) => {
  const script = read("wingman-release");
  const home = mkdtempSync(join(tmpdir(), "wingman-release-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const remote = join(home, "remote"), checkout = join(home, "EDITH");
  git(home, "init", "--quiet", "--initial-branch=next", remote);
  const at = "2026-12-01T10:00:00+00:00";
  git(remote, "commit", "--quiet", "--allow-empty", "-m", "first", { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
  git(remote, "branch", "master");
  git(home, "clone", "--quiet", remote, checkout);
  const sha = git(checkout, "rev-parse", "--short=12", "origin/next");
  const harness = [
    "set -euo pipefail",
    `CHECKOUT='${checkout}'`,
    "say() { printf '%s\\n' \"$*\"; }; fail() { say \"$*\" >&2; exit 1; }",
    `node() { '${process.execPath}' "$@"; }`,
    "require_secrets() { :; }; fetch() { :; }; checkout() { :; }; serving() { :; }",
    "live_field() { case \"$1.$2\" in stable.commit) say \"$STABLE_COMMIT\";; stable.releasedAt) say \"$STABLE_DATE\";; esac; }",
    "require_signing() { :; }; run_tests() { say tests; }; upload() { say \"upload $*\"; }; deploy_site() { say site; }; verify_install() { say \"verify $*\"; }; record() { say \"record $2\"; }",
    ...["short", "remote_tag", "released_tags", "on_branch"].map((name) => oneLine(script, name)),
    ...["resolve_ref", "stable_overtakes", "nightly_tag", "publish_beta"].map((name) => `${body(script, name)}\n}`),
    'publish_beta "$@"',
  ].join("\n");
  const beta = (stable, ...args) => spawnSync("bash", ["-c", harness, "bash", ...args],
    { encoding: "utf8", env: { ...process.env, STABLE_COMMIT: stable.commit ?? "", STABLE_DATE: stable.releasedAt ?? "" } });
  const newerStable = { commit: "fedcba987654", releasedAt: "2026-12-01T03:00:00-08:00" };

  const nightly = beta(newerStable, "origin/next", "nightly");
  assert.equal(nightly.status, 0, nightly.stderr);
  assert.match(nightly.stdout, new RegExp(`^Nothing published: ${sha} is from 2026-12-01T10:00:00(Z|\\+00:00), not later than the live stable release \\(2026-12-01T03:00:00-08:00\\)`));
  assert.doesNotMatch(nightly.stdout, /tests|upload|record/, "the nightly has nothing to do, and does not fail");

  const byHand = beta(newerStable, "next");
  assert.equal(byHand.status, 1);
  assert.match(byHand.stderr, /not later than the live stable release[^\n]*Publish a newer commit/);
  assert.doesNotMatch(byHand.stdout, /tests|upload|record/, "nothing is tested or uploaded");

  for (const [why, stable] of [["stable is older", { commit: "fedcba987654", releasedAt: "2026-12-01T09:59:59+00:00" }],
    ["stable serves this commit", { commit: sha, releasedAt: at }], ["no stable release yet", {}]]) {
    const published = beta(stable, "next");
    assert.equal(published.status, 0, `${why}: ${published.stderr}`);
    // master is this commit here, so the website is deployed too.
    assert.match(published.stdout, /tests\nupload beta --sign\nsite\nverify beta site\nrecord beta\n$/, why);
  }
});

// #682 (b): docs/maintaining.md has the maintainer push a vendored-v* tag for
// the vendored bundle, and "v*" matched it.
test("a vendored-v* tag does not make the nightly treat a commit as released", { skip: process.platform === "win32" }, (t) => {
  const script = read("wingman-release");
  const checkout = mkdtempSync(join(tmpdir(), "wingman-release-test-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  git(checkout, "init", "--quiet");
  git(checkout, "commit", "--quiet", "--allow-empty", "-m", "first");
  const released = () => spawnSync("bash", ["-c", `CHECKOUT='${checkout}'\n${oneLine(script, "released_tags")}\nreleased_tags HEAD`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
  git(checkout, "tag", "vendored-v6.3.0");
  assert.deepEqual(released(), []);
  git(checkout, "tag", "v6.3.0");
  git(checkout, "tag", "nightly-20261201");
  assert.deepEqual(released(), ["nightly-20261201", "v6.3.0"]);
});

// #682 (d): the usage text is the header's command list, and nothing before it.
test("wingman-release without a command lists its commands", { skip: process.platform === "win32" }, () => {
  const none = mkdtempSync(join(tmpdir(), "wingman-release-test-"));
  try {
    const result = spawnSync("bash", [join(root, "scripts", "release-server", "wingman-release")], { encoding: "utf8", env: { ...process.env, WINGMAN_RELEASE_CONFIG: none } });
    assert.equal(result.status, 2);
    const lines = result.stdout.split("\n");
    assert.match(lines[0], /^ {2}wingman-release stable {2,}\S/);
    assert.deepEqual(lines.filter((line) => /^ {2}wingman-release /.test(line)).map((line) => line.trim().split(/\s+/)[1]), ["stable", "beta", "nightly", "site", "status", "check"]);
    assert.ok(lines.filter(Boolean).every((line) => /^ {2}(wingman-release | {10,})/.test(line)), result.stdout);
    assert.equal(lines.at(-1), "");
    assert.doesNotMatch(result.stdout, /README|signing key/);
  } finally { rmSync(none, { recursive: true, force: true }); }
});

// #730: a stable's GitHub release body is its release notes file, and a
// stable whose commit has none stops before the tests.
test("a stable's GitHub release is its release notes file", { skip: process.platform === "win32" }, (t) => {
  const script = read("wingman-release");
  const checkout = mkdtempSync(join(tmpdir(), "wingman-release-test-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const harness = (steps) => [
    "set -euo pipefail",
    `CHECKOUT='${checkout}'; REPO=owner/repo`,
    "say() { printf '%s\\n' \"$*\"; }; step() { :; }; fail() { say \"$*\" >&2; exit 1; }",
    "git() { echo 0123456789abcdef; }; version_at() { echo 27.1.0; }; short() { echo 0123456789ab; }",
    "node() { [ \"$1 $2\" = 'scripts/release-notes.js path' ] && echo docs/releases/27.1.md; }",
    "github() { if [ \"$1 $2\" = 'release view' ]; then return 1; fi; printf '%s\\n' \"$@\"; }",
    ...["stable_notes_file", "require_release_notes", "record"].map((name) => `${body(script, name)}\n}`),
    steps,
  ].join("\n");
  const run = (steps) => spawnSync("bash", ["-c", harness(steps)], { encoding: "utf8" });

  const missing = run("require_release_notes; say tested");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /stable 27\.1\.0 needs its release notes in docs\/releases\/27\.1\.md/);
  const without = run("record v27.1.0 stable");
  assert.match(without.stdout, /--generate-notes\n--latest/, "a stable recorded from a commit without the file");

  mkdirSync(join(checkout, "docs", "releases"), { recursive: true });
  writeFileSync(join(checkout, "docs", "releases", "27.1.md"), "# Wingman 27.1\n\n- A change.\n");
  assert.equal(run("require_release_notes; say tested").stdout, "tested\n");
  const recorded = run("record v27.1.0 stable");
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.ok(recorded.stdout.includes(`--notes-file\n${checkout}/docs/releases/27.1.md\n--latest`), recorded.stdout);
  assert.doesNotMatch(recorded.stdout, /--generate-notes/);
  assert.match(run("record nightly-20270101 beta").stdout, /--generate-notes/, "a beta's release keeps GitHub's generated notes");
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
