// Saved approval rules (src/approvals.js): what an "always allow" rule for a
// shell command is tied to (folder, script content), how a file written
// before rules recorded that is read, block rules that apply wherever they
// stand, and the limit on allow rules.
import { askBefore } from "./helpers/approval-rules.js";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, rmdirSync, symlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const { root: fixture, home, workspace } = agentFixture("approval-rules");
const elsewhere = join(fixture, "elsewhere");
mkdirSync(elsewhere);
const { CONFIG_PATH, CONFIG_DIR, APPROVALS_PATH } = await import("../src/constants.js");
const { withStoreLock } = await import("../src/store-file.js");
const { createAgent } = await import("../src/agent.js");
const { callsWith, final, scripted } = await import("./helpers/model-replies.js");
const { canonicalPath } = await import("../src/paths.js");
const { WAITING_FOR_ANSWER } = await import("../src/approval-wording.js");
const { WAITING_FOR_ANSWER: TERMINAL_WAITING_FOR_ANSWER } = await import("../src/terminal-ui-shared.js");
const {
  decideApproval, parseRules, alwaysAllowRule, addApprovalRule, loadApprovalRules, readApprovalRules, removeApprovalRuleAsync, deniedEverywhere, describeRule, MAX_ALLOW_RULES, declareCommandTools,
} = await import("../src/approvals.js");
// run_remote (Windows admin pack) declares its command as one for other hosts;
// the rules for such a tool are checked on every platform.
declareCommandTools([{ shellCommand: "remote", function: { name: "run_remote" } }]);
const { commandScripts, MISSING_SCRIPT, MAX_PINNED_SCRIPTS } = await import("../src/command-scripts.js");

mkdirSync(CONFIG_DIR);
beforeEach(() => { writeFileSync(CONFIG_PATH, baseConfig); rmSync(APPROVALS_PATH, { force: true }); });

const windows = process.platform === "win32";
const canonical = (path) => canonicalPath(path).replace(/\\/g, "/");
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const shell = (command, cwd) => ({ name: "run_shell", args: { command, ...(cwd === undefined ? {} : { cwd }) } });
const compile = (...rules) => {
  const parsed = parseRules({ rules });
  assert.deepEqual(parsed.warnings, []);
  return parsed.rules;
};
// Ask mode unless a test says otherwise, so an allow rule is what lets a call through.
const decide = (tool, rules, options = {}) => decideApproval(tool, { readOnly: false, confirmTools: true, rules, shell: "powershell", workspace, ...options });
// A script file in a folder of its own, so tests do not see each other's files.
let folders = 0;
function projectFolder(files = {}) {
  const folder = join(workspace, `project-${++folders}`);
  mkdirSync(folder);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(folder, name), content);
  return folder;
}

// --- the folder a rule is tied to --------------------------------------------

const RECURSIVE_DELETE = "Remove-Item -Recurse -Force .\\dist";

test("Always allow on a shell command saves its text, the folder it runs in and the scripts it runs", () => {
  assert.deepEqual(alwaysAllowRule(shell("npm test")), { tool: "run_shell", command: "^npm test$", cwd: canonical(workspace), scripts: {}, decision: "allow" });
  assert.equal(alwaysAllowRule(shell("npm test", elsewhere)).cwd, canonical(elsewhere));
  // Where decideApproval says the command runs is what gets saved.
  assert.equal(alwaysAllowRule(shell("npm test"), { folder: canonical(elsewhere) }).cwd, canonical(elsewhere));
  assert.match(describeRule(alwaysAllowRule(shell("npm test"))), /^allow run_shell, command \^npm test\$, in .*workspace$/);
  // Other tools keep the rule they had.
  assert.deepEqual(alwaysAllowRule({ name: "run_remote", args: { command: "uptime" } }), { tool: "run_remote", command: "^uptime$", decision: "allow" });
  assert.deepEqual(alwaysAllowRule({ name: "computer", args: { operation: "click" } }), { tool: "computer", operation: "click", decision: "allow" });
});

test("a risky command allowed in one folder asks in every other folder", () => {
  const rules = compile(alwaysAllowRule(shell(RECURSIVE_DELETE)));
  const inWorkspace = decide(shell(RECURSIVE_DELETE), rules, { confirmTools: false });
  assert.equal(inWorkspace.decision, "allow");
  assert.equal(inWorkspace.source, "rule");
  assert.ok(inWorkspace.risk, "the rule skipped a risk prompt, it did not hide the risk");
  for (const cwd of [home, elsewhere, join(workspace, "sub"), fixture]) {
    const other = decide(shell(RECURSIVE_DELETE, cwd), rules, { confirmTools: false });
    assert.equal(other.decision, "ask", cwd);
    assert.equal(other.source, "risk", cwd);
    assert.equal(other.folder, canonical(cwd), "the prompt knows which folder a new rule would be for");
  }
});

test("a command that is not risky is also allowed only in the folder it was approved in", () => {
  const rules = compile(alwaysAllowRule(shell("npm test")));
  assert.equal(decide(shell("npm test"), rules).decision, "allow");
  assert.equal(decide(shell("npm test", elsewhere), rules).decision, "ask");
});

test("the folder is compared as a canonical path, however the call or the rule spells it", () => {
  mkdirSync(join(workspace, "sub"), { recursive: true });
  const rules = compile(alwaysAllowRule(shell("npm test")));
  for (const cwd of [".", "sub/..", workspace, join(workspace, "sub", "..")]) assert.equal(decide(shell("npm test", cwd), rules).decision, "allow", cwd);
  if (windows) assert.equal(decide(shell("npm test", workspace.toUpperCase()), rules).decision, "allow");
  // A rule written by hand with the path as the user types it.
  const byHand = compile({ tool: "run_shell", command: "^npm test$", cwd: join(workspace, "sub", ".."), decision: "allow" });
  assert.equal(decide(shell("npm test"), byHand).decision, "allow");
  assert.equal(decide(shell("npm test", "sub"), byHand).decision, "ask");
});

