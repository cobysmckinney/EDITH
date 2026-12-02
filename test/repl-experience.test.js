import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReplUI } from "../src/repl.js";
import { editorCommand, editorSpawn } from "../src/terminal-ui-shared.js";
import { completeCommand, compactLine, describeTool } from "../src/repl-style.js";
import { COMMAND_DETAILS } from "../src/agent/command-catalog.js";
import { readBuiltInSkills, skillsForTask, skillsForConversation } from "../src/built-in-skills.js";
import { buildSkillsPromptContext } from "../src/extensions.js";
import { MAX_SKILLS_CHARS } from "../src/constants.js";
import { createMarkdownRenderer } from "../src/terminal-markdown.js";
import { createColorizer } from "../src/ui-helpers.js";

function terminal(tty = false, columns = 80, rows) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.isTTY = tty;
  stdout.isTTY = tty;
  stdout.columns = columns;
  stdout.rows = rows;
  let output = "";
  stdout.on("data", (chunk) => { output += chunk.toString(); });
  const ui = createReplUI({ stdin, stdout });
  return { ui, stdin, stdout, raw: () => output, text: () => stripVTControlCharacters(output) };
}

test("quiet mode retains diagnostic detail without routine tool or reasoning headers", () => {
  const t = terminal();
  try {
    t.ui.beginRun();
    t.ui.activity("read_file fixture.txt");
    const entry = t.ui.message("THINKING", "");
    t.ui.append(entry, "private reasoning fixture");
    t.ui.toolFinished({ name: "read_file", args: { filename: "fixture.txt" } }, { content: "a" });
    t.ui.endRun();
    assert.doesNotMatch(t.text(), /fixture.txt|THINKING|private reasoning/);
    assert.match(t.text(), /Finished.*1 action\b/);
    t.ui.toggleActivity();
    assert.match(t.text(), /read_file fixture.txt/);
    t.ui.toggleCollapsed();
    assert.match(t.text(), /private reasoning fixture/);
  } finally { t.ui.close(); }
});

test("tool errors and driver warnings are visible with quiet activity", () => {
  const t = terminal();
  try {
    t.ui.toolFinished({ name: "computer", args: { action: "click" } }, { error: "Control not found" });
    t.ui.toolFinished({ name: "computer", args: { action: "observe" } }, { ok: true, warnings: ["Desktop fallback"] });
    assert.match(t.text(), /Control not found/);
    assert.match(t.text(), /Desktop fallback/);
  } finally { t.ui.close(); }
});

test("typed stop dispatches immediately while no prompt is awaiting input", () => {
  const t = terminal();
  try {
    const events = [];
    t.ui.onCancel = (...args) => events.push(args);
    t.ui.setState("Reading screen", true);
    t.stdin.write("/stop\n");
    assert.deepEqual(events, [[false, "/stop"]]);
    assert.equal(t.ui.pendingInput(), 0);
    t.stdin.write("/status\n");
    assert.match(t.text(), /Reading screen/);
  } finally { t.ui.close(); }
});

test("task update and task ID are discoverable as CLI commands", () => {
  assert(completeCommand('/upd')[0].includes('/update'));
  assert(completeCommand('/tas')[0].includes('/task'));
});

test("typed task update reaches the active agent while inference is busy", () => {
  const t = terminal();
  try {
    const received = [];
    t.ui.onSubmit = line => received.push(line);
    t.ui.setState('Waiting for response', true);
    t.stdin.write('/update task-123 Use corrected destination\n');
    assert.deepEqual(received, ['/update task-123 Use corrected destination']);
    assert.equal(t.ui.pendingInput(), 0);
  } finally { t.ui.close(); }
});

test("aborted approval does not swallow the next conversation input", async () => {
  const t = terminal();
  try {
    const controller = new AbortController();
    const pending = t.ui.confirmTool({ name: "example", args: {} }, { signal: controller.signal });
    controller.abort();
    assert.equal(await pending, false);
    const next = t.ui.readLine();
    t.stdin.write("next task\n");
    assert.equal(await next, "next task");
  } finally { t.ui.close(); }
});

