// GitHub through the user's own GitHub CLI (src/github/): found where its
// installers put it, read and changed only through gh, never a token.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { ghCandidates, ghStatus, redact, ghEnv, runGh } from "../src/github/gh-cli.js";
import { accountTarget, createGitHubAccounts, parseStatusJson, parseStatusText, readAccounts, signInPrompt } from "../src/github/accounts.js";
import * as view from "../src/desktop/renderer/connections-view.js";

const GH = "C:\\Program Files\\GitHub CLI\\gh.exe";
const installed = () => ({ installed: true, path: GH, problem: null });
const STATUS_JSON = JSON.stringify({ hosts: {
  "github.com": [
    { state: "success", active: true, host: "github.com", login: "octocat", tokenSource: "keyring", scopes: "gist, read:org, repo", gitProtocol: "https", token: "gho_abcdefghijklmnop" },
    { state: "error", active: false, host: "github.com", login: "hubot", tokenSource: "keyring", error: "The token gho_abcdefghijklmnop is invalid." },
  ],
  "ghe.example.com": [{ state: "success", active: true, host: "ghe.example.com", login: "mona", tokenSource: "GH_ENTERPRISE_TOKEN", scopes: "", gitProtocol: "ssh" }],
} });

test("gh is looked for only in fully qualified folders", () => {
  const env = { PATH: ";.;C:\\Tools;relative\\bin", LOCALAPPDATA: "C:\\Users\\ada\\AppData\\Local", ProgramFiles: "C:\\Program Files" };
  const candidates = ghCandidates("win32", env, "C:\\Users\\ada");
  assert.equal(candidates[0], GH);
  assert.ok(candidates.includes("C:\\Tools\\gh.exe"));
  assert.ok(candidates.includes("C:\\Users\\ada\\AppData\\Local\\Microsoft\\WinGet\\Links\\gh.exe"));
  assert.ok(candidates.every(candidate => /^[A-Z]:\\/.test(candidate)), "no relative or empty PATH entry");
  assert.ok(ghCandidates("darwin", { PATH: "" }, "/Users/ada").includes("/opt/homebrew/bin/gh"));
  assert.ok(ghCandidates("linux", { PATH: ":./bin:/usr/bin" }, "/home/ada").every(candidate => candidate.startsWith("/")));
  assert.deepEqual(ghStatus({ platform: "win32", env, home: "C:\\Users\\ada", exists: path => path === "C:\\Tools\\gh.exe" }),
    { installed: true, path: "C:\\Tools\\gh.exe", problem: null });
  const missing = ghStatus({ platform: "win32", env, home: "C:\\Users\\ada", exists: () => false });
  assert.equal(missing.installed, false);
  assert.match(missing.problem, /not installed.*cli\.github\.com/);
});