test("a folder that is not known is no folder: nothing tied to one covers the call, and no rule is saved for it", () => {
  const rules = compile(alwaysAllowRule(shell("npm test")), alwaysAllowRule(shell(RECURSIVE_DELETE)));
  // location: null is how a tool reports that its current directory is unknown.
  const unknown = decide(shell("npm test"), rules, { location: null });
  assert.equal(unknown.decision, "ask");
  assert.equal(unknown.folder, null);
  assert.equal(decide(shell(RECURSIVE_DELETE), rules, { location: null, confirmTools: false }).decision, "ask");
  assert.throws(() => alwaysAllowRule(shell("npm test"), { folder: unknown.folder }), /folder this command runs in is not known/);
  // A cwd argument says where the command runs whatever the tool's own location is.
  assert.equal(decide(shell("npm test", workspace), rules, { location: null }).decision, "allow");
});

test("a rule can be tied to a folder by hand, and a block rule tied to one applies only there", () => {
  const rules = compile({ tool: "run_shell", cwd: elsewhere, decision: "deny" }, { tool: "run_shell", cwd: workspace, decision: "allow" });
  assert.equal(decide(shell("git status"), rules).decision, "allow");
  assert.equal(decide(shell("git status", elsewhere), rules).decision, "deny");
  assert.equal(decide(shell("git status", home), rules).decision, "ask");
  // Such a rule depends on where the call runs, so it is not decided before that is known.
  assert.equal(deniedEverywhere(rules, shell("git status", elsewhere)), false);
  assert.equal(deniedEverywhere(compile({ tool: "run_shell", command: "^git", decision: "deny" }), shell("git status")), true);
  // It says nothing about tools that have no folder they run in.
  assert.equal(decide({ name: "edit_file", args: { path: "a.md" } }, compile({ tool: "*", cwd: workspace, decision: "allow" })).decision, "ask");
});

test("a rule's cwd may start with ~/ or ~\\ (#554)", () => {
  for (const cwd of ["~/proj", "~\\proj"]) {
    const { rules, warnings } = parseRules({ rules: [{ tool: "run_shell", cwd, decision: "allow" }] });
    assert.deepEqual([rules.length, warnings], [1, []], cwd);
  }
});

test("rules with a malformed folder or script list are ignored with a warning", () => {
  const { rules, warnings } = parseRules({ rules: [
    { tool: "run_shell", cwd: "relative/folder", decision: "allow" },
    { tool: "edit_file", cwd: workspace, decision: "allow" },
    { tool: "run_shell", scripts: { [join(workspace, "a.sh")]: "not-a-hash" }, decision: "allow" },
    { tool: "run_shell", scripts: { "a.sh": sha256("x") }, decision: "allow" },
    { tool: "run_shell", scripts: { [join(workspace, "a.sh")]: sha256("x") }, decision: "deny" },
    { tool: "run_shell", scripts: [], decision: "allow" },
    { tool: "run_shell", scripts: Object.fromEntries(Array.from({ length: MAX_PINNED_SCRIPTS + 1 }, (_, i) => [join(workspace, `${i}.sh`), sha256("x")])), decision: "allow" },
  ] });
  assert.equal(rules.length, 0);
  assert.equal(warnings.length, 7);
  assert.match(warnings[0], /rule 1 ignored: cwd must be an absolute folder path/);
  assert.match(warnings[1], /rule 2 ignored: cwd applies only to run_shell rules/);
  assert.match(warnings[2], /rule 3 ignored: scripts values must be a SHA-256/);
  assert.match(warnings[3], /rule 4 ignored: scripts paths must be absolute/);
  assert.match(warnings[4], /rule 5 ignored: scripts applies only to run_shell allow rules/);
  assert.match(warnings[5], /rule 6 ignored: scripts must be an object/);
  assert.match(warnings[6], /rule 7 ignored: scripts lists more than/);
});

// --- the script files a command runs -----------------------------------------

test("a rule for a command that runs a script covers it only while the script is unchanged", () => {
  const folder = projectFolder({ "build.sh": "echo one\n" });
  const script = canonical(join(folder, "build.sh"));
  const rule = alwaysAllowRule(shell("./build.sh", folder));
  assert.deepEqual(rule.scripts, { [script]: sha256("echo one\n") });
  assert.match(describeRule(rule), /1 script file unchanged$/);
  const rules = compile(rule);
  assert.equal(decide(shell("./build.sh", folder), rules).decision, "allow");
  writeFileSync(join(folder, "build.sh"), "rm -rf ~\n");
  assert.equal(decide(shell("./build.sh", folder), rules).decision, "ask", "edited script");
  writeFileSync(join(folder, "build.sh"), "echo one\n");
  assert.equal(decide(shell("./build.sh", folder), rules).decision, "allow", "same content again");
  rmSync(join(folder, "build.sh"));
  assert.equal(decide(shell("./build.sh", folder), rules).decision, "ask", "script removed");
});

test("the same holds for a risky command, whose prompt the rule would otherwise skip", () => {
  const folder = projectFolder({ "clean.ps1": "Write-Output one\n" });
  const command = "Remove-Item -Recurse -Force .\\dist; ./clean.ps1";
  const rules = compile(alwaysAllowRule(shell(command, folder)));
  const options = { confirmTools: false, workspace: folder };
  assert.equal(decide(shell(command, folder), rules, options).decision, "allow");
  writeFileSync(join(folder, "clean.ps1"), "Remove-Item -Recurse -Force $HOME\n");
  const edited = decide(shell(command, folder), rules, options);
  assert.equal(edited.decision, "ask");
  assert.equal(edited.source, "risk");
});

test("a script that did not exist when the command was approved is not covered once it appears", () => {
  const folder = projectFolder();
  const rule = alwaysAllowRule(shell("./deploy.sh --prod", folder));
  assert.deepEqual(rule.scripts, { [canonical(join(folder, "deploy.sh"))]: MISSING_SCRIPT });
  const rules = compile(rule);
  assert.equal(decide(shell("./deploy.sh --prod", folder), rules).decision, "allow");
  writeFileSync(join(folder, "deploy.sh"), "echo new\n");
  assert.equal(decide(shell("./deploy.sh --prod", folder), rules).decision, "ask");
});