test("secret prompts never render existing keys or typed keys in a real readline terminal", async () => {
  const t = terminal(true);
  try {
    const pending = t.ui.ask("API key", true, { initial: "old-secret-fixture" });
    t.stdin.write("new-secret-fixture\n");
    assert.equal(await pending, "new-secret-fixture");
    const next = t.ui.readLine();
    t.stdin.write("\x1b[A\n");
    assert.equal(await next, "");
    assert.doesNotMatch(t.text(), /old-secret-fixture|new-secret-fixture/);
  } finally { t.ui.close(); }
});

test("plain output has no ANSI, and streamed answers end before the run summary", () => {
  const t = terminal();
  try {
    t.ui.beginRun();
    const entry = t.ui.message("EDITH", "");
    t.ui.append(entry, "Answer without final newline");
    t.ui.endRun();
    assert.match(t.text(), /Answer without final newline\n.*Finished/);
    assert.doesNotMatch(t.raw(), /\x1b/);
  } finally { t.ui.close(); }
});

test("narrow live status remains on one row and does not disclose typed tool content", () => {
  const t = terminal(true, 36);
  try {
    t.ui.beginRun();
    t.ui.setState("Waiting for response", true);
    t.ui.toolStarted({ name: "computer", args: { action: "type", text: "secret-value" } });
    for (const line of t.raw().split("\r")) assert.ok(stripVTControlCharacters(line).length < 36);
    assert.doesNotMatch(t.text(), /secret-value/);
    assert.equal(describeTool({ name: "run_shell", args: { command: "secret-value" } }), "Running command");
    assert.ok(compactLine("a".repeat(200), 25).length <= 25);
  } finally { t.ui.close(); }
});

test("completion offers commands and leaves task prose alone", () => {
  assert.ok(completeCommand("/sk")[0].includes("/skills"));
  assert.deepEqual(completeCommand("triage"), [[], "triage"]);
});

test("built-in workflows are shipped, relevant workflows expand, and oversized skills stay whole", () => {
  const skills = readBuiltInSkills();
  assert.equal(skills.length, 7);
  assert.ok(skills.every((skill) => skill.content.length > 500));
  const selected = skillsForTask(skills, "Triage the support tickets");
  assert.match(selected.find((skill) => skill.name === "ticket-triage").content, /read-back result/);
  assert.ok(selected.find((skill) => skill.name === "data-entry").content.length < 300);
  const full = buildSkillsPromptContext(skills);
  assert.ok(full.length < MAX_SKILLS_CHARS);
  const bounded = buildSkillsPromptContext([...skills, { name: "too-large", content: "x".repeat(MAX_SKILLS_CHARS) }]);
  assert.ok(bounded.length <= MAX_SKILLS_CHARS);
  assert.doesNotMatch(bounded, /xxx/);
  assert.match(bounded, /1 workflows omitted/);
});

test("skill routing selects task intent, carries continuations, and drops old topics", () => {
  const skills = readBuiltInSkills();
  const selected = request => skillsForTask(skills, request).filter(skill => skill.selected).map(skill => skill.name);
  assert.deepEqual(selected("Summarize the messages in this log file"), []);
  assert.deepEqual(selected("Compare these two code branches and fix the error"), ["troubleshooting"]);
  assert.deepEqual(selected("Research why my inbox is not working"), ["troubleshooting"]);
  assert.deepEqual(selected("Draft replies to unread email"), ["inbox-triage"]);
  assert.deepEqual(selected("Triage the support ticket queue"), ["ticket-triage"]);
  assert.deepEqual(selected("Find three official sources on this policy"), ["browser-research"]);
  assert.deepEqual(selected("Use the ticket-triage skill to review this queue"), ["ticket-triage"]);
  assert.deepEqual(selected("Run my weekly review"), ["weekly-review"]);
  assert.deepEqual(selected("Plan my trip next week to Denver"), []);
  const conversation = requests => skillsForConversation(skills, requests).filter(skill => skill.selected).map(skill => skill.name);
  assert.deepEqual(conversation(["Triage the support ticket queue", "Now do the next batch"]), ["ticket-triage"]);
  assert.deepEqual(conversation(["Research the policy", "Now enter rows from this CSV into the CRM"]), ["data-entry"]);
  assert.deepEqual(conversation(["Triage the support ticket queue", "Summarize this log", "Continue"]), []);
});

