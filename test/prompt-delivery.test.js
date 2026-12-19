// What a task needs is sent once into the conversation (#789, #792): a
// loaded workflow after the use_skill result that loaded it, a loaded tool
// group's operations after whatever loaded it. Then the cached prefix stays
// the same from round to round, and the turn context stays small.
import test from "node:test";
import assert from "node:assert/strict";
import { readBuiltInSkills } from "../src/built-in-skills.js";
import { buildRequestMessages, toolResultMessage } from "../src/protocol.js";
import { TOOL_DEFINITIONS } from "../src/tool-definitions.js";
import { leanResults, shrinkToolResults } from "../src/context.js";
import { modelProfile, defaultProfile } from "../src/model-profiles.js";
import { runtimeInput, TURN_TAIL } from "../src/model-runtimes/common.js";
import { MAX_WORKFLOW_CHARS } from "../src/constants.js";

const skills = readBuiltInSkills();
const dataEntry = skills.find((skill) => skill.name === "data-entry");
const claude = modelProfile({ kind: "claude", model: "claude-sonnet" }, { toolMode: "bridge" });
const nativeApi = modelProfile({ kind: "api", apiUrl: "https://api.openai.com/v1", model: "gpt-4.1" }, { toolMode: "native" });

const textOf = (message) => typeof message.content === "string" ? message.content
  : (message.content ?? []).map((part) => part.text ?? "").join("");
const occurrences = (text, part) => text.split(part).length - 1;
const tailOf = (messages) => messages.at(-1).content.find((part) => part[TURN_TAIL]).text;

// A bridge call and its host result.
function bridgeRound(name, args, result) {
  return [
    { role: "assistant", content: `edith: ${name}(${JSON.stringify(args)})` },
    toolResultMessage({ name, args }, result, "bridge"),
  ];
}

const skillLoaded = (name) => ({ action: "skill_loaded", name, note: "Follow its instructions for the current task." });
const bigRead = (index) => ({ path: `rows-${index}.csv`, content: `row ${index}, value\n`.repeat(400) });

function request(history, { profile = claude, activeSkills = [], toolGroups = [], taskStart = 0, toolDefinitions = TOOL_DEFINITIONS,
  categories = {} } = {}) {
  return buildRequestMessages({ history, profile, skills, toolDefinitions, categories, taskStart,
    turnState: { now: new Date("2026-12-12T10:00:00Z"), activeSkills, toolGroups } });
}

test("pstack needs a named request even if an earlier model recorded the skill as active", () => {
  const skill = { name: "pstack-example", description: "Example workflow", content: "Only named invocations should get this text.",
    learned: { source: "https://raw.githubusercontent.com/cursor/plugins/main/pstack/skills/example/SKILL.md" } };
  const build = (...requests) => buildRequestMessages({
    history: requests.map(content => ({ role: "user", content })), profile: nativeApi, skills: [skill], toolDefinitions: TOOL_DEFINITIONS,
    taskStart: requests.length - 1, turnState: { activeSkills: [skill.name] },
  }).map(textOf).join("\n");
  assert.equal(build("Review this task").includes(skill.content), false);
  assert.equal(build("Use pstack-example").includes(skill.content), true);
  assert.equal(build("Use pstack-example", "Continue").includes(skill.content), true);
  assert.equal(build("Use pstack-example", "Start a separate task").includes(skill.content), false);
});