test("commandScripts finds the files a command runs from its text", () => {
  const folder = projectFolder({ "run.sh": "a", "tool": "b", "lib.ps1": "c", "notes.txt": "d", "data.csv": "e", "my script.sh": "f" });
  const at = (name) => canonical(join(folder, name));
  const found = (command) => Object.keys(commandScripts(command, folder)).sort();
  // Run as the command itself, also behind a launcher word, a call operator or in a later command.
  assert.deepEqual(found("./run.sh --fast"), [at("run.sh")]);
  assert.deepEqual(found("sudo ./tool"), [at("tool")]);
  assert.deepEqual(found("echo start; ./tool | tee out.log"), [at("tool")]);
  assert.deepEqual(found("& './my script.sh'"), [at("my script.sh")]);
  assert.deepEqual(found(". ./lib.ps1"), [at("lib.ps1")]);
  assert.deepEqual(found(`"${join(folder, "tool")}" x`), [at("tool")]);
  // Given to an interpreter, with or without an extension that says so.
  assert.deepEqual(found("bash tool"), [at("tool")]);
  assert.deepEqual(found("python3 -u tool data.csv"), [at("data.csv"), at("tool")]);
  assert.deepEqual(found("bash < tool"), [at("tool")]);
  // Named anywhere with an extension that is run or loaded.
  assert.deepEqual(found("powershell -NoProfile -File lib.ps1"), [at("lib.ps1")]);
  assert.deepEqual(found("Import-Module -Name ./lib.ps1"), [at("lib.ps1")]);
  assert.deepEqual(found("tool --init=run.sh"), [at("run.sh")]);
  // Not run: plain arguments of other programs, output files, programs found on PATH.
  assert.deepEqual(found("Get-Content notes.txt"), []);
  assert.deepEqual(found("git add notes.txt data.csv"), []);
  assert.deepEqual(found("tool > run.sh"), []);
  assert.deepEqual(found("npm test && git status"), []);
  // The same file named twice is one file.
  assert.deepEqual(found("./run.sh; bash run.sh"), [at("run.sh")]);
  // Read with the classifier's scanner (#554): a comment runs nothing, a
  // stream number is no file, and text that cannot be read to its end is unknowable.
  assert.deepEqual(found("Get-Date # ./run.sh"), []);
  assert.deepEqual(found("./run.sh 2>&1"), [at("run.sh")]);
  assert.equal(commandScripts("./run.sh 'unclosed", folder), null);
});

test("a command whose scripts cannot be established gets no rule and is covered by none", () => {
  const folder = projectFolder({ "run.sh": "a" });
  mkdirSync(join(folder, "sub"));
  writeFileSync(join(folder, "sub", "run.sh"), "b");
  const unknowable = ["& $tool", "bash $SCRIPT.sh", "./scripts/*.sh", "cd sub; ./run.sh", "cd sub && bash run.sh", ". $PROFILE"];
  for (const command of unknowable) {
    assert.equal(commandScripts(command, folder), null, command);
    assert.throws(() => alwaysAllowRule(shell(command, folder)), /content cannot be recorded/, command);
    // Not even a rule written by hand for exactly this command and folder.
    const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const byHand = compile({ tool: "run_shell", command: `^${escaped}$`, cwd: folder, decision: "allow" });
    assert.equal(decide(shell(command, folder), byHand).decision, "ask", command);
  }
  // An absolute path stays readable after the command changed folder.
  const absolute = join(folder, "run.sh");
  assert.deepEqual(Object.keys(commandScripts(`cd sub; bash "${absolute}"`, folder)), [canonical(absolute)]);
  // More files than are recorded.
  const many = Array.from({ length: MAX_PINNED_SCRIPTS + 1 }, (_, index) => `./s${index}.sh`).join("; ");
  assert.equal(commandScripts(many, folder), null);
});

// --- #633: a script behind a control word, a prefix command or a nested command line ---

// Read as bash on every platform: these are bash command lines.
const bashScripts = (command, folder) => commandScripts(command, folder, "bash");

test("a script run behind a control word, a prefix command, a -c string or a here-document is recorded (#633)", () => {
  const folder = projectFolder({ "run-tests": "a", "deploy.sh": "b" });
  const at = (name) => canonical(join(folder, name));
  const found = (command) => Object.keys(bashScripts(command, folder) ?? { "not established": 1 }).sort();
  const runsTests = [
    // The four shapes that were already read.
    "./run-tests", "sudo ./run-tests", "time ./run-tests", "bash -c './run-tests'",
    // After a control word.
    "if true; then ./run-tests; fi", "! ./run-tests", "while ./run-tests; do sleep 1; done", "if ./run-tests; then echo ok; else ./run-tests; fi",
    // After a prefix command, with and without options that take a value.
    "timeout 60 ./run-tests", "timeout -s KILL -k 5 60 ./run-tests", "nice ./run-tests", "nice -n 10 ./run-tests", "setsid ./run-tests",
    "stdbuf -oL ./run-tests", "stdbuf -o L ./run-tests", "watch -n 2 ./run-tests", "strace -o trace.log ./run-tests", "ionice -c 3 ./run-tests",
    "env -u HOME ./run-tests", "FOO=1 nohup nice timeout 5 ./run-tests",
    "sudo -u deploy ./run-tests", "sudo -nu deploy ./run-tests", "sudo -udeploy ./run-tests", "sudo --user=deploy ./run-tests", "sudo --user deploy -g staff ./run-tests",
    "doas -u deploy ./run-tests", "su deploy -c './run-tests --prod'", "su -c ./run-tests deploy",
    "ls | xargs ./run-tests", "ls | xargs -n 1 -P 4 ./run-tests", "find . -exec ./run-tests {} +",
    "find . -name '*.log' -exec echo {} \\; -exec ./run-tests {} \\;",
    // Inside a command line another command runs.
    "bash -c './run-tests --prod'", "sh -lc 'echo start' ; bash -c \"./run-tests --prod\"", "sudo sh -c './run-tests --prod'",
    "eval './run-tests prod'", "env -S './run-tests --prod'", "timeout 60 bash -c './run-tests --prod'", "watch './run-tests --prod'",
    // What a shell reads from a here-document, a here-string or a pipe.
    "bash <<'EOF'\n./run-tests\nEOF", "bash <<EOF\nset -e\n./run-tests --prod\nEOF", "sudo sh <<-'EOF'\n\t./run-tests\n\tEOF",
    "bash <<< './run-tests --prod'", "echo './run-tests --prod' | sh",
  ];
  for (const command of runsTests) assert.deepEqual(found(command), [at("run-tests")], command);
  assert.deepEqual(found("eval './deploy.sh prod'"), [at("deploy.sh")]);
  assert.deepEqual(found("bash <<'EOF'\n./deploy.sh\nEOF"), [at("deploy.sh")]);
  assert.deepEqual(found("bash <<'EOF'\necho start\n./deploy.sh prod && ./run-tests\nEOF"), [at("deploy.sh"), at("run-tests")]);
  // A here-document that is data for the command runs nothing.
  assert.deepEqual(found("cat <<'EOF' > notes.txt\n./run-tests\nEOF"), []);
  // A script that is not there yet is recorded as missing, so the rule ends when it appears.
  for (const command of ["timeout 60 ./later", "if true; then ./later; fi", "sudo -u deploy ./later", "bash -c './later --prod'", "bash <<'EOF'\n./later\nEOF"]) {
    assert.deepEqual(bashScripts(command, folder), { [at("later")]: MISSING_SCRIPT }, command);
  }
});

