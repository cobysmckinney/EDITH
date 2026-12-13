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
// comes from master with its PowerShell scripts signed.
test("beta is cut from next, and stable is never rebuilt unsigned", () => {
  const script = read("wingman-release");
  assert.match(script, /nightly\) [^\n]*logged nightly nightly/);
  assert.match(body(script, "nightly"), /publish_beta origin\/next nightly/);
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

// #725: a release's date is when it is signed, so a nightly is always newer
// than the live stable release. The check that refused a commit older than
// stable (#682 (a)) is gone, and so is the merge of master into next it needed.
test("a nightly is published whatever the date of the live stable release", { skip: process.platform === "win32" }, (t) => {
  const script = read("wingman-release");
  assert.equal(script.includes("stable_overtakes"), false);
  const home = mkdtempSync(join(tmpdir(), "wingman-release-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const remote = join(home, "remote"), checkout = join(home, "EDITH");
  git(home, "init", "--quiet", "--initial-branch=next", remote);
  const at = "2026-12-01T10:00:00+00:00";
  git(remote, "commit", "--quiet", "--allow-empty", "-m", "first", { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
  git(remote, "branch", "master");
  git(home, "clone", "--quiet", remote, checkout);
  const harness = [
    "set -euo pipefail",
    `CHECKOUT='${checkout}'`,
    "say() { printf '%s\\n' \"$*\"; }; fail() { say \"$*\" >&2; exit 1; }",
    "require_secrets() { :; }; fetch() { :; }; checkout() { :; }; serving() { :; }",
    "live_field() { case \"$1.$2\" in stable.commit) say fedcba987654;; stable.releasedAt) say 2026-12-02T00:00:00Z;; esac; }",
    "run_tests() { say tests; }; upload() { say \"upload $*\"; }; deploy_site() { say site; }; verify_install() { say \"verify $*\"; }; record() { say \"record $2\"; }",
    ...["short", "remote_tag", "released_tags", "on_branch"].map((name) => oneLine(script, name)),
    ...["resolve_ref", "nightly_tag", "publish_beta"].map((name) => `${body(script, name)}\n}`),
    'publish_beta "$@"',
  ].join("\n");
  for (const args of [["origin/next", "nightly"], ["next"]]) {
    const published = spawnSync("bash", ["-c", harness, "bash", ...args], { encoding: "utf8" });
    assert.equal(published.status, 0, published.stderr);
    // master is this commit here, so the website is deployed too.
    assert.match(published.stdout, /tests\nupload beta\nsite\nverify beta site\nrecord beta\n$/, args.join(" "));
  }
});

// #724: the nightly renews any channel within 45 days of expiry before it
// publishes, so stable, which has no nightly, never reaches its expiry.
test("the nightly renews manifests close to expiry, then publishes beta", () => {
  const script = read("wingman-release");
  assert.match(script, /^RENEW_DAYS=45$/m);
  const nightly = body(script, "nightly");
  assert.ok(nightly.indexOf('renew_manifests stable,beta "$RENEW_DAYS"') > 0 && nightly.indexOf("renew_manifests") < nightly.indexOf("publish_beta origin/next nightly"));
  assert.match(body(script, "renew_manifests"), /release_manifests --renew "\$channels" \$\{days:\+--within "\$days"\}/);
  for (const name of ["release_manifests", "upload"]) assert.match(body(script, name), /WINGMAN_RELEASE_MANIFESTS=\$MANIFESTS/, `${name} keeps what it signs`);
  assert.match(body(script, "release_manifests"), /node scripts\/release-ftp\.js "\$@" --upload "\$UPLOAD_URL"/);
  assert.match(script, /^MANIFESTS=\$STATE_DIR\/manifests$/m);
  assert.match(body(script, "manifest_tool"), /checkout origin\/next\n[^\n]*grep -q -- '"--renew"'/);
});

// Runs the command's own functions around stand-ins that print what they get.
function runFunctions(script, names, stubs, call) {
  const harness = ["set -euo pipefail", "say() { printf '%s\\n' \"$*\"; }; step() { say \"== $*\"; }; fail() { say \"$*\" >&2; exit 1; }",
    `node() { '${process.execPath}' "$@"; }`, stubs, ...names.map((name) => `${body(script, name)}\n}`), call].join("\n");
  return spawnSync("bash", ["-c", harness], { encoding: "utf8" });
}

test("pause and rollback pass the channel, a commit and --force to the release script", { skip: process.platform === "win32" }, () => {
  const script = read("wingman-release");
  const stubs = "require_secrets() { :; }; manifest_tool() { :; }; release_manifests() { say \"release-ftp $*\"; }; live_field() { say \"<$1 $2>\"; }; CONTENT_URL=https://example.test/content/";
  const run = (...args) => runFunctions(script, ["withdraw"], stubs, `withdraw ${args.join(" ")}`);
  assert.match(run("pause", "stable").stdout, /^== pause stable\nrelease-ftp --pause stable\nhttps:\/\/example\.test\/content\/channels\/stable\.json now names <stable commit>, released <stable releasedAt>\n$/);
  assert.match(run("rollback", "beta", "abcdef123456", "--force").stdout, /release-ftp --rollback beta --to abcdef123456 --force\n/);
  assert.match(run("rollback", "beta", "--force").stdout, /release-ftp --rollback beta --force\n/);
  assert.match(script, /pause\|rollback\) [^\n]*case \$1 in stable\|beta\) ;; \*\) usage ;; esac\n\s+logged "\$command" withdraw "\$command" "\$@"/, "only a channel, then the arguments as given");
});

test("status shows when each channel's manifest expires", { skip: process.platform === "win32" }, () => {
  const script = read("wingman-release");
  const soon = new Date(Date.now() + 10.5 * 864e5).toISOString(), past = new Date(Date.now() - 2.5 * 864e5).toISOString();
  const stubs = [`live_field() { case "$1.$2" in *.version) say 6.4.0;; *.commit) say ebf3893fa462;; *.releasedAt) say 2026-12-10T00:00:00Z;; stable.expires) say ${soon};; beta.expires) say ${past};; esac; }`,
    "HISTORY=/nonexistent; systemctl() { :; }"].join("\n");
  const result = runFunctions(script, ["expiry", "status"], stubs, "status");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^stable  6\\.4\\.0 ebf3893fa462 \\(released 2026-12-10T00:00:00Z; expires ${soon.slice(0, 10)}, in 10 days\\)$`, "m"));
  assert.match(result.stdout, new RegExp(`^beta    6\\.4\\.0 ebf3893fa462 \\(released 2026-12-10T00:00:00Z; expires ${past.slice(0, 10)}, EXPIRED 3 days ago\\)$`, "m"));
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

// #926: a release's version is stamped, so package.json's ("27.1.0-beta")
// names neither the tag nor the title.
test("stable's tag and every release title come from the stamped version, not package.json's", () => {
  const script = read("wingman-release");
  const stable = body(script, "publish_stable");
  assert.equal(stable.includes("version_at"), false);
  assert.match(stable, /version=\$\(stable_version "\$@"\)/);
  assert.match(stable, /tag="v\$version"/);
  assert.match(body(script, "stable_version"), /node scripts\/release-ftp\.js --print-version --channel stable "\$@"/);
  assert.match(body(script, "record"), /version=\$\(live_field "\$channel" version\)/);
  assert.match(body(script, "release_title"), /node scripts\/release-version\.js title "\$version" "\$channel"/);
  assert.match(script, /stable\) [^\n]*--fix[^\n]*logged stable publish_stable "\$@"/);
});

// A checkout whose origin/master holds files.
function masterCheckout(t, files) {
  const directory = mkdtempSync(join(tmpdir(), "wingman-release-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  git(directory, "init", "--quiet");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(directory, path, ".."), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
  git(directory, "add", "--all");
  git(directory, "commit", "--quiet", "-m", "release");
  git(directory, "update-ref", "refs/remotes/origin/master", "HEAD");
  return { directory, head: git(directory, "rev-parse", "--short=12", "HEAD") };
}

// publish_stable around stand-ins. live: what stable serves now.
function publishStable(checkout, { live, node, args = "" }) {
  const script = read("wingman-release");
  return runFunctions(script, ["stable_version", "publish_stable"], [
    `CHECKOUT='${checkout}'; CONTENT_URL=https://example.test/content/; MANIFESTS=/nowhere`,
    node,
    `live_field() { case "$1.$2" in stable.commit) say '${live.commit}';; stable.version) say '${live.version}';; esac; }`,
    "require_secrets() { :; }; fetch() { :; }; checkout() { :; }; require_signing() { :; }; run_tests() { :; }",
    "upload() { say \"upload $*\"; }; deploy_site() { :; }; verify_install() { :; }; record() { say \"record $1 $2\"; }",
    ...["short", "remote_tag", "version_at", "stamps_versions"].map((name) => oneLine(script, name)),
  ].join("\n"), `publish_stable ${args}`);
}

test("a stable is uploaded and tagged as the version the release scripts stamp", { skip: process.platform === "win32" }, (t) => {
  const { directory, head } = masterCheckout(t, { "package.json": "{\"version\":\"27.1.0-beta\"}\n", "scripts/release-version.js": "\n" });
  const stamps = "node() { say \"$*\" >&2; say 27.1.1; }";
  const fix = publishStable(directory, { live: { commit: "fedcba987654", version: "27.1.0" }, node: stamps, args: "--fix" });
  assert.equal(fix.status, 0, fix.stderr);
  assert.match(fix.stderr, /scripts\/release-ftp\.js --print-version --channel stable --fix/);
  assert.match(fix.stdout, /upload stable --sign --expect-version 27\.1\.1\nrecord v27\.1\.1 stable\n$/);
  // Uploaded from the desktop: the live version names the tag, and nothing is built.
  const served = publishStable(directory, { live: { commit: head, version: "27.1.0" }, node: "node() { say unexpected; exit 9; }" });
  assert.equal(served.status, 0, served.stderr);
  assert.match(served.stdout, /record v27\.1\.0 stable\n$/);
  assert.doesNotMatch(served.stdout, /upload|unexpected/);
  const refused = publishStable(directory, { live: { commit: "fedcba987654", version: "27.1.0" }, node: "node() { return 1; }" });
  assert.notEqual(refused.status, 0);
  assert.doesNotMatch(refused.stdout, /upload|record/, "a refused stamp publishes nothing");
});

test("a commit from before version stamping keeps package.json's version", { skip: process.platform === "win32" }, (t) => {
  const { directory } = masterCheckout(t, { "package.json": "{\"version\":\"6.4.1\"}\n" });
  const result = publishStable(directory, { live: { commit: "fedcba987654", version: "6.4.0" }, node: "" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /upload stable --sign\nrecord v6\.4\.1 stable\n$/);
});

test("the GitHub release is titled as the workflows title it", { skip: process.platform === "win32" }, (t) => {
  const script = read("wingman-release");
  const record = (checkout, version, channel) => runFunctions(script, ["release_title", "record"], [
    `CHECKOUT='${checkout}'; REPO=example/repo`,
    `live_field() { say '${version}'; }`,
    "github() { if [ \"$2\" = view ]; then return 1; fi; say \"gh $*\"; }",
    oneLine(script, "stamps_versions"),
  ].join("\n"), `record tag ${channel}`);
  assert.match(record(root, "27.1.0", "stable").stdout, /gh release create tag [^\n]*--title Wingman 27\.1 --generate-notes --latest\n/);
  assert.match(record(root, "27.2.0-beta.20270415", "beta").stdout, /--prerelease --generate-notes --title Wingman 27\.2 beta 2027-04-15 \([0-9a-f]{7,}\)\n/);
  const { directory } = masterCheckout(t, { "package.json": "{}\n" });
  assert.match(record(directory, "6.4.0", "beta").stdout, /--title Wingman 6\.4\.0 nightly \d{4}-\d{2}-\d{2} \([0-9a-f]{7,}\)\n/);
});

// #682 (d): the usage text is the header's command list, and nothing before it.
test("wingman-release without a command lists its commands", { skip: process.platform === "win32" }, () => {
  const none = mkdtempSync(join(tmpdir(), "wingman-release-test-"));
  try {
    const result = spawnSync("bash", [join(root, "scripts", "release-server", "wingman-release")], { encoding: "utf8", env: { ...process.env, WINGMAN_RELEASE_CONFIG: none } });
    assert.equal(result.status, 2);
    const lines = result.stdout.split("\n");
    assert.match(lines[0], /^ {2}wingman-release stable {2,}\S/);
    assert.deepEqual(lines.filter((line) => /^ {2}wingman-release /.test(line)).map((line) => line.trim().split(/\s+/)[1]), ["stable", "beta", "nightly", "renew", "pause", "rollback", "site", "status", "check"]);
    assert.ok(lines.filter(Boolean).every((line) => /^ {2}(wingman-release | {10,})/.test(line)), result.stdout);
    assert.equal(lines.at(-1), "");
    assert.doesNotMatch(result.stdout, /README|signing key/);
  } finally { rmSync(none, { recursive: true, force: true }); }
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
