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