test("a workflow loaded with use_skill is sent once, after its result, and the turn context only names it", () => {
  const history = [
    { role: "user", content: "Copy the rows from contacts.csv into the CRM form." },
    ...bridgeRound("use_skill", { name: "data-entry" }, skillLoaded("data-entry")),
    ...bridgeRound("read_file", { path: "contacts.csv" }, { content: "name,email\nAda,ada@example.org\n" }),
  ];
  const messages = request(history, { activeSkills: ["data-entry"] });
  const all = messages.map(textOf).join("\n");
  assert.equal(occurrences(all, dataEntry.content), 1);
  const carrier = messages.find((message) => textOf(message).includes(dataEntry.content));
  assert.match(textOf(carrier), /Requested operation: use_skill[\s\S]*WORKFLOW data-entry \(loaded for the current task; follow it\)/);
  const tail = tailOf(messages);
  assert.match(tail, /ACTIVE WORKFLOWS: data-entry\. Follow them for the current task; their instructions are earlier/);
  assert.doesNotMatch(tail, /### Skill:/);
  assert.ok(tail.length <= 2_000, `turn context is ${tail.length} characters`);
  // The skill index in the system message lists the workflow by when to use it.
  assert.match(textOf(messages[0]), /- data-entry: Use to enter, import or copy records/);
});

test("the delivered workflow is never shortened within its task and repeats unchanged each round", () => {
  let history = [
    { role: "user", content: "Enter every row of the export into the form." },
    ...bridgeRound("use_skill", { name: "data-entry" }, skillLoaded("data-entry")),
  ];
  const build = (items) => {
    // As the request builder does: earlier results shortened, then the
    // budget squeeze on everything it may shrink.
    const lean = leanResults(items, 0, { oldResultChars: 200 }, () => true);
    const squeezed = shrinkToolResults(lean, 0, () => false, () => true) ?? lean;
    return request(squeezed, { activeSkills: ["data-entry"] });
  };
  let previous = null;
  for (let round = 0; round < 8; round++) {
    history = [...history, ...bridgeRound("read_file", { path: `rows-${round}.csv` }, bigRead(round))];
    const messages = build(history);
    const input = runtimeInput(messages);
    assert.equal(occurrences(input.text, dataEntry.content), 1, `round ${round}`);
    if (previous) {
      // The system prompt and the history up to the delivery are byte-identical.
      assert.equal(input.instructions, previous.instructions);
      const at = previous.text.indexOf(dataEntry.content) + dataEntry.content.length;
      assert.equal(input.text.slice(0, at), previous.text.slice(0, at), `round ${round}`);
    }
    previous = input;
  }
});

test("a workflow the user names goes with their message; a continuation keeps it; a new task does not", () => {
  const named = [{ role: "user", content: "Use the data entry workflow to add these rows to the form." }];
  const first = request(named);
  assert.match(textOf(first.at(-1)), /WORKFLOW data-entry/);
  const continued = [...named, { role: "assistant", content: "Added 20 rows." }, { role: "user", content: "Continue with the next batch." }];
  const next = request(continued, { taskStart: 2 });
  const all = next.map(textOf).join("\n");
  assert.equal(occurrences(all, dataEntry.content), 1);
  // Still where it was first sent, so the prefix before it did not change.
  assert.ok(textOf(next[1]).includes(dataEntry.content));
  assert.match(tailOf(next), /ACTIVE WORKFLOWS: data-entry/);
  const unrelated = [...named, { role: "assistant", content: "Added 20 rows." }, { role: "user", content: "What's the weather like in Lisbon?" }];
  const other = request(unrelated, { taskStart: 2 });
  assert.equal(occurrences(other.map(textOf).join("\n"), dataEntry.content), 0);
  assert.doesNotMatch(tailOf(other), /ACTIVE WORKFLOWS/);
});

test("a stray keyword loads nothing: the model chooses from the index", () => {
  for (const text of ["Debug this function in app.js", "Why is my laptop slow?", "Draft replies to unread email"]) {
    const messages = request([{ role: "user", content: text }]);
    assert.doesNotMatch(messages.map(textOf).join("\n"), /WORKFLOW [a-z-]+ \(loaded/, text);
  }
});

test("after compaction drops the use_skill result, the workflow goes with the task's first message once", () => {
  const history = [
    { role: "user", content: "[Earlier conversation summary]\nThe user asked for the rows to be entered." },
    { role: "user", content: "Enter the remaining rows." },
    ...bridgeRound("read_file", { path: "rows.csv" }, { content: "a,b\n" }),
  ];
  const messages = request(history, { activeSkills: ["data-entry"], taskStart: 1 });
  const all = messages.map(textOf).join("\n");
  assert.equal(occurrences(all, dataEntry.content), 1);
  assert.ok(textOf(messages.find((message) => textOf(message).includes("Enter the remaining rows."))).includes(dataEntry.content));
});

test("a native API request carries the workflow in history too, after its tool result", () => {
  const history = [
    { role: "user", content: "Copy the rows from contacts.csv into the CRM form." },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "use_skill", arguments: '{"name":"data-entry"}' } }] },
    toolResultMessage({ id: "c1", name: "use_skill", args: { name: "data-entry" } }, skillLoaded("data-entry"), "native"),
  ];
  const messages = request(history, { profile: nativeApi, activeSkills: ["data-entry"] });
  assert.equal(messages[0].role, "system");
  const tool = messages.find((message) => message.role === "tool");
  assert.match(tool.content, /WORKFLOW data-entry/);
  assert.equal(occurrences(messages.map(textOf).join("\n"), dataEntry.content), 1);
});

