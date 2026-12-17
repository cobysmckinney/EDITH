// One surface of the request budget (#783), in a process of its own:
//   node test/fixtures/request-budget-run.js <terminal|desktop> [win32|linux]
// Starts the real agent in a throwaway HOME and workspace with a scripted
// model (no network), runs the scenario in native and bridge mode, and
// prints the requests it sent, measured, as JSON on stdout. The optional
// platform stands in for this one (process.platform) so either family's
// numbers can be produced on any machine; the desktop surface stands in for
// Electron's main process (process.versions.electron and process.type) the
// same way, and the terminal is never it, even when this runs on Electron as
// Node (CI on Windows). Both must be set before
// Wingman's modules load, so everything below imports them dynamically.
import { mkdtempSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { removeTreeSync } from "../../src/core/remove-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [surface = "terminal", platform = process.platform] = process.argv.slice(2);
if (!["terminal", "desktop"].includes(surface)) throw new Error(`Unknown surface ${surface}.`);
if (platform !== process.platform) Object.defineProperty(process, "platform", { value: platform });
if (surface === "desktop") {
  Object.defineProperty(process, "versions", { value: { ...process.versions, electron: "44.4.5" } });
  Object.defineProperty(process, "type", { value: "browser", configurable: true });
}

// The 40,000-character file the scenario reads.
const BIG_FILE = "report.txt";
// The file's absolute path is in its read result, and turn 2 sends that
// result shortened by cutting its raw text at a fixed length, so a shorter
// temporary folder would keep more of the file. The workspace's name is
// padded so the path, as JSON, has the same length on every machine and in
// either family (separators differ: "\\" is two characters in JSON, "/"
// one).
const PATH_CHARS = 240;
const fixture = realpathSync.native(mkdtempSync(join(tmpdir(), "wingman-budget-")));
const home = join(fixture, "home");
const padding = PATH_CHARS - JSON.stringify(join(fixture, "w", BIG_FILE)).length;
if (padding < 0) {
  removeTreeSync(fixture);
  throw new Error(`The temporary folder ${fixture} is too long for the request budget scenario.`);
}
const workspace = join(fixture, `w${"_".repeat(padding)}`);
mkdirSync(home);
mkdirSync(workspace);
// Only what the scenario needs: no saved settings, keys, AGENTS.md or
// memories. PowerShell 7 is never found, so every Windows machine measures
// the same shell text (Windows PowerShell 5.1's). Both are read when
// constants.js loads, so they are set first.
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
  XDG_DATA_HOME: join(home, ".local", "share"),
  ProgramFiles: join(fixture, "no-program-files"), ProgramW6432: join(fixture, "no-program-files"), TZ: "UTC",
});
// Settings and provider keys from the developer's own environment.
const { SETTINGS } = await import("../../src/settings-registry.js");
const settingNames = new Set(SETTINGS.flatMap((entry) => [entry.key, ...[].concat(entry.env ?? [])].filter(Boolean)));
for (const key of Object.keys(process.env)) {
  if (settingNames.has(key) || /^(?:EDITH_|WINGMAN_|OPENAI_|ANTHROPIC_|CLAUDE|CODEX_|BRAVE_|TAVILY_|SEARXNG_)/i.test(key)) delete process.env[key];
}
Object.assign(process.env, { API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", EDITH_LOG: "0" });
process.chdir(workspace);

writeFileSync(join(workspace, BIG_FILE), Array.from({ length: 800 }, (_, line) => `Line ${String(line).padStart(4, "0")}: ${"lorem ipsum ".repeat(3)}dolor`.padEnd(49, ".")).join("\n") + "\n");

const { CONFIG_DIR, CONFIG_PATH } = await import("../../src/constants.js");
const { createAgent } = await import("../../src/agent.js");
const { finishReply } = await import("../../src/api.js");
const { runtimeInput } = await import("../../src/model-runtimes/common.js");
const { toolResultCalls } = await import("../../src/context.js");
const { clearWebFetchCache } = await import("../../src/web.js");
const { setBrowserHost } = await import("../../src/browser/host.js");
const { browserObservation } = await import("../../src/features/browser.js");
const { installFixtureWeb } = await import("../../eval/lib/fixture-web.js");
mkdirSync(CONFIG_DIR, { recursive: true });

function mockUi() {
  const ui = { viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "reset"]) ui[name] = () => {};
  ui.message = () => ({});
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.confirmTool = async () => true;
  return ui;
}

const final = (text) => finishReply({ role: "assistant", content: text }, "stop");
// One reply with several calls ([id, name, args] each), run as one batch.
function calls(mode, entries) {
  if (mode === "bridge") return final(entries.map(([, name, args]) => `wingman: ${name}(${JSON.stringify(args)})`).join("\n"));
  return finishReply({ role: "assistant", content: null, tool_calls: entries.map(([id, name, args]) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } })) }, "tool_calls");
}
const call = (mode, id, name, args) => calls(mode, [[id, name, args]]);