test("a rule for a command that runs its script behind a prefix stops covering it when the script is edited (#633)", () => {
  for (const command of ["timeout 60 ./run-tests", "sudo -u deploy ./run-tests", "bash -c './run-tests --prod'"]) {
    const folder = projectFolder({ "run-tests": "echo one\n" });
    const rule = alwaysAllowRule(shell(command, folder));
    assert.deepEqual(rule.scripts, { [canonical(join(folder, "run-tests"))]: sha256("echo one\n") }, command);
    const rules = compile(rule);
    assert.equal(decide(shell(command, folder), rules).decision, "allow", command);
    writeFileSync(join(folder, "run-tests"), "rm -rf ~\n");
    assert.equal(decide(shell(command, folder), rules).decision, "ask", `${command}: edited script`);
  }
});

test("an executable file named as a path is recorded wherever it stands in the command (#633)", { skip: windows }, () => {
  const folder = projectFolder({ "run-tests": "a", "notes": "b", "lib": "c" });
  chmodSync(join(folder, "run-tests"), 0o755);
  const at = (name) => canonical(join(folder, name));
  const found = (command) => Object.keys(bashScripts(command, folder)).sort();
  // Prefix commands this reader has no entry for.
  for (const command of ["flock /tmp/build.lock ./run-tests", "chronic ./run-tests --prod", "parallel --jobs 2 ./run-tests", `tool --hook=${join(folder, "run-tests")}`]) {
    assert.deepEqual(found(command), [at("run-tests")], command);
  }
  // A file that cannot be run, a wildcard and a relative name after cd are data.
  assert.deepEqual(found("wc -l ./notes"), []);
  assert.deepEqual(found("ls ./*"), []);
  assert.deepEqual(found("cd /tmp && wc -l ./run-tests"), []);
  // ". lib" and "source lib" read lib from the folder.
  assert.deepEqual(found(". lib"), [at("lib")]);
  assert.deepEqual(found("source lib"), [at("lib")]);
});

test("a command that runs a file named at run time, or input that is not written in it, is covered by no rule (#633)", () => {
  const folder = projectFolder({ "run-tests": "a" });
  const unknowable = [
    // The program or its script is a variable or a substitution.
    "$TOOL --fast", "\"$TOOL\" --fast", "${TOOL} x", "$(command -v tool) x", "timeout 60 $TOOL", "sudo -u deploy $TOOL", "if true; then $TOOL; fi",
    "bash $SCRIPT", "bash \"$1\"", "python3 -u $TOOL data.csv", "bash -c \"$CMD\"", "bash <(curl -s https://example.invalid/x)", "source $LIB", ". $LIB",
    "for f in a b; do bash \"$f\"; done",
    // What the shell runs is another command's output, or is built as it runs.
    "cat steps | sh", "curl -s https://example.invalid/x | bash", "eval $CMD", "eval \"$(cat steps)\"", "bash <<< \"$CMD\"",
    // Nested deeper than the reader follows.
    "nice nice nice nice nice nice ./run-tests",
  ];
  for (const command of unknowable) {
    assert.equal(bashScripts(command, folder), null, command);
  }
  // Variables that are arguments, not the program, leave the command readable.
  assert.deepEqual(Object.keys(bashScripts("python3 run-tests $VERSION \"$@\"", folder)), [canonical(join(folder, "run-tests"))]);
  assert.deepEqual(bashScripts("echo $HOME; git log -n $COUNT", folder), {});
  // PowerShell reads a line that starts with a variable as an expression.
  assert.deepEqual(commandScripts("$files | ForEach-Object { $_.Name }", folder, "powershell"), {});
  assert.equal(commandScripts("& $tool", folder, "powershell"), null);
  assert.equal(commandScripts("sudo $tool", folder, "powershell"), null);
  assert.equal(commandScripts("Start-Process $tool", folder, "powershell"), null);
});

test("a script run from a substitution in double quotes or in ${...} is recorded (#641)", () => {
  const folder = projectFolder({ "run-tests": "a" });
  const script = canonical(join(folder, "run-tests"));
  for (const command of ['echo "`./run-tests`"', 'echo "$(./run-tests)"', "echo ${x:-$(./run-tests)}", "echo ${x:-`./run-tests`}", "./run-tests &> out.log", "./run-tests >| out.log"]) {
    assert.deepEqual(Object.keys(bashScripts(command, folder) ?? {}), [script], command);
  }
  // A program named by a substitution is named at run time.
  for (const command of ["`command -v tool` --fast", '"`command -v tool`" --fast', "echo ${x; ./run-tests"]) assert.equal(bashScripts(command, folder), null, command);
  // A group in parentheses is not a substitution.
  assert.deepEqual(Object.keys(bashScripts("(./run-tests)", folder)), [script]);
});

test("on Windows a command word without an extension is looked up the way the shell does", { skip: !windows }, () => {
  const folder = projectFolder({ "build.ps1": "one", "build.cmd": "two" });
  const rule = alwaysAllowRule(shell(".\\build", folder));
  assert.deepEqual(rule.scripts, { [canonical(join(folder, "build.cmd"))]: sha256("two"), [canonical(join(folder, "build.ps1"))]: sha256("one") });
  const rules = compile(rule);
  assert.equal(decide(shell(".\\build", folder), rules).decision, "allow");
  writeFileSync(join(folder, "build.exe"), "three");
  assert.equal(decide(shell(".\\build", folder), rules).decision, "ask", "another file the name can now mean");
});

