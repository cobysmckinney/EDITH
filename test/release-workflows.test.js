// The release workflows (docs/github-releases-plan.md, section 3): release.yml,
// release-manage.yml and pages.yml. Checked as text: actions pinned by full
// commit SHA, the least permissions per job, dry runs forced until the
// cut-over, the environments of 3.1, and secrets only where 3.1 puts them.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fixtureHome } from "./helpers/fixture-home.js";

fixtureHome("release-workflows");

const root = new URL("../", import.meta.url);
const read = (name) => readFileSync(new URL(`.github/workflows/${name}`, root), "utf8").replace(/\r\n/g, "\n");
const ALL_WORKFLOWS = readdirSync(new URL(".github/workflows/", root)).filter((name) => /\.ya?ml$/.test(name));
const WORKFLOWS = ["release.yml", "release-manage.yml", "pages.yml"];
const workflows = Object.fromEntries(WORKFLOWS.map((name) => [name, read(name)]));

// The plan's environments (3.1) and what each may hold.
const ENVIRONMENTS = ["signing", "release", "stable-approval", "github-pages"];
const SECRETS = ["EDITH_RELEASE_KEY_PEM", "RELEASE_STATE_DEPLOY_KEY"];
const SIGNING_VARIABLES = ["AZURE_CLIENT_ID", "AZURE_TENANT_ID", "AZURE_SUBSCRIPTION_ID", "ARTIFACT_SIGNING_ENDPOINT", "ARTIFACT_SIGNING_ACCOUNT",
  "ARTIFACT_SIGNING_PROFILE"];
// GitHub's own actions, and Azure's (a verified creator).
const ALLOWED_OWNERS = ["actions", "azure"];

// { name: text } of each job: the lines under "jobs:" indented by two spaces.
function jobs(text) {
  const lines = text.slice(text.indexOf("\njobs:\n") + 7).split("\n");
  const result = {};
  let current = null;
  for (const line of lines) {
    const start = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
    if (start) { current = start[1]; result[current] = ""; continue; }
    if (current) result[current] += `${line}\n`;
  }
  return result;
}

// The lines of one job's block named key (permissions, concurrency, ...).
function block(job, key) {
  const match = new RegExp(`^ {4}${key}:\\s*\\n((?: {6}.*\\n)+)`, "m").exec(job);
  return match ? match[1].trim().split("\n").map((line) => line.trim()) : null;
}

const environmentOf = (job) => /^ {4}environment:\s*(?:\n {6}name:\s*)?([a-z-]+)\s*$/m.exec(job)?.[1] ?? null;

// The shell text of every run: step (inline or block).
function runScripts(text) {
  const scripts = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)(?:- )?run:\s*(.*)$/.exec(lines[index]);
    if (!match) continue;
    if (match[2] !== "|") { scripts.push(match[2]); continue; }
    const indent = match[1].length;
    const body = [];
    while (index + 1 < lines.length && (lines[index + 1].trim() === "" || lines[index + 1].search(/\S/) > indent)) body.push(lines[++index]);
    scripts.push(body.join("\n"));
  }
  return scripts;
}