// Turn 1: read the file (round 1), search it (round 2, after the 40k
// result), answer (round 3). Turn 2: a follow-up answered at once. Turn 3:
// a new task; the model loads a workflow and a tool group together (round
// 1), then answers (round 2) with both sent into the conversation (#789,
// #792).
const REQUESTS = ["turn1_round1", "turn1_round2", "turn1_round3", "turn2_round1", "turn3_round1", "turn3_round2"];
// The requests a scripted conversation sends: each prompt is submitted in
// turn, and the model's replies come from `replies` in order.
// runtime: "claude" or "codex" for a sign-in runtime's requests, laid out by
// its model profile (the scripted model stands in for the runtime).
async function converse(mode, runtime, replies, prompts, names) {
  writeFileSync(CONFIG_PATH, `MODEL_RUNTIME=${runtime}\nAPI_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=${mode}\n`);
  process.env.TOOL_MODE = mode;
  process.env.MODEL_RUNTIME = runtime;
  const sent = [];
  const executeLlmCall = async (messages, _onText, _signal, options = {}) => {
    // A task of five tool calls or more is reviewed for what to learn from it
    // afterwards (src/learning/): a request of its own, not the task's.
    if (contentText(messages.at(-1) ?? {}).startsWith("WINGMAN LEARNING REVIEW")) return final("{\"action\":\"none\"}");
    sent.push(normalized({ messages, tools: options.tools ?? null }));
    return replies[Math.min(sent.length - 1, replies.length - 1)];
  };
  // A desktop chat is offered mark_done (src/desktop/chats.js); the terminal is not.
  const chatDone = surface === "desktop" ? { chatDone: { offered: () => true } } : {};
  const agent = createAgent(mockUi(), { executeLlmCall, loadCustomTools: async () => [], processHooks: false, ...chatDone });
  await agent.start();
  for (const prompt of prompts) await agent.submit(prompt);
  agent.quit();
  if (sent.length !== names.length) throw new Error(`${mode}: expected ${names.length} requests, got ${sent.length}.`);
  return sent;
}

async function run(mode, runtime = "api") {
  const replies = [
    call(mode, "call_read", "read_file", { path: BIG_FILE }),
    call(mode, "call_search", "search_files", { pattern: "Line 0400", path: "." }),
    final("The report lists 800 numbered lines of placeholder text; line 400 is in the middle."),
    final("The second half starts at line 400 and continues the same placeholder text."),
    calls(mode, [["call_skill", "use_skill", { name: "data-entry" }], ["call_group", "load_tools", { groups: ["batch"] }]]),
    final("I will enter the 800 lines as records, one batch row each, and read each one back."),
  ];
  return converse(mode, runtime, replies, [`Read ${BIG_FILE} and tell me what it covers.`, "What does the second half say?",
    "Now put each line of the report into the CRM's contact form as its own record."], REQUESTS);
}

// Research (#793): a long public page (eval/web, the eval's own internet,
// installed in this process only) fetched whole, then searched with a
// query, then the answer. Round 2 carries the page as a saved result's
// preview, round 3 the matching passages.
const HANDBOOK = "https://www.riverside-council.example/handbook";
const RESEARCH_REQUESTS = ["research_round1", "research_round2", "research_round3"];
async function runResearch(mode, runtime = "api") {
  clearWebFetchCache();
  const replies = [
    call(mode, "call_page", "web_fetch", { url: HANDBOOK, max_chars: 40_000 }),
    call(mode, "call_query", "web_fetch", { url: HANDBOOK, query: "garden waste permit cost collection" }),
    final("A garden waste permit costs 46 EUR a year, and garden waste bins are emptied every second Thursday from March to November (handbook, section 19A)."),
  ];
  return converse(mode, runtime, replies, [`How much does a garden waste permit cost in Riverside, and how often are the bins emptied? The council's handbook has it: ${HANDBOOK}`],
    RESEARCH_REQUESTS);
}