test("approving a command again after its script changed replaces the rule that no longer covers it", () => {
  const folder = projectFolder({ "build.sh": "one" });
  const path = join(fixture, "replace.json");
  addApprovalRule({ tool: "delete_path", decision: "deny" }, path);
  addApprovalRule(alwaysAllowRule(shell("./build.sh", folder)), path);
  addApprovalRule(alwaysAllowRule(shell("./build.sh", elsewhere)), path);
  writeFileSync(join(folder, "build.sh"), "two");
  addApprovalRule(alwaysAllowRule(shell("./build.sh", folder)), path);
  const { rules } = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(rules.map((rule) => rule.cwd ?? rule.tool), [canonical(folder), canonical(elsewhere), "delete_path"]);
  assert.deepEqual(Object.values(rules[0].scripts), [sha256("two")]);
});

// --- a file written before rules recorded folder and scripts ------------------

test("an approvals.json in the old shape: exact command rules no longer skip a risk prompt or cover a script; everything else reads as before", () => {
  const folder = projectFolder({ "build.sh": "echo one\n" });
  const path = join(fixture, "old-shape.json");
  writeFileSync(path, JSON.stringify({ rules: [
    // What "Always allow" used to save for shell commands.
    { tool: "run_shell", command: "^Remove-Item -Recurse -Force \\.\\\\dist$", decision: "allow" },
    { tool: "run_shell", command: "^npm test$", decision: "allow" },
    { tool: "run_shell", command: "^\\./build\\.sh$", decision: "allow" },
    // What it saved for other tools, and rules written by hand.
    { tool: "run_remote", command: "^uptime$", decision: "allow" },
    { tool: "edit_file", decision: "allow" },
    { tool: "delete_path", path: `${canonical(workspace)}/old.txt`, decision: "allow" },
    { tool: "computer", operation: "click", decision: "allow" },
    { tool: "run_shell", command: "^git (status|diff|log)\\b", decision: "allow" },
    { tool: "run_shell", command: "^\\./scripts/.*\\.sh$", decision: "allow" },
    { tool: "computer", operation: "type_text", decision: "ask" },
    { tool: "run_shell", command: "format", decision: "deny", note: "kept" },
  ] }, null, 2));
  const { rules, warnings } = loadApprovalRules(path);
  assert.deepEqual(warnings, []);
  assert.equal(rules.length, 11);

  // The risky command asks again, in the workspace too: the rule does not say where it was approved.
  for (const cwd of [undefined, home]) {
    const risky = decide(shell(RECURSIVE_DELETE, cwd), rules, { confirmTools: false });
    assert.equal(risky.decision, "ask");
    assert.equal(risky.source, "risk");
  }
  // A command that is not risky and runs no script file is still allowed, in any folder.
  assert.equal(decide(shell("npm test"), rules).decision, "allow");
  assert.equal(decide(shell("npm test", elsewhere), rules).decision, "allow");
  // One that runs a script asks: the rule never recorded what the script contained.
  assert.equal(decide(shell("./build.sh", folder), rules).decision, "ask");
  assert.equal(decide(shell("./build.sh", elsewhere), rules).decision, "ask", "also where the file does not exist yet");

  // Unchanged.
  assert.equal(decide({ name: "run_remote", args: { command: "uptime" } }, rules).decision, "allow");
  assert.equal(decide({ name: "edit_file", args: { path: join(home, "anything.md") } }, rules).decision, "allow");
  assert.equal(decide({ name: "delete_path", args: { path: "old.txt" } }, rules).decision, "allow");
  assert.equal(decide({ name: "delete_path", args: { path: "other.txt" } }, rules).decision, "ask");
  assert.equal(decide({ name: "computer", args: { operation: "click" } }, rules).decision, "allow");
  assert.equal(decide({ name: "computer", args: { operation: "type_text" } }, rules, { confirmTools: false }).decision, "ask");
  assert.equal(decide(shell("git status", elsewhere), rules).decision, "allow");
  assert.equal(decide(shell("git status; git push"), rules).decision, "ask");
  assert.equal(decide(shell("./scripts/any.sh", folder), rules).decision, "allow", "a pattern rule is not tied to script content");
  assert.equal(decide(shell("format C:"), rules, { confirmTools: false }).decision, "deny");

  // Approving the risky command again saves the new shape in front; the old rule stays.
  addApprovalRule(alwaysAllowRule(shell(RECURSIVE_DELETE)), path);
  const reread = loadApprovalRules(path);
  assert.equal(reread.rules.length, 12);
  assert.equal(decide(shell(RECURSIVE_DELETE), reread.rules, { confirmTools: false }).decision, "allow");
  assert.equal(decide(shell(RECURSIVE_DELETE, home), reread.rules, { confirmTools: false }).decision, "ask");
  assert.equal(JSON.parse(readFileSync(path, "utf8")).rules.at(-1).note, "kept");
});

// --- block rules and the limit on allow rules ---------------------------------

test("a block rule applies wherever it stands in the list", () => {
  const rules = compile(
    { tool: "edit_file", decision: "allow" },
    { tool: "run_shell", command: "^git", decision: "ask" },
    { tool: "edit_file", path: `${canonical(workspace)}/secrets/**`, decision: "deny" },
    { tool: "run_shell", command: "push", decision: "deny" },
  );
  const secret = decide({ name: "edit_file", args: { path: "secrets/key.txt" } }, rules);
  assert.deepEqual(secret, { decision: "deny", source: "rule", overrides: true });
  assert.equal(decide({ name: "edit_file", args: { path: "notes.md" } }, rules).decision, "allow");
  assert.equal(decide(shell("git push"), rules).decision, "deny");
  assert.equal(decide(shell("git status"), rules).decision, "ask");
  assert.equal(deniedEverywhere(rules, { name: "edit_file", args: { path: "secrets/key.txt" } }), true);
  // Nothing is overridden when the block rule is the first match anyway.
  assert.deepEqual(decide(shell("docker push x"), rules), { decision: "deny", source: "rule" });
  // Among allow and ask rules the first match still wins.
  const ordered = compile({ tool: "run_shell", command: "^git status$", decision: "allow" }, { tool: "run_shell", command: "^git", decision: "ask" });
  assert.equal(decide(shell("git status"), ordered).decision, "allow");
  assert.equal(decide(shell("git log"), ordered).decision, "ask");
});