test("computer guidance stays compact until a graphical request or computer call", () => {
  const skills = readBuiltInSkills();
  const quiet = skillsForTask(skills, "Hi");
  const computer = quiet.find(skill => skill.name === "computer-use");
  assert.equal(computer.selected, false);
  assert.ok(computer.content.length < 300);
  const prompt = buildSkillsPromptContext(quiet);
  assert.ok(prompt.length < 3000);
  assert.ok(prompt.length < MAX_SKILLS_CHARS);
  assert.equal(skillsForTask(skills, "Inspect the browser page").find(skill => skill.name === "computer-use").selected, true);
  assert.equal(skillsForTask(skills, "Continue", { computerUsed: true }).find(skill => skill.name === "computer-use").selected, true);
});

test("personal skills stay discoverable and expand only when selected", () => {
  const personal = { name: "travel-booking", content: "# Travel booking\n\nPlan approved trips.\n\nDetailed private instructions." };
  const skills = [...readBuiltInSkills(), personal];
  const unrelated = skillsForTask(skills, "Triage the support tickets");
  const summary = unrelated.find((skill) => skill.name === personal.name).content;
  assert.match(summary, /Plan approved trips/);
  assert.match(summary, /use_skill\(\{"name":"travel-booking"\}\)/);
  assert.doesNotMatch(summary, /Detailed private instructions/);
  const selected = skillsForTask(skills, "Use the travel-booking skill to plan this trip");
  assert.equal(selected.find((skill) => skill.name === personal.name).content, personal.content);
  const natural = skillsForTask(skills, "Please handle travel booking after I approve it");
  assert.equal(natural.find((skill) => skill.name === personal.name).content, personal.content);

  const crowded = [personal, ...Array.from({ length: 150 }, (_, index) => ({
    name: `catalog-${index}`, content: `# Catalog ${index}\n\n${"Other content. ".repeat(100)}`,
  }))];
  const prioritized = buildSkillsPromptContext(skillsForTask(crowded, "Use travel-booking now"));
  assert.match(prioritized, /Detailed private instructions/);
});

test("slash picker filters, navigates and inserts without submitting", async () => {
  const t = terminal(true);
  try {
    let submitted = false;
    const pending = t.ui.readLine().then((value) => { submitted = true; return value; });
    t.stdin.write("/");
    assert.match(t.text(), new RegExp(`Commands.*1\\/${COMMAND_DETAILS.length}`));
    assert.match(t.text(), /Browse all commands/);
    t.stdin.write("sk");
    assert.match(t.text(), /Commands.*1\/6/);
    t.stdin.write("\x1b[B\x1b[B\x1b[B");
    assert.match(t.text(), /\/skills run <name> <task>/);
    t.stdin.write("\t");
    await Promise.resolve();
    assert.equal(submitted, false);
    t.stdin.write("ticket-triage sort the queue\r");
    assert.equal(await pending, "/skills run ticket-triage sort the queue");
  } finally { t.ui.close(); }
});

test("Enter inserts a suggestion and a second Enter submits it", async () => {
  const t = terminal(true);
  try {
    const pending = t.ui.readLine();
    t.stdin.write("/sett\r\r");
    assert.equal(await pending, "/settings ");
  } finally { t.ui.close(); }
});