// A browser task (#795, desktop only: the browser is the desktop's): ten
// rounds on a form in tab t1, with a help page read in tab t2. Each look at
// t1 (a snapshot, or an action with snapshot: true) supersedes the one
// before. A stand-in host answers like Wingman's browser, with outlines of
// 150 controls.
const BROWSER_REQUESTS = Array.from({ length: 11 }, (_, index) => `browser_round${index + 1}`);
const FORM = "https://www.riverside-council.example/volunteer";
function stubBrowser() {
  let looks = 0;
  const outline = (tab) => {
    looks++;
    return Array.from({ length: 150 }, (_, index) => `- ${["link", "button", "textbox", "checkbox", "heading"][index % 5]} "${tab} control ${index + 1}, view ${looks}" [ref=e${index + 1}]`).join("\n");
  };
  const help = Array.from({ length: 40 }, (_, index) => `Volunteer day question ${index + 1}: answered in the council's volunteer guide, section ${index + 1}.`).join("\n");
  setBrowserHost({ run: async (operation, args) => {
    const tab = args.tab ?? (String(args.url).endsWith("/help") ? "t2" : "t1");
    const where = { ok: true, tab, url: tab === "t2" ? `${FORM}/help` : FORM, title: tab === "t2" ? "Volunteer day help" : "Volunteer day sign-up" };
    if (operation === "snapshot") return { ...where, items: 150, total_items: 150, content: outline(tab) };
    if (operation === "read") return { ...where, content: help };
    const done = operation === "fill" ? { ...where, filled: args.fields.length } : where;
    return args.snapshot === true ? { ...done, page: { items: 150, total_items: 150, content: outline(tab) } } : done;
  } });
}
async function runBrowser(mode, runtime = "api") {
  stubBrowser();
  const act = (id, args) => call(mode, id, "browser", args);
  const replies = [
    act("call_b1", { operation: "open", url: FORM }),
    act("call_b2", { operation: "snapshot", tab: "t1" }),
    act("call_b3", { operation: "fill", tab: "t1", fields: [{ ref: "e3", text: "Alex Doe" }, { ref: "e8", text: "alex@example.com" }], snapshot: true }),
    act("call_b4", { operation: "click", tab: "t1", ref: "e13", snapshot: true }),
    act("call_b5", { operation: "open", url: `${FORM}/help` }),
    act("call_b6", { operation: "read", tab: "t2" }),
    act("call_b7", { operation: "select", tab: "t1", ref: "e18", options: ["Saturday morning"], snapshot: true }),
    act("call_b8", { operation: "click", tab: "t1", ref: "e23", snapshot: true }),
    act("call_b9", { operation: "snapshot", tab: "t1" }),
    act("call_b10", { operation: "click", tab: "t1", ref: "e28", snapshot: true }),
    final("You are signed up for the volunteer day on Saturday morning; the confirmation is on the page in the Browser panel."),
  ];
  try {
    return await converse(mode, runtime, replies, ["Use the browser to sign me up for the council's volunteer day on Saturday morning, " +
      `as Alex Doe, alex@example.com: ${FORM}`], BROWSER_REQUESTS);
  } finally { setBrowserHost(null); }
}

// A 50,000-character AGENTS.md in the workspace (#799): one native request,
// whose guidance must stay within MAX_AGENTS_TOTAL_CHARS. Fifty sections of
// a heading and a paragraph each, so the shortened file lists the rest by
// heading.
const LONG_GUIDANCE = Array.from({ length: 50 }, (_, index) =>
  `## Rule ${String(index + 1).padStart(2, "0")}\n${"Keep this project's conventions in mind. ".repeat(24).trim()}\n`).join("\n").padEnd(50_000, ".");
async function runWithGuidance() {
  writeFileSync(CONFIG_PATH, "MODEL_RUNTIME=api\nAPI_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n");
  process.env.TOOL_MODE = "native";
  process.env.MODEL_RUNTIME = "api";
  const guidancePath = join(workspace, "AGENTS.md");
  writeFileSync(guidancePath, LONG_GUIDANCE);
  const sent = [];
  const executeLlmCall = async (messages, _onText, _signal, options = {}) => {
    sent.push(normalized({ messages, tools: options.tools ?? null }));
    return final("The report has 800 lines.");
  };
  const chatDone = surface === "desktop" ? { chatDone: { offered: () => true } } : {};
  const agent = createAgent(mockUi(), { executeLlmCall, loadCustomTools: async () => [], processHooks: false, ...chatDone });
  try {
    await agent.start();
    await agent.submit(`Read ${BIG_FILE} and tell me what it covers.`);
  } finally {
    agent.quit();
    unlinkSync(guidancePath);
  }
  return sent;
}