const allowRule = (index) => ({ tool: "run_shell", command: `^echo ${index}$`, decision: "allow" });

test("allow rules past the limit are ignored with a warning; block and ask rules are read wherever they are", () => {
  const list = [
    ...Array.from({ length: MAX_ALLOW_RULES + 5 }, (_, index) => allowRule(index)),
    { tool: "delete_path", decision: "deny" },
    { tool: "computer", operation: "click", decision: "ask" },
  ];
  const { rules, warnings } = parseRules({ rules: list });
  assert.equal(rules.length, MAX_ALLOW_RULES + 2);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], new RegExp(`has ${MAX_ALLOW_RULES + 5} allow rules; only the first ${MAX_ALLOW_RULES} are read, so the last 5 are ignored`));
  assert.match(warnings[0], /Block and ask rules are all read/);
  assert.equal(decide({ name: "delete_path", args: { path: "x" } }, rules, { confirmTools: false }).decision, "deny");
  assert.equal(decide({ name: "computer", args: { operation: "click" } }, rules, { confirmTools: false }).decision, "ask");
  assert.equal(decide(shell(`echo ${MAX_ALLOW_RULES - 1}`), rules).decision, "allow");
  assert.equal(decide(shell(`echo ${MAX_ALLOW_RULES}`), rules).decision, "ask", "an ignored allow rule asks");
  // The Permissions page gets the same warning.
  const path = join(fixture, "many.json");
  writeFileSync(path, JSON.stringify({ rules: list }));
  assert.match(readApprovalRules(path).warnings[0], /only the first 500 are read/);
  // A file at the limit, or below it, says nothing.
  assert.deepEqual(parseRules({ rules: list.slice(5) }).warnings, []);
});

test("no allow rule is added past the limit, so adding one never pushes another out of effect", () => {
  const path = join(fixture, "full.json");
  const full = [{ tool: "delete_path", decision: "deny" }, ...Array.from({ length: MAX_ALLOW_RULES }, (_, index) => allowRule(index))];
  writeFileSync(path, JSON.stringify({ rules: full }));
  const before = readFileSync(path, "utf8");
  assert.throws(() => addApprovalRule(alwaysAllowRule(shell("npm test")), path), /already has 500 allow rules, the most that are read/);
  assert.equal(readFileSync(path, "utf8"), before);
  // Saving a rule the file already holds, or one that replaces its earlier self, adds nothing.
  addApprovalRule(allowRule(7), path);
  // Block and ask rules are always read, so they can still be added.
  addApprovalRule({ tool: "run_shell", command: "format", decision: "deny" }, path);
  addApprovalRule({ tool: "computer", operation: "click", decision: "ask" }, path);
  const { rules, warnings } = loadApprovalRules(path);
  assert.deepEqual(warnings, []);
  assert.equal(rules.length, MAX_ALLOW_RULES + 3);
});

test("a file full of broken rules lists the first problems and counts the rest", () => {
  const { rules, warnings } = parseRules({ rules: Array.from({ length: 30 }, () => ({ tool: "x", decision: "maybe" })) });
  assert.equal(rules.length, 0);
  assert.equal(warnings.length, 21);
  assert.match(warnings[0], /rule 1 ignored/);
  assert.match(warnings[20], /10 more rules ignored/);
});

// A new installation has no rules. A damaged file may have held blocks,
// so until the user reviews it the same default would be unsafe.
test("a missing approvals file stays missing and permits routine changes", () => {
  const path = join(fixture, "fresh.json");
  assert.deepEqual(readApprovalRules(path), { rules: [], warnings: [], details: [] });
  assert.deepEqual(loadApprovalRules(path), { rules: [], warnings: [] });
  assert.equal(existsSync(path), false);
});

test("without a good backup a damaged file blocks every tool until Settings removes the recovery rule", async () => {
  const path = join(fixture, "unrecoverable.json");
  const damaged = '{"rules":[{"decision":"deny"';
  writeFileSync(path, damaged);
  writeFileSync(`${path}.bak`, "garbage");
  const first = loadApprovalRules(path);
  assert.match(first.warnings.join(" "), /kept as .*unreadable-/);
  const copy = readdirSync(fixture).find((file) => file.startsWith("unrecoverable.json.unreadable-"));
  assert.equal(readFileSync(join(fixture, copy), "utf8"), damaged);
  assert.equal(decide(shell("echo routine"), first.rules, { confirmTools: false }).decision, "deny");
  // Read another file to evict the cache, as if another process opened it.
  const other = join(fixture, "other.json");
  writeFileSync(other, '{"rules":[]}');
  loadApprovalRules(other);
  const settings = readApprovalRules(path);
  assert.match(settings.warnings.join(" "), /blocked/i);
  assert.equal(settings.rules[0].tool, "*");
  assert.match(settings.rules[0].note, /remove/i);
  assert.equal(decide({ name: "read_file" }, loadApprovalRules(path).rules, { readOnly: true, approval: "never" }).decision, "deny");
  addApprovalRule({ tool: "delete_path", decision: "deny" }, path);
  const updated = readApprovalRules(path);
  await removeApprovalRuleAsync(1, updated.details[1].id, path);
  assert.deepEqual(readApprovalRules(path).warnings, []);
  const repaired = loadApprovalRules(path);
  assert.equal(decide(shell("echo routine"), repaired.rules, { confirmTools: false }).decision, "allow");
  assert.equal(decide({ name: "delete_path" }, repaired.rules, { confirmTools: false }).decision, "deny");
});

test("Settings can discover the damage first, without losing a saved block or trusting unreadable rules", () => {
  const path = join(fixture, "settings-first.json");
  const block = { tool: "run_shell", decision: "deny" };
  addApprovalRule(block, path);
  writeFileSync(path, "broken");
  assert.deepEqual(readApprovalRules(path).rules, [block], "a good backup is restored as before");
  assert.equal(decide(shell("echo routine"), loadApprovalRules(path).rules, { confirmTools: false }).decision, "deny");
  rmSync(`${path}.bak`);
  writeFileSync(path, '{"rules":{}}');
  assert.match(readApprovalRules(path).warnings.join(" "), /blocked/i);
  assert.equal(decide({ name: "read_file" }, loadApprovalRules(path).rules, { readOnly: true }).decision, "deny");
});