test("every action is GitHub's or a verified creator's, pinned by full commit SHA with its version", () => {
  const pins = new Map();
  const names = new Set();
  for (const file of ALL_WORKFLOWS) {
    const text = read(file);
    const name = /^name: (.+)$/m.exec(text)?.[1];
    assert.ok(name && !names.has(name), file + " needs a distinct workflow name");
    names.add(name);
    const uses = [...text.matchAll(/uses:\s*(\S+)(.*)$/gm)];
    assert.ok(uses.length > 0, name);
    for (const [, action, comment] of uses) {
      assert.match(action, /^[a-z-]+\/[a-z-]+@[0-9a-f]{40}$/, `${name}: ${action} is pinned by full commit SHA`);
      assert.ok(ALLOWED_OWNERS.includes(action.split("/")[0]), `${name}: ${action} is GitHub's or Azure's`);
      assert.match(comment, /^ # v\d+\.\d+\.\d+$/, name + ": " + action + " names its version");
      const [repo, sha] = action.split("@");
      assert.equal(pins.get(repo) ?? sha, sha, `${repo} is pinned to one commit`);
      pins.set(repo, sha);
    }
  }
});

test("the workflows' token is read-only, and each job asks only for what it needs", () => {
  const expected = {
    "release.yml": { plan: ["contents: read", "actions: read"], build: ["contents: read", "id-token: write"], draft: ["contents: write"], publish: ["contents: write"],
      "deploy-site": ["actions: write"], discard: ["contents: write"] },
    "release-manage.yml": { manage: ["contents: read"], "deploy-site": ["actions: write"] },
    "pages.yml": { deploy: ["pages: write", "id-token: write"] },
  };
  for (const [name, text] of Object.entries(workflows)) {
    assert.match(text, /\npermissions:\n {2}contents: read\n\n/, `${name}: the default token reads only`);
    for (const [job, body] of Object.entries(jobs(text))) {
      assert.deepEqual(block(body, "permissions"), expected[name][job] ?? null, `${name} ${job}`);
    }
    assert.doesNotMatch(text, /write-all|read-all/);
  }
});

test("every artifact expires and Pages caches only the files used by the bridge", () => {
  for (const file of ALL_WORKFLOWS) {
    for (const step of read(file).split(/\n      - /).filter((step) => /uses: actions\/upload-(?:pages-)?artifact@/.test(step))) {
      const retention = Number(/retention-days: (\d+)/.exec(step)?.[1]);
      assert.ok(retention >= 1 && retention <= 14, file + " needs a bounded retention period");
    }
  }
  const pages = workflows["pages.yml"];
  assert.match(pages, /push:\n\s+branches: \[master\]\n\s+paths: \['site\/public\/\*\*'\]/);
  assert.match(pages, /\n  schedule:\n/);
  assert.match(pages, /\n  workflow_dispatch:\n/);
  const key = /key: pages-files-(.*)/.exec(pages)[1];
  assert.match(key, /live\/stable\.json.*live\/beta\.json.*bridge\.json.*electron-runtime\.json/);
  assert.doesNotMatch(key, /\*|\.release\.json/);
  assert.match(pages, /retention-days: 2\n/);
  const bundle = read("releases.yml");
  assert.match(bundle, /tags: \['vendored-v\*'\]/);
  assert.match(bundle, /persist-credentials: false/);
  assert.match(bundle, /npm run release:vendored/);
});

test("since the cut-over runs are live, and one line each workflow's first job reads makes every run a dry run again", () => {
  for (const [name, text] of Object.entries(workflows)) {
    assert.equal((text.match(/FORCE_DRY_RUN: '(?:true|false)'/g) ?? []).length, 1, `${name}: one line decides it`);
    assert.match(text, /\nenv:\n(?: {2}#.*\n)* {2}FORCE_DRY_RUN: 'false'\n/, `${name}: at the workflow's top level, live since P5`);
    assert.equal((text.match(/\$FORCE_DRY_RUN/g) ?? []).length, 1, `${name}: read once, where dry_run is decided`);
    assert.match(text, /if \[ "\$FORCE_DRY_RUN" = true \] \|\| \[ "\$INPUT_DRY_RUN" = true \]; then/);
    assert.match(text, /dry_run:\n\s+description: .*\n\s+type: boolean\n\s+default: true/, `${name}: a run by hand is a dry run by default`);
  }
  const gated = { "release.yml": ["publish"], "release-manage.yml": ["deploy-site"], "pages.yml": ["deploy"] };
  for (const [name, list] of Object.entries(gated)) {
    const all = jobs(workflows[name]);
    for (const job of list) assert.match(all[job], /^ {4}if: .*\.dry_run != 'true'/m, `${name} ${job} runs only outside a dry run`);
  }
  const release = jobs(workflows["release.yml"]);
  // What publishes only after publish: the website deploy and the live check need it.
  assert.match(release["deploy-site"], /needs: \[plan, publish\]/);
  assert.match(release["live-check"], /needs: \[plan, deploy-site\]/);
  assert.match(release.discard, /^ {4}if: \$\{\{ always\(\) && needs\.plan\.outputs\.dry_run == 'true'/m, "a dry run deletes its drafts");
  const manage = jobs(workflows["release-manage.yml"]).manage;
  assert.match(manage, /- name: Commit and push the change\n\s+if: needs\.plan\.outputs\.dry_run != 'true'/);
  assert.match(manage, /- if: needs\.plan\.outputs\.dry_run != 'true'\n\s+uses: actions\/checkout@\S+ # v[\d.]+\n\s+with:\n\s+ref: release-state\n\s+path: release\/state\n\s+ssh-key: \$\{\{ secrets\.RELEASE_STATE_DEPLOY_KEY \}\}/,
    "the deploy key is used only outside a dry run");
});

test("environments are the plan's, and each job is in the one 3.1 gives it", () => {
  const expected = {
    "release.yml": { approve: "stable-approval", build: "signing", "sign-manifest": "release", publish: "release" },
    "release-manage.yml": { approve: "stable-approval", manage: "release" },
    "pages.yml": { deploy: "github-pages" },
  };
  for (const [name, text] of Object.entries(workflows)) {
    const found = Object.fromEntries(Object.entries(jobs(text)).map(([job, body]) => [job, environmentOf(body)]).filter(([, environment]) => environment));
    assert.deepEqual(found, expected[name], name);
    for (const environment of Object.values(found)) assert.ok(ENVIRONMENTS.includes(environment));
  }
  // Stable waits for the owner before anything is built.
  const release = jobs(workflows["release.yml"]);
  assert.match(release.approve, /if: needs\.plan\.outputs\.channel == 'stable'/);
  for (const job of ["test-linux", "test-windows", "compile"]) assert.match(release[job], /needs: \[plan, approve\]/);
  assert.match(release.build, /needs: \[plan, test-linux, test-windows, compile\]/);
  const manage = jobs(workflows["release-manage.yml"]);
  assert.match(manage.plan, /if \[ "\$ACTION" = bridge-target \] \|\| \{ \[ "\$ACTION" != renew \] && \[ "\$CHANNEL" = stable \]; \}; then approval=true/);
});

test("secrets are read only through secrets., only in the release environment, and never inside a script", () => {
  for (const [name, text] of Object.entries(workflows)) {
    for (const secret of SECRETS) {
      for (const match of text.matchAll(new RegExp(`[^\\n]*${secret}[^\\n]*`, "g"))) {
        const line = match[0].trim();
        if (line.startsWith("#")) continue;
        assert.ok(line === `${secret}: \${{ secrets.${secret} }}` || line === `ssh-key: \${{ secrets.${secret} }}`,
          `${name}: ${secret} appears only as a secrets. reference: ${line}`);
      }
    }
    const referenced = [...text.matchAll(/secrets\.([A-Z_]+)/g)].map((match) => match[1]);
    for (const secret of referenced) assert.ok(SECRETS.includes(secret), `${name}: ${secret} is a secret the plan names`);
    for (const [job, body] of Object.entries(jobs(text))) {
      if (/secrets\./.test(body)) assert.equal(environmentOf(body), "release", `${name} ${job} reads a secret, so it is in the release environment`);
    }
    assert.doesNotMatch(text, /secrets: inherit|toJSON\(secrets\)/);
  }
  // The key is in a job that runs no npm ci and no third-party action.
  const sign = jobs(workflows["release.yml"])["sign-manifest"];
  assert.doesNotMatch(sign, /npm (ci|install)/);
  for (const [, action] of sign.matchAll(/uses:\s*(\S+)/g)) assert.match(action, /^actions\//);
  assert.match(sign, /EDITH_RELEASE_KEY_PEM: \$\{\{ secrets\.EDITH_RELEASE_KEY_PEM \}\}\n\s+run: node scripts\/release-sign\.js --dir release\/build\/release\n/,
    "the key is given to the signing step only");
});

test("Azure signs through OIDC with the signing environment's variables, and nothing else reads them", () => {
  const release = workflows["release.yml"];
  const variables = [...new Set([...release.matchAll(/vars\.([A-Z_]+)/g)].map((match) => match[1]))].sort();
  assert.deepEqual(variables, [...SIGNING_VARIABLES].sort());
  for (const [job, body] of Object.entries(jobs(release))) {
    if (/vars\./.test(body)) assert.equal(job, "build");
  }
  const build = jobs(release).build;
  assert.match(build, /runs-on: windows-2025/);
  assert.match(build, /uses: azure\/login@[0-9a-f]{40} # v[\d.]+\n\s+with:\n\s+client-id: \$\{\{ vars\.AZURE_CLIENT_ID \}\}\n\s+tenant-id: \$\{\{ vars\.AZURE_TENANT_ID \}\}\n\s+subscription-id: \$\{\{ vars\.AZURE_SUBSCRIPTION_ID \}\}\n/);
  assert.doesNotMatch(build, /client-secret|creds:/, "no client secret: OIDC only");
  assert.match(build, /files-catalog: \$\{\{ github\.workspace \}\}\\release\\build\\to-sign\.txt/);
  assert.match(build, /timestamp-rfc3161: http:\/\/timestamp\.acs\.microsoft\.com/);
  // Staged, signed by the action, then sealed with every signature checked.
  const order = ["--stage", "azure/login", "azure/artifact-signing-action", "--seal --sign"].map((needle) => build.indexOf(needle));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(!order.includes(-1));
  for (const name of WORKFLOWS.filter((file) => file !== "release.yml")) assert.doesNotMatch(workflows[name], /vars\./);
});

test("no pull_request_target, and no expression is interpolated into a script", () => {
  for (const [name, text] of Object.entries(workflows)) {
    assert.doesNotMatch(text, /pull_request/);
    assert.doesNotMatch(text, /workflow_run/);
    for (const script of runScripts(text)) assert.doesNotMatch(script, /\$\{\{/, `${name}: ${script.slice(0, 80)}`);
  }
  // Checkouts that do not push keep no credentials.
  for (const [name, text] of Object.entries(workflows)) {
    for (const match of text.matchAll(/uses: actions\/checkout@\S+ # v[\d.]+\n((?:\s{8,}.*\n)+)/g)) {
      const options = match[1];
      assert.ok(/persist-credentials: false/.test(options) || /ssh-key: \$\{\{ secrets\.RELEASE_STATE_DEPLOY_KEY \}\}/.test(options), `${name}: ${options.trim()}`);
    }
  }
});

test("what publishes takes the shared release group, one at a time", () => {
  const publishing = { "release.yml": ["publish"], "release-manage.yml": ["manage"], "pages.yml": ["deploy"] };
  for (const [name, list] of Object.entries(publishing)) {
    const all = jobs(workflows[name]);
    for (const [job, body] of Object.entries(all)) {
      const group = block(body, "concurrency");
      if (list.includes(job)) assert.deepEqual(group, ["group: release", "cancel-in-progress: false"], `${name} ${job}`);
      else assert.equal(group, null, `${name} ${job} does not hold the release group`);
    }
  }
  // release.yml waits for Pages in live-check: holding "release" for the
  // whole run would wait for itself.
  assert.match(workflows["release.yml"], /\nconcurrency:\n {2}group: release-build\n {2}cancel-in-progress: false\n/);
  for (const name of ["release-manage.yml", "pages.yml"]) assert.doesNotMatch(workflows[name], /\nconcurrency:/);
});

test("release.yml: nightly beta from next, stable from master by hand, and the steps the plan lists", () => {
  const text = workflows["release.yml"];
  const on = text.slice(text.indexOf("\non:\n"), text.indexOf("\nenv:"));
  assert.match(on, /schedule:\n\s+# .*\n\s+- cron: '17 11 \* \* \*'/);
  assert.match(on, /workflow_dispatch:/);
  assert.doesNotMatch(on, /\bpush:/);
  const all = jobs(text);
  assert.deepEqual(Object.keys(all), ["plan", "approve", "test-linux", "compile", "test-windows", "build", "sign-manifest", "draft", "candidate-linux",
    "candidate-windows", "upgrade-e2e", "publish", "deploy-site", "live-check", "discard"]);
  assert.match(all.plan, /ref: \$\{\{ steps\.nightly\.outputs\.sha \|\| \(steps\.mode\.outputs\.channel == 'stable' && 'master' \|\| 'next'\) \}\}/);
  // A scheduled beta follows a green nightly of next (#803), from the commit it tested.
  assert.match(all.plan, /- id: nightly\n\s+name: .*\n\s+if: github\.event_name == 'schedule'/);
  assert.match(all.plan, /gh api "repos\/\$REPO\/actions\/workflows\/nightly\.yml\/runs\?branch=next&event=schedule&per_page=1" \| node gate\/scripts\/nightly-gate\.js/);
  assert.equal((all.plan.match(/if: steps\.nightly\.outputs\.green != 'false'/g) ?? []).length, 3, "the checkouts and the plan wait for the gate");
  assert.match(all["test-windows"], /ELECTRON_RUN_AS_NODE: '1'\n\s+run: \|\n\s+& \$env:ORION_TEST_ELECTRON scripts\/run-tests\.js \| Out-Host\n\s+if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/);
  assert.match(all.plan, /STATE_DIR=state SHA="\$SHA" node scripts\/release-plan\.js/);
  assert.match(all.build, /node scripts\/release-build\.js --stage --channel "\$CHANNEL" --tag "\$TAG" --platform win32-x64 --state release\/state --expect-version "\$VERSION"/);
  assert.match(all.draft, /node scripts\/release-github\.js body --channel "\$CHANNEL" --version "\$VERSION"/);
  assert.match(all.draft, /node scripts\/release-github\.js draft --release release\/build\/release --deps release\/build\/deps/);
  for (const job of ["candidate-linux", "candidate-windows"]) {
    assert.match(all[job], /node scripts\/release-candidate\.js serve --release release\/build\/release --deps release\/build\/deps/);
    assert.match(all[job], /node site\/public\/install\.mjs --dir "\$RUNNER_TEMP\/candidate" --channel "\$CHANNEL" --base/);
    assert.match(all[job], /node scripts\/verify-install\.js --dir "\$RUNNER_TEMP\/candidate" --commit "\$SHA"/);
  }
  assert.match(all["candidate-windows"], /verify-install\.js[^\n]*--desktop/);
  assert.match(all["live-check"], /node scripts\/verify-install\.js --dir "\$RUNNER_TEMP\/live" --commit "\$SHA"/);
  assert.match(all["candidate-windows"], /release-candidate\.js check-signatures/);
  assert.match(all["candidate-windows"], /release-candidate\.js bridge-test --state release\/state --channel "\$CHANNEL" --base "\$BASE" --commit "\$SHA"/);
  // #826: the 6.4 → 27.1 upgrade test, per user and under Program Files, before anything is published.
  assert.match(all["upgrade-e2e"], /needs: \[plan, build\]/);
  assert.match(all["upgrade-e2e"], /mode: \[per-user, per-machine\]/);
  assert.match(all["upgrade-e2e"], /ORION_E2E_MACHINE: \$\{\{ matrix\.mode == 'per-machine' && '1' \|\| '' \}\}\n\s+run: node scripts\/upgrade-e2e\.js --mode "\$MODE" --release release\/build\/release --deps release\/build\/deps/);
  assert.match(all.publish, /needs: \[plan, draft, candidate-linux, candidate-windows, upgrade-e2e\]/);
  assert.match(all.publish, /needs\.upgrade-e2e\.result == 'success'/);
  // The manifest is always last (#725): published and checked assets, then release-state.
  const steps = ["release-github.js publish", "release-github.js check", "release-state.js publish", "git push origin HEAD:release-state"].map((needle) => all.publish.indexOf(needle));
  assert.deepEqual([...steps].sort((a, b) => a - b), steps);
  assert.ok(!steps.includes(-1));
  assert.match(all["deploy-site"], /gh workflow run pages\.yml --repo "\$REPO" --ref next -f dry_run=false/);
});

test("release staging and both upgrade modes run without installing checkout dependencies", async t => {
  const upgrade = read("upgrade-e2e.yml");
  assert.match(upgrade, /types: \[opened, synchronize, reopened, ready_for_review\]/);
  assert.match(upgrade, /if: .* !github\.event\.pull_request\.draft/);
  assert.match(upgrade, /mode: \[per-user, per-machine\]/);
  const release = jobs(workflows["release.yml"]);
  assert.match(release["test-linux"], /sha256sum release\/compiled\/inputs.json/);
  assert.match(release.build, /needs\.test-linux\.outputs\.digest/);
  const compare = release.build.indexOf("sha256sum release/compiled/inputs.json");
  assert.ok(compare > 0 && compare < release.build.indexOf("--stage"));
  for (const text of [release.compile, jobs(upgrade).compile]) {
    assert.match(text, /npm ci --ignore-scripts/);
    assert.doesNotMatch(text, /npm test|cache: npm/);
    assert.match(text, /npm run build:release -- --prepare/);
    assert.match(text, /name: orion-application/);
    assert.doesNotMatch(text, /id-token: write|environment: signing/);
  }
  for (const text of [jobs(workflows["release.yml"]).build, jobs(upgrade).upgrade]) {
    assert.match(text, /--prepared release\/compiled/);
    assert.match(text, /name: orion-application/);
    assert.doesNotMatch(text, /run: npm ci|cache: npm|release\/cache\/modules/);
    assert.match(text, /node scripts\/release-build\.js --stage/);
    assert.match(text, /node scripts\/release-build\.js --seal/);
  }
  // Exercise the actual import graphs with the checkout packages unavailable.
  const guard = registerHooks({ resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    assert.doesNotMatch(resolved.url, /\/node_modules\//, specifier);
    return resolved;
  } });
  t.after(() => guard.deregister());
  for (const script of ["scripts/release-build.js", "scripts/upgrade-e2e.js", "src/desktop/launch.js"]) {
    await import(new URL(script, root));
  }
});

test("release-manage.yml and pages.yml run the plan's commands", () => {
  const manage = workflows["release-manage.yml"];
  for (const action of ["renew", "pause", "rollback", "bridge-target"]) assert.match(manage, new RegExp(`^\\s+- ${action}$`, "m"));
  assert.match(manage, /renew\) node scripts\/release-state\.js renew --state release\/state --within 45 ;;/);
  assert.match(manage, /pause\|rollback\) node scripts\/release-state\.js "\$ACTION" --state release\/state --channel "\$CHANNEL" --tree "\$TREE"/);
  assert.match(manage, /gh release download "\$TAG" --repo "\$REPO" --pattern stable\.json --pattern stable\.json\.sig/);
  const pages = workflows["pages.yml"];
  assert.match(pages, /node scripts\/release-pages\.js --state release\/state --site release\/site\/site\/public --out _site --cache release\/cache\/pages --max-mb 900/);
  // The scripts are this run's own (next); the site's pages are master's.
  assert.match(pages, /ref: master\n\s+path: release\/site\n\s+sparse-checkout: site\/public\n/);
  assert.match(pages, /\[ "\$REF" != refs\/heads\/next \] && \[ "\$REF" != refs\/heads\/master \]/);
  assert.match(pages, /uses: actions\/upload-pages-artifact@[0-9a-f]{40} # v[\d.]+\n\s+with:\n\s+path: _site\//);
  assert.match(pages, /uses: actions\/deploy-pages@[0-9a-f]{40}/);
});

// stable-approval lets only master deploy, and GitHub checks the branch a
// run was started on, not the code it checks out (#986): every documented
// command that waits for it starts the run on master.
test("every documented command that needs stable-approval is started on master", () => {
  const files = [".github/workflows/release.yml", ".github/workflows/release-manage.yml", "site/README.md", "docs/maintaining.md", "docs/github-releases-plan.md"];
  const needsApproval = (command) => /release\.yml\b.*channel=stable/.test(command)
    || /release-manage\.yml\b.*(action=bridge-target|channel=stable)/.test(command);
  let found = 0;
  for (const file of files) {
    const text = readFileSync(new URL(file, root), "utf8");
    for (const [command] of text.matchAll(/gh workflow run [^`\n]*/g)) {
      if (!needsApproval(command)) continue;
      found++;
      assert.match(command, /--ref master\b/, `${file}: ${command}`);
    }
  }
  assert.ok(found >= 7, `the stable commands are documented (${found} found)`);
});