test("tokens never come back from gh's output", async () => {
  assert.equal(redact("Token: gho_16C7e42F292c6912E7710c838347Ae178B4a and github_pat_11ABCDEFG0123456789_abc"), "Token: [hidden] and [hidden]");
  assert.equal(redact("Token: gho_************************************"), "Token: gho_************************************");
  const env = ghEnv({ PATH: "x" });
  assert.equal(env.GH_PROMPT_DISABLED, "1");
  assert.equal(env.PATH, "x");
  const calls = [];
  const fake = (file, args, options, done) => { calls.push({ file, args, options }); done(Object.assign(new Error("exit"), { code: 1 }), "ok ghp_abcdefghijklmnopqrstu", ""); };
  assert.deepEqual(await runGh(GH, ["auth", "status"], { run: fake }), { code: 1, stdout: "ok [hidden]", stderr: "" });
  assert.equal(calls[0].options.shell, undefined, "no shell");
  assert.equal(calls[0].options.windowsHide, true);
  await assert.rejects(runGh(GH, [], { run: (f, a, o, done) => done(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })) }), /could not be started/);
  // Nothing in src/github asks gh for a token.
  for (const file of ["gh-cli.js", "accounts.js"]) {
    const source = await readFile(new URL(`../src/github/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /'token'|'--show-token'|'-t'|'--with-token'|'--insecure-storage'/, file);
  }
});

test("gh auth status is read as JSON and, from an older gh, as text", () => {
  const accounts = parseStatusJson(STATUS_JSON);
  assert.equal(accounts.length, 3);
  assert.deepEqual(accounts[0], { host: "github.com", login: "octocat", active: true, ok: true, source: "keyring", protocol: "https", scopes: ["gist", "read:org", "repo"], problem: "" });
  assert.equal(accounts[1].ok, false);
  assert.equal(accounts[1].problem, "The token [hidden] is invalid.");
  assert.ok(!JSON.stringify(accounts).includes("gho_abc"), "no token in the view");
  assert.equal(parseStatusJson("not json"), null);

  const plain = parseStatusText(`github.com
  ✓ Logged in to github.com account octocat (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo'

  X Failed to log in to github.com account hubot (keyring)
  - Active account: false
  - The token in keyring is invalid.
  - To re-authenticate, run: gh auth login -h github.com
`);
  assert.deepEqual(plain.map(account => [account.login, account.active, account.ok]), [["octocat", true, true], ["hubot", false, false]]);
  assert.deepEqual(plain[0].scopes, ["gist", "read:org", "repo"]);
  assert.equal(plain[0].protocol, "https");
  assert.equal(plain[1].problem, "The token in keyring is invalid.");
  assert.ok(!JSON.stringify(plain).includes("****"), "the token line is not read");
  // Names gh could not have written are dropped.
  assert.deepEqual(parseStatusText("✓ Logged in to github.com account ../../evil (keyring)"), []);
});

test("reading accounts falls back to text and reports a missing gh", async () => {
  assert.deepEqual(await readAccounts({ status: () => ({ installed: false, path: null, problem: "missing" }) }), { installed: false, accounts: [], problem: "missing" });
  const old = async (path, args) => (args.includes("--json")
    ? { code: 1, stdout: "", stderr: "unknown flag: --json" }
    : { code: 1, stdout: "", stderr: "You are not logged into any GitHub hosts. To log in, run: gh auth login" });
  assert.deepEqual(await readAccounts({ status: installed, run: old }), { installed: true, accounts: [], problem: "" });
  const current = async () => ({ code: 0, stdout: STATUS_JSON, stderr: "" });
  assert.equal((await readAccounts({ status: installed, run: current })).accounts.length, 3);
});

test("switching and signing out go to gh with checked names only", async () => {
  const calls = [];
  const run = async (path, args) => { calls.push(args); return { code: 0, stdout: STATUS_JSON, stderr: "" }; };
  const github = createGitHubAccounts({ status: installed, run });
  assert.equal((await github.view()).accounts.length, 3);
  await github.switchAccount("github.com", "hubot");
  await github.signOut("github.com", "octocat");
  await assert.rejects(github.signOut("ghe.example.com", "mona"), /environment variable/);
  await assert.rejects(github.switchAccount("ghe.example.com", "mona"), /environment variable/);
  await assert.rejects(github.signOut("github.com", "missing"), /no longer listed/);
  assert.deepEqual(calls.filter(args => args[1] !== "status"), [
    ["auth", "switch", "--hostname", "github.com", "--user", "hubot"],
    ["auth", "logout", "--hostname", "github.com", "--user", "octocat"],
  ]);
  for (const [host, login] of [["github.com", "--user"], ["-h", "octocat"], ["github.com", "a b"], ["github.com", 7]]) {
    assert.throws(() => accountTarget(host, login), /Invalid GitHub account/);
    await assert.rejects(github.signOut(host, login), /Invalid GitHub account/);
  }
  // A refusal from gh is shown on the page, redacted.
  const refusing = createGitHubAccounts({ status: installed, run: async (path, args) => (args[1] === "switch"
    ? { code: 1, stdout: "", stderr: "not logged in to hubot" } : { code: 0, stdout: STATUS_JSON, stderr: "" }) });
  assert.equal((await refusing.switchAccount("github.com", "hubot")).error, "not logged in to hubot");
});

test("simultaneous account changes cannot race and delayed readers see the final account", async () => {
  const started = Promise.withResolvers(), completed = Promise.withResolvers();
  const { hosts } = JSON.parse(STATUS_JSON);
  let reads = 0;
  const github = createGitHubAccounts({ status: installed, run: async (_path, args) => {
    if (args[1] === "status") {
      reads++;
      return { code: 0, stdout: JSON.stringify({ hosts }) };
    }
    assert.equal(args[1], "logout");
    started.resolve();
    await completed.promise;
    hosts["github.com"].shift();
    return { code: 0 };
  } });
  const changed = github.signOut("github.com", "octocat");
  await started.promise;
  try {
    await assert.rejects(github.switchAccount("github.com", "hubot"), /in progress/);
    assert.throws(() => github.signIn(), /in progress/);
    const view = github.view();
    completed.resolve();
    assert.equal((await changed).accounts.length, 2);
    assert.equal((await view).accounts.some(account => account.login === "octocat"), false);
    assert.equal(reads, 2);
  } finally { completed.resolve(); }
});

test("an older account status cannot displace the result of a web sign-in", async () => {
  const previous = Promise.withResolvers();
  const child = new EventEmitter();
  let reads = 0;
  const accounts = createGitHubAccounts({
    status: installed, launch: () => child,
    run: async () => ++reads === 1 ? previous.promise : { code: 0, stdout: STATUS_JSON },
  });
  const delayed = accounts.view();
  accounts.signIn();
  child.emit("close", 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2);
  previous.resolve({ code: 0, stdout: JSON.stringify({ hosts: {} }) });
  assert.equal((await delayed).accounts.length, 3);
});

test("an invalid account is never truncated into a different account", () => {
  const account = { host: "github.com", login: "a".repeat(40), state: "success" };
  assert.deepEqual(parseStatusJson(JSON.stringify({ hosts: { "github.com": [account] } })), []);
});

test("a web sign-in shows gh's code and page, and can be cancelled", async () => {
  assert.deepEqual(signInPrompt("! First copy your one-time code: AB12-CD34\nOpen this URL to continue in your web browser: https://github.com/login/device\n"),
    { code: "AB12-CD34", url: "https://github.com/login/device" });
  assert.deepEqual(signInPrompt("! One-time code (AB12-CD34) copied to clipboard\n"), { code: "AB12-CD34", url: null });

  assert.equal(signInPrompt("https://example.org/login/device").url, null);
  const launched = [];
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false });
  child.stdout.setEncoding = child.stderr.setEncoding = function () { return this; };
  child.kill = () => { child.killed = true; queueMicrotask(() => child.emit("close", null)); };
  let statusRuns = 0;
  const github = createGitHubAccounts({ status: installed, run: async () => { statusRuns += 1; return { code: 0, stdout: STATUS_JSON, stderr: "" }; },
    launch: (file, args, options) => { launched.push({ file, args, options }); return child; } });
  const started = github.signIn();
  assert.equal(started.phase, "signing-in");
  assert.deepEqual(launched[0].args, ["auth", "login", "--hostname", "github.com", "--web", "--clipboard=false"]);
  assert.equal(launched[0].options.shell, undefined);
  assert.throws(() => github.signIn(), /already waiting/);
  await assert.rejects(github.signOut('github.com', 'octocat'), /in progress/);
  child.stderr.emit("data", "! One-time code (AB12-CD34) copied to clipboard\n");
  const waiting = await github.view();
  assert.deepEqual([waiting.code, waiting.url], ["AB12-CD34", "https://github.com/login/device"]);
  assert.equal(statusRuns, 0, "gh is not asked for status while the sign-in waits");
  const cancelled = github.cancelSignIn();
  assert.equal(cancelled.phase, "idle");
  assert.equal(cancelled.code, null);
  assert.equal(cancelled.url, null);
  assert.ok(child.killed);
  await new Promise(resolve => setTimeout(resolve, 5));
  const after = await github.view();
  assert.equal(after.phase, "idle");
  assert.equal(after.error, "", "a cancelled sign-in is not an error");

  const missing = createGitHubAccounts({ status: () => ({ installed: false, path: null, problem: "GitHub CLI (gh) is not installed" }) });
  assert.throws(() => missing.signIn(), /not installed/);
});

test("closing Orion stops a pending GitHub sign-in without starting another process", async () => {
  let kills = 0, checks = 0;
  const child = Object.assign(new EventEmitter(), { kill() { kills++; this.emit("close", null); } });
  const accounts = createGitHubAccounts({ status: installed, launch: () => child, run: async () => { checks++; } });
  accounts.signIn();
  accounts.dispose();
  accounts.dispose();
  assert.deepEqual({ kills, checks }, { kills: 1, checks: 0 });
});

test("the Accounts page orders and words GitHub accounts", () => {
  assert.equal(view.githubState(null), "none");
  assert.equal(view.githubState({ installed: false, accounts: [] }), "missing");
  assert.equal(view.githubState({ installed: true, phase: "signing-in", accounts: [] }), "waiting");
  assert.equal(view.githubState({ installed: true, phase: "idle", accounts: [{ login: "octocat" }] }), "signed-in");
  assert.equal(view.isGitHubBusy({ phase: "signing-in" }), true);
  const accounts = parseStatusJson(STATUS_JSON);
  assert.deepEqual(view.githubAccounts({ accounts: [...accounts].reverse() }).map(account => account.login), ["octocat", "hubot", "mona"]);
  assert.equal(view.githubAccountNote(accounts[0]), "github.com · HTTPS · system keyring");
  assert.equal(view.githubScopes(accounts[0]), "Scopes: gist, read:org, repo");
  assert.equal(view.githubScopes(accounts[2]), "");
  assert.equal(view.githubFromEnvironment(accounts[2]), true);
  assert.equal(view.githubFromEnvironment(accounts[0]), false);
  assert.match(view.githubWaitingText({ code: "AB12-CD34" }), /Enter this code/);
});