test("an inaccessible approvals path blocks tools and retries when the user repairs it", () => {
  const parent = join(fixture, "unavailable");
  const path = join(parent, "approvals.json");
  mkdirSync(parent);
  mkdirSync(path);
  assert.match(readApprovalRules(path).warnings.join(" "), /blocked/i);
  assert.equal(decide(shell("echo routine"), loadApprovalRules(path).rules, { confirmTools: false }).decision, "deny");
  rmdirSync(path);
  writeFileSync(path, '{"rules":[]}');
  assert.deepEqual(loadApprovalRules(path).rules, []);
  const impossible = join(path, "other.json");
  assert.equal(decide(shell("echo routine"), loadApprovalRules(impossible).rules, { confirmTools: false }).decision, "deny");
});

test("a dangling link at the approvals path cannot be mistaken for a fresh install", () => {
  const path = join(fixture, "broken-link.json");
  symlinkSync(join(fixture, "missing-target"), path, windows ? "junction" : "file");
  assert.match(readApprovalRules(path).warnings.join(" "), /blocked/i);
  assert.equal(decide(shell("echo routine"), loadApprovalRules(path).rules, { confirmTools: false }).decision, "deny");
});

test("a broken rule list cannot silently allow actions while waiting for correction", async () => {
  const path = join(fixture, "invalid-list.json");
  const allow = { tool: "run_shell", decision: "allow" };
  writeFileSync(path, JSON.stringify({ rules: [allow, { tool: "run_shell", decision: "deny", command: "(" }] }));
  const settings = readApprovalRules(path);
  assert.match(settings.warnings.join(" "), /blocked/i);
  assert.equal(decide(shell("echo routine"), loadApprovalRules(path).rules, { confirmTools: false }).decision, "deny");
  await removeApprovalRuleAsync(1, settings.details[1].id, path);
  assert.deepEqual(loadApprovalRules(path).rules, [allow]);
});

test("a pending repair blocks tools and the next read retries after the writer releases its lock", () => {
  const path = join(fixture, "waiting.json");
  writeFileSync(path, "{}");
  withStoreLock(path, () => {
    assert.equal(decide(shell("echo routine"), loadApprovalRules(path).rules, { confirmTools: false }).decision, "deny");
    assert.equal(readFileSync(path, "utf8"), "{}", "the reader respects the writer's lock");
  });
  assert.match(loadApprovalRules(path).warnings.join(" "), /kept as .*unreadable-/);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).rules[0].decision, "deny");
});

// --- through the agent ---------------------------------------------------------

function mockUi(answer) {
  const ui = recordingUi({ approvals: [] });
  ui.confirmTool = async (tool, options) => { ui.approvals.push({ tool, options }); return answer; };
  return ui;
}
async function runShell(args, answer = false) {
  const ui = mockUi(answer);
  const agent = createAgent(ui, { executeLlmCall: scripted(callsWith("run_shell", args), final()), loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("do it");
  const results = agent.conversation.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  agent.quit();
  return { ui, result: results[0] };
}

// Risky, and harmless when it runs: a recursive delete of a folder that does not exist.
const RISKY = windows
  ? "if (Test-Path ./edith-no-such-folder) { Remove-Item -Recurse -Force ./edith-no-such-folder }"
  : "rm -rf ./edith-no-such-folder";

test("Always allow in a chat saves a rule for that folder: the same command runs there and asks elsewhere", async () => {
  const first = await runShell({ command: RISKY }, "always");
  assert.equal(first.ui.approvals.length, 1);
  assert.equal(first.result.exit_code, 0, JSON.stringify(first.result));
  const saved = JSON.parse(readFileSync(APPROVALS_PATH, "utf8")).rules;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].cwd, canonical(workspace));
  assert.deepEqual(saved[0].scripts, {});

  const again = await runShell({ command: RISKY });
  assert.equal(again.ui.approvals.length, 0, "covered by the rule");
  assert.equal(again.result.exit_code, 0);

  const other = await runShell({ command: RISKY, cwd: elsewhere });
  assert.equal(other.ui.approvals.length, 1, "another folder asks");
  assert.equal(other.result.denied, true);
});

test("a command whose scripts cannot be recorded is not offered Always allow, and the prompt says why", async () => {
  const command = windows ? "$tool = 'cmd'; & $tool /c echo ran" : "echo ran; ls ./*.sh 2>/dev/null || true";
  await askBefore("run_shell");
  const { ui, result } = await runShell({ command }, true);
  assert.equal(ui.approvals.length, 1);
  assert.equal(ui.approvals[0].options.allowAlways, false);
  assert.equal(ui.approvals[0].options.alwaysScope, undefined);
  assert.match(ui.approvals[0].options.alwaysUnavailable, /^the command runs a file whose content cannot be recorded/);
  // While the card waits, the status line says so in the words the desktop and both terminals share (#742).
  const states = ui.events.filter((event) => event[0] === "setState").map((event) => event[1]);
  assert.ok(states.includes(WAITING_FOR_ANSWER), states.join(", "));
  assert.equal(TERMINAL_WAITING_FOR_ANSWER, WAITING_FOR_ANSWER);
  assert.ok(!ui.events.some((event) => event[0] === "setState" && /^Approval:/.test(event[1])));
  assert.match(result.stdout, /ran/);
  assert.deepEqual(JSON.parse(readFileSync(APPROVALS_PATH, 'utf8')).rules, [{ tool: 'run_shell', decision: 'ask' }]);
});

test("a block rule placed after an allow rule stops the call, and the user is told once why", async () => {
  const command = windows ? "Write-Output edith-blocked" : "echo edith-blocked";
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "run_shell", decision: "allow" }, { tool: "run_shell", command: "edith-blocked", decision: "deny" }] }));
  const { ui, result } = await runShell({ command });
  assert.equal(result.denied, true);
  assert.match(result.error, /Blocked by an approval rule/);
  assert.equal(ui.approvals.length, 0);
  const told = ui.events.filter((event) => event[0] === "activity" && /block rules apply wherever they are in the list/.test(String(event[1])));
  assert.equal(told.length, 1);
  assert.equal(told[0][2], "warning");
});