// Text that differs from run to run or machine to machine, replaced in every
// string of a request before it is measured, so the numbers are the same
// everywhere: the fixture's folders (with either separator), the clock, the
// architecture.
const FOLDERS = [[workspace, "<workspace>"], [home, "<home>"], [fixture, "<fixture>"]]
  .flatMap(([path, name]) => {
    const real = (() => { try { return realpathSync.native(path); } catch { return path; } })();
    return [...new Set([path, real])].flatMap((variant) => [[variant, name], [JSON.stringify(variant).slice(1, -1), name]]);
  });
function normalize(text) {
  let result = text;
  for (const [path, name] of FOLDERS) result = result.split(path).join(name);
  return result
    .replace(/<(?:workspace|home|fixture)>(?:(?:\\\\|\\|\/)[\w.~-]+)*/g, (match) => match.replace(/\\\\|\\/g, "/"))
    .replace(/Current local time: [^\n"\\]*/g, "Current local time: <time>")
    .replace(/sent (?:[A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, )?\d{1,2}:\d{2}(?:\s?[AP]M)?/g, "sent <time>")
    .replace(/architecture: [a-z0-9_]+/g, "architecture: <arch>")
    // A fetch's timing, and a saved result's conversation and file name.
    .replace(/("duration_ms":)\d+/g, "$10")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, "<iso time>")
    .replace(/(tool-results\/)[\w.~-]+\/[\w.~-]+\.txt/g, "$1<conversation>/<result>.txt");
}

// A request with every string normalized.
function normalized(value) {
  if (typeof value === "string") return normalize(value);
  if (Array.isArray(value)) return value.map(normalized);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, normalized(entry)]));
  return value;
}

// What each protocol sends: native the tool schemas and messages, bridge the
// messages, a runtime (Claude Code, Codex) its instructions and transcript.
function requestText(protocol, { messages, tools }) {
  if (protocol === "native") return JSON.stringify(tools ?? []) + JSON.stringify(messages);
  if (protocol === "bridge") return JSON.stringify(messages);
  const input = runtimeInput(messages);
  return input.instructions + input.text;
}

const contentText = (message) => typeof message.content === "string" ? message.content
  : (message.content ?? []).map((part) => part.text ?? "").join("");

// The turn context (time, plan, workflows, notes): everything from its
// header to the end of its block.
function tailChars(messages) {
  const text = contentText(messages.at(-1));
  const start = text.lastIndexOf("WINGMAN TURN CONTEXT");
  if (start < 0) return 0;
  const end = text.indexOf("\n\nCURRENT USER REQUEST", start);
  return (end < 0 ? text.length : end) - start;
}

// The client context (identity, tool catalog, skills, guidance): from its
// header to the first message of the conversation, marked [User message].
function contextChars(messages) {
  for (const message of messages) {
    const text = contentText(message);
    const start = text.indexOf("WINGMAN LOCAL CLIENT CONTEXT");
    if (start < 0) continue;
    const end = text.indexOf("[User message", start);
    // The header itself, not the client context's mention of it.
    const turn = text.indexOf("WINGMAN TURN CONTEXT (", start);
    const stops = [end, turn].filter((index) => index > start);
    return (stops.length ? Math.min(...stops) : text.length) - start;
  }
  return 0;
}

function sharedPrefix(a, b) {
  let index = 0;
  while (index < a.length && index < b.length && a.charCodeAt(index) === b.charCodeAt(index)) index++;
  return index;
}

// Volatile text must come after the conversation: the time, the plan, the
// active workflows, the approval mode. Returns the ones found earlier.
const VOLATILE = { time: "Current local time:", plan: "PLAN (keep it current", workflows: "ACTIVE WORKFLOWS",
  approval_mode: "APPROVAL MODE" };
function volatileBeforeConversation(protocol, request) {
  const text = requestText(protocol, request);
  const firstUser = text.indexOf("[User message");
  return Object.entries(VOLATILE).filter(([, marker]) => {
    const at = text.indexOf(marker);
    return at >= 0 && firstUser >= 0 && at < firstUser;
  }).map(([name]) => name);
}