test("a self-contained bridge request (an API gateway) keeps the workflow in its turn context, within the budget", () => {
  const history = [{ role: "user", content: "Fix the import of rows from this CSV into the form" }];
  // The one loaded last comes first; the other does not fit beside it.
  const messages = request(history, { profile: defaultProfile("bridge"), activeSkills: ["troubleshooting", "data-entry"], taskStart: -1 });
  const last = textOf(messages.at(-1));
  assert.match(last, /ACTIVE WORKFLOWS \(follow these for the current task\)\n### Skill: data-entry/);
  assert.match(last, /\[Workflow troubleshooting omitted to stay within the workflow budget/);
  const turnContext = last.slice(last.lastIndexOf("ORION TURN CONTEXT"));
  const workflowText = turnContext.split(/\n(?=### Skill: |\[Workflow )/).filter((part) => part.startsWith("### Skill: "))
    .reduce((sum, part) => sum + part.length, 0);
  assert.ok(workflowText <= MAX_WORKFLOW_CHARS);
  // A personal workflow that could never fit is read once from its file.
  const long = { name: "month-end", content: "# Month end\n\nClose the month.\n\n" + "Step. ".repeat(2_000), path: "/home/u/.orion/skills/month-end.md" };
  const personal = buildRequestMessages({ history: [{ role: "user", content: "Use month-end now" }], profile: defaultProfile("bridge"),
    skills: [...skills, long], toolDefinitions: TOOL_DEFINITIONS, turnState: {} });
  assert.match(textOf(personal.at(-1)), /\[Workflow month-end is too long to include in every step; read it once from \/home\/u\/\.orion\/skills\/month-end\.md with read_file/);
});

test("in the history path, a personal workflow too long to carry is read once from its file", () => {
  const long = { name: "month-end", content: "# Month end\n\nClose the month.\n\n" + "Step. ".repeat(2_000), path: "/home/u/.orion/skills/month-end.md" };
  const messages = buildRequestMessages({ history: [{ role: "user", content: "Use month-end now" }], profile: claude,
    skills: [...skills, long], toolDefinitions: TOOL_DEFINITIONS, turnState: {} });
  const all = messages.map(textOf).join("\n");
  assert.match(all, /\[Workflow month-end is too long to include; read it once from \/home\/u\/\.orion\/skills\/month-end\.md with read_file/);
  assert.doesNotMatch(all, /Step\. Step\. Step\./);
});

test("the runtime's system prompt is the same across a tool-group load and a change in turn-specific restrictions", () => {
  const ask = { "Tool approval": "required", "Approval mode": "ASK MODE." };
  const auto = { "Tool approval": "autonomous (no host confirmation)", "Approval mode": "AUTO MODE." };
  const start = [{ role: "user", content: "Import the rows of export.csv as a batch." }];
  const before = runtimeInput(request(start, { categories: ask }));
  const loaded = [...start, ...bridgeRound("load_tools", { groups: ["batch"] }, {
    action: "tools_loaded", loaded: [{ id: "batch", title: "CSV batch ledger", tools: ["batch_begin"] }], note: "Loaded." })];
  const afterMessages = request(loaded, { categories: auto, toolGroups: ["batch"] });
  const after = runtimeInput(afterMessages);
  assert.equal(after.instructions, before.instructions);
  assert.match(after.instructions, /its tools and their arguments come with the result, for use from your next step/);
  // The group's operations follow the load_tools result, once.
  const carrier = textOf(afterMessages.find((message) => /Requested operation: load_tools/.test(textOf(message))));
  assert.match(carrier, /TOOL GROUP batch \(CSV batch ledger\), loaded for this conversation\. Its operations:\n\nbatch_begin \[/);
  assert.equal(occurrences(after.text, "TOOL GROUP batch"), 1);
  const tail = tailOf(afterMessages);
  assert.match(tail, /AUTO MODE/);
  assert.doesNotMatch(tail, /propose_plan|PLAN MODE/);
  assert.doesNotMatch(after.instructions, /propose_plan/);
});

test("a group a call loaded, or the user's message brought in, is sent after that message", () => {
  const auto = [
    { role: "user", content: "Start a batch from export.csv." },
    ...bridgeRound("batch_begin", { path: "export.csv" }, { tool_group_loaded: "batch (its tools stay available in this conversation)", batch: "b1" }),
  ];
  const fromCall = request(auto, { toolGroups: ["batch"] });
  assert.match(textOf(fromCall.find((message) => /Requested operation: batch_begin/.test(textOf(message)))), /TOOL GROUP batch/);
  const cued = [{ role: "user", content: "Start a batch from export.csv.", tool_groups: ["batch"] }];
  const fromCue = request(cued, { toolGroups: ["batch"] });
  assert.match(textOf(fromCue.find((message) => message.role === "user")), /Start a batch[\s\S]*TOOL GROUP batch/);
  // With nothing left that loaded it (compaction), it goes with the first message.
  const compacted = request([{ role: "user", content: "Continue the batch." }], { toolGroups: ["batch"] });
  assert.match(textOf(compacted.find((message) => message.role === "user")), /TOOL GROUP batch/);
});

test("the native API profiles send Orion's instructions as a system message, or a developer one for reasoning models (#791)", () => {
  const history = [{ role: "user", content: "Hello" }];
  const system = request(history, { profile: nativeApi });
  assert.equal(system[0].role, "system");
  assert.match(system[0].content, /^ORION LOCAL CLIENT CONTEXT\nYou are Orion, a general-purpose AI agent/);
  const reasoning = modelProfile({ kind: "api", apiUrl: "https://api.openai.com/v1", model: "o3" }, { toolMode: "native" });
  assert.equal(request(history, { profile: reasoning })[0].role, "developer");
  // A provider that refuses both gets them as user text first, the 6.4 layout.
  const refusing = modelProfile({ kind: "api", apiUrl: "http://127.0.0.1:8080/v1", model: "local", instructionRole: "user" }, { toolMode: "native" });
  const user = request(history, { profile: refusing });
  assert.equal(user.length, 1);
  assert.equal(user[0].role, "user");
  assert.match(user[0].content, /^ORION LOCAL CLIENT CONTEXT\nYou are Orion[\s\S]*Hello/);
});

test("a subagent's instructions say whose task it is doing", () => {
  const messages = buildRequestMessages({ history: [{ role: "user", content: "Find the file." }], profile: claude, subagent: true, turnState: {} });
  assert.match(textOf(messages[0]), /^ORION LOCAL CLIENT CONTEXT\nYou are an Orion subagent: Orion, a general-purpose AI agent/);
});