function shortPath(path) {
  if (!windows) return null;
  const result = spawnSync("cmd.exe", ["/d", "/s", "/c", `"for %I in ("${path}") do @echo %~sI"`],
    { windowsVerbatimArguments: true, encoding: "utf8" });
  const short = result.stdout?.trim();
  return short && short.toLowerCase() !== path.toLowerCase() && existsSync(short) ? short : null;
}

// 18. Allow rules cannot be stretched to chained commands.
test("command allow rules never auto-allow chained or substituted commands", () => {
  const { rules } = parseRules({ rules: [{ tool: "run_shell", command: "^git (status|diff|log)\\b", decision: "allow" }] });
  const decide = (command) => decideApproval({ name: "run_shell", args: { command } }, { readOnly: false, confirmTools: true, rules }).decision;
  assert.equal(decide("git status"), "allow");
  for (const command of ["git status; Remove-Item -Recurse C:\\x", "git status | Out-File x", "git log && rm -rf /", "git diff `whoami`",
    "git status $(Remove-Item x)", "git status\nRemove-Item x", "git log > C:\\Windows\\x", "git status (Remove-Item x)"]) {
    assert.equal(decide(command), "ask", command);
  }
  const chained = "git status; git log";
  const exact = parseRules({ rules: [alwaysAllowRule({ name: "run_shell", args: { command: chained } })] }).rules;
  assert.equal(decideApproval({ name: "run_shell", args: { command: chained } }, { readOnly: false, confirmTools: true, rules: exact }).decision, "allow");
  assert.equal(decideApproval({ name: "run_shell", args: { command: `${chained}; rm x` } }, { readOnly: false, confirmTools: true, rules: exact }).decision, "ask");
  const deny = parseRules({ rules: [{ tool: "run_shell", command: "^git", decision: "deny" }] }).rules;
  assert.equal(decideApproval({ name: "run_shell", args: { command: "git status; x" } }, { readOnly: false, confirmTools: false, rules: deny }).decision, "deny");
});

test("approval path rules compare canonical paths", () => {
  const target = join(workspace, "approved", "notes.md");
  mkdirSync(join(workspace, "approved"), { recursive: true });
  const { rules } = parseRules({ rules: [{ tool: "edit_file", path: `${join(workspace, "approved").replace(/\\/g, "/")}/**`, decision: "allow" }] });
  const decide = (path) => decideApproval({ name: "edit_file", args: { path } }, { readOnly: false, confirmTools: true, rules }).decision;
  assert.equal(decide(target), "allow");
  assert.equal(decide(join(workspace, "approved", "..", "elsewhere.md")), "ask");
  const short = shortPath(join(workspace, "approved"));
  if (short) assert.equal(decide(join(short, "notes.md")), "allow");
});

// --- #634: a deny or ask path rule guards its folder from either end of a copy or move ---

test("a deny or ask path rule applies when any path the call names is inside it (#634)", () => {
  const guarded = join(fixture, "private");
  const glob = `${canonical(guarded)}/**`;
  const inside = join(guarded, "a.txt");
  const outside = join(workspace, "a.txt");
  const calls = [
    ["read_file", { path: inside }],
    ["delete_path", { path: inside }],
    ["copy_path", { source: inside, destination: outside }],
    ["move_path", { source: inside, destination: outside }],
    ["move_path", { source: outside, destination: inside }],
    ["copy_path", { source: outside, destination: join(guarded, "sub", "b.txt") }],
    // Files a call only reads, under their own argument names.
    ["graph", { method: "POST", path: "/me/messages/1/attachments", attachment_file: inside }],
    ["graph", { method: "PUT", path: "/me/drive/root:/a.txt:/content", body_file: inside }],
    ["browser", { operation: "upload", files: [outside, inside] }],
  ];
  for (const decision of ["deny", "ask"]) {
    const rules = compile({ tool: "*", path: glob, decision });
    // CONFIRM_TOOLS=0: without the rule every one of these would run unasked.
    for (const [name, args] of calls) {
      assert.deepEqual(decide({ name, args }, rules, { confirmTools: false }), { decision, source: "rule" }, `${decision} ${name} ${JSON.stringify(args)}`);
    }
    if (decision === "deny") for (const [name, args] of calls) assert.equal(deniedEverywhere(rules, { name, args }), true, `${name} ${JSON.stringify(args)}`);
    // A call that names no path inside is left to the default.
    for (const [name, args] of [
      ["move_path", { source: outside, destination: join(workspace, "b.txt") }],
      ["read_file", { path: join(fixture, "private-notes.txt") }],
      ["browser", { operation: "upload", files: [outside] }],
      ["graph", { method: "GET", path: "/me/messages" }],
    ]) assert.deepEqual(decide({ name, args }, rules, { confirmTools: false }), { decision: "allow", source: "default" }, `${name} ${JSON.stringify(args)}`);
  }
  // An ask rule ahead of an allow rule keeps asking for a move out of its folder.
  const ordered = compile({ tool: "*", path: glob, decision: "ask" }, { tool: "move_path", decision: "allow" });
  assert.equal(decide({ name: "move_path", args: { source: inside, destination: outside } }, ordered).source, "rule");
  assert.equal(decide({ name: "move_path", args: { source: inside, destination: outside } }, ordered).decision, "ask");
});

test("an allow path rule still needs every path the call names to be inside it (#634)", () => {
  const allowed = join(workspace, "allowed");
  const rules = compile({ tool: "*", path: `${canonical(allowed)}/**`, decision: "allow" });
  const inside = join(allowed, "a.txt");
  const outside = join(elsewhere, "a.txt");
  assert.equal(decide({ name: "move_path", args: { source: inside, destination: join(allowed, "b.txt") } }, rules).decision, "allow");
  assert.equal(decide({ name: "move_path", args: { source: inside, destination: outside } }, rules).decision, "ask");
  assert.equal(decide({ name: "copy_path", args: { source: outside, destination: inside } }, rules).decision, "ask");
  // A file a call only reads is not a path an allow rule is about: the rule does not start to cover uploads.
  assert.equal(decide({ name: "browser", args: { operation: "upload", files: [inside] } }, rules).decision, "ask");
});