// The browser results a request carries: the full looks, by what they
// look at, and how many are stubs (#795). Native results pair with their
// calls by id; in the text protocols each names its call ("Requested
// operation"), the latest one inside the step's own message.
function browserLooks(messages) {
  const found = [];
  for (const [index, { name, rawArgs }] of toolResultCalls(messages)) {
    if (messages[index].role === "tool" && name === "browser") found.push([rawArgs, messages[index].content]);
  }
  for (const message of messages) {
    if (message.role === "tool") continue;
    // A message in parts (the step's own) has each part on its own lines.
    const parts = Array.isArray(message.content) ? message.content.map((part) => part.text ?? "").join("\n") : String(message.content ?? "");
    for (const [, args, result] of parts.matchAll(/\nRequested operation: browser\nArguments: ([^\n]*)\nResult: ([^\n]*)/g)) found.push([args, result]);
  }
  const full = {};
  let stubbed = 0;
  for (const [rawArgs, line] of found) {
    if (line.includes("\"superseded\":\"Superseded")) { stubbed++; continue; }
    let result, args;
    try { result = JSON.parse(line); args = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs; } catch { continue; }
    const key = browserObservation(args ?? {}, result);
    if (key) full[key] = (full[key] ?? 0) + 1;
  }
  return { full_looks: full, stubbed_looks: stubbed };
}

function measure(protocol, sent, names = REQUESTS) {
  let previous = "";
  return Object.fromEntries(sent.map((request, index) => {
    const text = requestText(protocol, request);
    const shared = previous ? sharedPrefix(previous, text) : 0;
    previous = text;
    const entry = {
      chars: text.length,
      ...(protocol === "native" ? { tools: JSON.stringify(request.tools ?? []).length } : {}),
      context: contextChars(request.messages),
      tail: tailChars(request.messages),
      shared_prefix: shared,
      volatile_before_conversation: volatileBeforeConversation(protocol, request),
    };
    if (names === BROWSER_REQUESTS) Object.assign(entry, browserLooks(request.messages));
    if (index === 0 && protocol === "native" && names === REQUESTS) {
      entry.per_tool = Object.fromEntries((request.tools ?? []).map((tool) => [tool.function.name, JSON.stringify(tool).length]));
    }
    return [names[index], entry];
  }));
}

try {
  const native = await run("native");
  const bridge = await run("bridge");
  // A runtime's requests are built with its own profile (#789) and measured
  // in the runtime's own form (src/model-runtimes/common.js).
  const claude = await run("bridge", "claude");
  const codex = await run("bridge", "codex");
  const runs = { native: ["native", "api"], bridge: ["bridge", "api"], "runtime-claude": ["bridge", "claude"], "runtime-codex": ["bridge", "codex"] };
  // The research and browser scenarios, each in a conversation of its own.
  installFixtureWeb();
  const scenarios = [[RESEARCH_REQUESTS, runResearch], ...(surface === "desktop" ? [[BROWSER_REQUESTS, runBrowser]] : [])];
  const extra = {};
  for (const [name, [mode, runtime]] of Object.entries(runs)) {
    extra[name] = [];
    for (const [names, runScenario] of scenarios) extra[name].push([names, await runScenario(mode, runtime)]);
  }
  const measured = (name, protocol, sent) => Object.assign(measure(protocol, sent),
    ...extra[name].map(([names, requests]) => measure(protocol, requests, names)));
  const result = { native: measured("native", "native", native), bridge: measured("bridge", "bridge", bridge),
    "runtime-claude": measured("runtime-claude", "runtime", claude), "runtime-codex": measured("runtime-codex", "runtime", codex) };
  const guided = await runWithGuidance();
  // guidance: what the AGENTS.md adds to the client context of the same first request.
  const first = measure("native", guided).turn1_round1;
  result["native-agents-50k"] = { turn1_round1: { chars: first.chars, context: first.context, tail: first.tail,
    guidance: first.context - result.native.turn1_round1.context, volatile_before_conversation: first.volatile_before_conversation } };
  // REQUEST_BUDGET_DUMP=<folder>: also write each request as measured, to
  // see what a snapshot difference is made of.
  const dump = process.argv[4] || "";
  if (dump) {
    mkdirSync(dump, { recursive: true });
    for (const [name, sent] of [["native", native], ["bridge", bridge], ["runtime-claude", claude], ["runtime-codex", codex]]) {
      const protocol = name.startsWith("runtime") ? "runtime" : name;
      const all = [[REQUESTS, sent], ...extra[name]];
      for (const [names, requests] of all) requests.forEach((request, index) => writeFileSync(join(dump, `${surface}-${platform}-${name}-${names[index]}.txt`), requestText(protocol, request)));
    }
  }
  process.stdout.write(JSON.stringify(result));
} finally {
  process.chdir(tmpdir());
  removeTreeSync(fixture, { maxRetries: 5 });
}