test("Escape dismisses suggestions while preserving the typed command", async () => {
  const t = terminal(true);
  try {
    const pending = t.ui.readLine();
    t.stdin.write("/help");
    t.stdin.emit("keypress", "\x1b", { name: "escape" });
    const before = t.raw().length;
    t.stdin.write("\r");
    assert.equal(await pending, "/help");
    assert.doesNotMatch(t.raw().slice(before), /Commands/);
  } finally { t.ui.close(); }
});

test("picker stays out of setup, secrets, approvals and piped input", async () => {
  for (const tty of [true, false]) {
    const t = terminal(tty);
    try {
      const setup = t.ui.ask("Endpoint");
      t.stdin.write("/settings\n");
      assert.equal(await setup, "/settings");
      const secret = t.ui.ask("Key", true);
      t.stdin.write("/private\n");
      assert.equal(await secret, "/private");
      const approval = t.ui.confirmTool({ name: "test", args: {} });
      t.stdin.write("/help\n");
      assert.equal(await approval, false);
      if (!tty) {
        const input = t.ui.readLine();
        t.stdin.write("/help\n");
        assert.equal(await input, "/help");
      }
      assert.doesNotMatch(t.text(), /Commands ·/);
    } finally { t.ui.close(); }
  }
});

test("picker redraws on resize, suppresses wrapping and cleans up on cancellation", async () => {
  const t = terminal(true, 48);
  try {
    const controller = new AbortController();
    const pending = t.ui.readLine(undefined, { signal: controller.signal });
    t.stdin.write("/res");
    assert.match(t.text(), /Commands/);
    t.stdout.columns = 20;
    let before = t.raw().length;
    t.stdout.emit("resize");
    assert.doesNotMatch(t.raw().slice(before), /Commands/);
    t.stdout.columns = 80;
    before = t.raw().length;
    t.stdout.emit("resize");
    assert.match(t.raw().slice(before), /Commands/);
    controller.abort();
    assert.equal(await pending, null);
    const next = t.ui.readLine();
    t.stdin.write("plain task\r");
    assert.equal(await next, "plain task");
  } finally { t.ui.close(); }
});

function latestFrame(raw) {
  const frame = raw.slice(raw.lastIndexOf("\x1b[?25l"));
  return [...frame.matchAll(/\x1b\[(\d+);1H\x1b\[2K([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g)]
    .map((match) => stripVTControlCharacters(match[2]));
}

test("fixed prompt stays below responses, picker, streaming and resize", async () => {
  const t = terminal(true, 80, 16);
  try {
    const pending = t.ui.readLine();
    t.stdin.write("draft");
    const entry = t.ui.message("EDITH", "");
    t.ui.append(entry, "# Result\n**Working** with `code`.\nPartial sentence");
    t.stdout.emit("resize");
    let frame = latestFrame(t.raw());
    assert.equal(frame.length, 16);
    assert.match(frame[15], /› draft/);
    assert.match(frame.slice(0, 14).join("\n"), /Result\nWorking with code/);
    assert.doesNotMatch(frame.join("\n"), /\*\*|# Result|`code`/);
    assert.match(frame.join("\n"), /Partial sentence/);
    t.stdin.write("\x15/sk");
    frame = latestFrame(t.raw());
    assert.match(frame[15], /› \/sk/);
    assert.ok(frame.slice(0, 14).some((line) => line.includes("Commands")));
    t.stdout.rows = 10;
    t.stdout.columns = 45;
    t.stdout.emit("resize");
    frame = latestFrame(t.raw());
    assert.equal(frame.length, 10);
    assert.match(frame[9], /› \/sk/);
    t.stdin.write("\t\r");
    assert.equal(await pending, "/skills ");
  } finally { t.ui.close(); }
  assert.ok(t.raw().endsWith("\x1b[0m\x1b[r\x1b[?25h\x1b[?1049l"));
});

test("fixed prompt conceals secrets and preserves long editable input", async () => {
  const t = terminal(true, 40, 12);
  try {
    const secret = t.ui.ask("API key", true);
    t.stdin.write("never-show-this-key\r");
    assert.equal(await secret, "never-show-this-key");
    assert.doesNotMatch(t.text(), /never-show-this-key/);
    const pending = t.ui.readLine();
    const long = "word ".repeat(40);
    t.stdin.write(long);
    assert.equal(latestFrame(t.raw()).length, 12);
    assert.match(t.raw(), /\x1b\[12;\d+H\x1b\[\?25h$/);
    t.stdin.write("\r");
    assert.equal(await pending, long);
  } finally { t.ui.close(); }
});

test("PageUp and PageDown browse responses without changing input", async () => {
  const t = terminal(true, 60, 10);
  try {
    t.ui.message("SYSTEM", Array.from({ length: 40 }, (_, i) => `Response ${i}`).join("\n"));
    const pending = t.ui.readLine();
    t.stdin.write("draft");
    assert.match(latestFrame(t.raw()).join("\n"), /Response 39/);
    t.stdin.write("\x1b[5~");
    assert.doesNotMatch(latestFrame(t.raw()).join("\n"), /Response 39/);
    assert.match(latestFrame(t.raw()).join("\n"), /Earlier responses/);
    t.stdin.write("\x1b[6~");
    assert.match(latestFrame(t.raw()).join("\n"), /Response 39/);
    t.stdin.write("\r");
    assert.equal(await pending, "draft");
  } finally { t.ui.close(); }
});

test("Markdown renders split tokens, preserves code and converts tables to lists", async () => {
  const { createMarkdownRenderer } = await import("../src/terminal-markdown.js");
  const { createColorizer } = await import("../src/ui-helpers.js");
  let result = "";
  const renderer = createMarkdownRenderer(createColorizer(null), (text) => { result += text; });
  const source = '# Heading\n**Bold** and `a_b` [docs](https://example.com)\n- Item\n```js\nconst x = "**literal**";\n```\n| Name | Value |\n| --- | --- |\n| Alpha | 42 |\nLast line';
  for (const char of source) renderer.write(char);
  renderer.flush();
  assert.match(result, /^Heading\nBold and a_b docs \(https:\/\/example.com\)/);
  assert.match(result, /• Item/);
  assert.match(result, /    const x = "\*\*literal\*\*";/);
  assert.match(result, /Name: Alpha\n  Value: 42/);
  assert.ok(result.endsWith("Last line"));
  assert.doesNotMatch(result, /```|\| ---/);
});

test("the AGENTS.md editor honors EDITOR arguments and a platform-appropriate fallback", () => {
  assert.deepEqual(editorCommand({ EDITOR: "code --wait" }, "linux"), { command: "code", args: ["--wait"] });
  assert.deepEqual(editorCommand({ EDITOR: '"C:\\Program Files\\Notepad++\\notepad++.exe" -multiInst' }, "win32"),
    { command: "C:\\Program Files\\Notepad++\\notepad++.exe", args: ["-multiInst"] });
  assert.deepEqual(editorCommand({ VISUAL: "nano" }, "linux"), { command: "nano", args: [] });
  assert.deepEqual(editorCommand({ EDITOR: "vim", VISUAL: "nano" }, "linux"), { command: "vim", args: [] });
  assert.deepEqual(editorCommand({}, "linux"), { command: "vi", args: [] });
  assert.deepEqual(editorCommand({ EDITOR: "  " }, "darwin"), { command: "vi", args: [] });
  assert.deepEqual(editorCommand({}, "win32"), { command: "notepad", args: [] });
});

test("a .cmd editor on Windows runs through cmd.exe with every word quoted", () => {
  const bin = mkdtempSync(join(tmpdir(), "edith editor "));
  try {
    writeFileSync(join(bin, "code.cmd"), "@echo edited> %2\r\n");
    const env = { PATH: bin, PATHEXT: ".exe;.cmd", ComSpec: "C:\\Windows\\system32\\cmd.exe" };
    const target = join(bin, "notes & more.md");
    const launch = editorSpawn("code", ["--wait", target], "win32", env);
    assert.equal(launch.file, env.ComSpec);
    assert.deepEqual(launch.args, ["/d", "/v:off", "/s", "/c", `""${join(bin, "code.cmd")}" "--wait" "${target}""`]);
    assert.equal(launch.options.windowsVerbatimArguments, true);
    assert.throws(() => editorSpawn("code", ["%PATH%.md"], "win32", env), /safely/, "a % word is refused, not expanded");
    assert.throws(() => editorSpawn("code", ['a" & calc & "'], "win32", env), /safely/);
    assert.deepEqual(editorSpawn("code", ["x.md"], "linux", env), { file: "code", args: ["x.md"], options: {} });
    assert.deepEqual(editorSpawn("notepad", ["x.md"], "win32", env), { file: "notepad", args: ["x.md"], options: {} }, "an .exe is started directly");
    if (process.platform === "win32") {
      const result = spawnSync(launch.file, launch.args, { ...launch.options, stdio: "ignore" });
      assert.equal(result.status, 0);
      assert.equal(readFileSync(target, "utf8").trim(), "edited", "the editor got the path with its & intact");
    }
  } finally { rmSync(bin, { recursive: true, force: true }); }
});

test("terminal replies and their live preview drop bare control characters", () => {
  let output = "";
  const previews = [];
  const renderer = createMarkdownRenderer(createColorizer(null), (text) => { output += text; }, (text) => previews.push(text));
  renderer.write("safe\rover\bwrite\x07\x7f\nnext\x07 line");
  assert.equal(output, "safeoverwrite\n");
  assert.equal(previews.at(-1), "next line");
  renderer.flush();
  assert.equal(output, "safeoverwrite\nnext line");
});

test("a bracketed multi-line paste is one submission in a terminal", async () => {
  const t = terminal(true);
  try {
    assert.match(t.raw(), /\x1b\[\?2004h/, "bracketed paste is enabled");
    const complete = t.ui.readLine();
    t.stdin.write("\x1b[200~first line\rsecond line\rthird line\r\x1b[201~");
    assert.equal(await complete, "first line\nsecond line\nthird line");
    const edited = t.ui.readLine();
    t.stdin.write("\x1b[200~alpha\rbeta\x1b[201~");
    t.stdin.write(" and more\r");
    assert.equal(await edited, "alpha\nbeta and more");
    const next = t.ui.readLine();
    t.stdin.write("typed\r");
    assert.equal(await next, "typed", "typing after a paste is unaffected");
  } finally { t.ui.close(); }
  assert.match(t.raw(), /\x1b\[\?2004l/, "bracketed paste is disabled on exit");
});

test("piped input keeps one submission per line", async () => {
  const t = terminal(false);
  try {
    t.stdin.write("one\ntwo\n");
    assert.equal(await t.ui.readLine(), "one");
    assert.equal(await t.ui.readLine(), "two");
    assert.doesNotMatch(t.raw(), /2004h/);
  } finally { t.ui.close(); }
});

test("a second Ctrl+C while stopping quits", () => {
  const t = terminal(true);
  try {
    const calls = [];
    t.ui.onCancel = (...args) => { calls.push(["cancel", ...args]); t.ui.setState("Stopping", true); };
    t.ui.onExit = () => calls.push(["exit"]);
    t.ui.setState("Working", true);
    t.stdin.write("\x03");
    assert.deepEqual(calls, [["cancel", true, "Ctrl+C"]]);
    t.stdin.write("\x03");
    assert.deepEqual(calls.at(-1), ["exit"]);
  } finally { t.ui.close(); }
});
