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
import { mkdtempSync, mkdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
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
  rmSync(fixture, { recursive: true, force: true });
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
// runtime: "claude" or "codex" for a sign-in runtime's requests, laid out by
// its model profile (the scripted model stands in for the runtime).
async function run(mode, runtime = "api") {
  writeFileSync(CONFIG_PATH, `MODEL_RUNTIME=${runtime}\nAPI_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=${mode}\n`);
  process.env.TOOL_MODE = mode;
  process.env.MODEL_RUNTIME = runtime;
  const replies = [
    call(mode, "call_read", "read_file", { path: BIG_FILE }),
    call(mode, "call_search", "search_files", { pattern: "Line 0400", path: "." }),
    final("The report lists 800 numbered lines of placeholder text; line 400 is in the middle."),
    final("The second half starts at line 400 and continues the same placeholder text."),
    calls(mode, [["call_skill", "use_skill", { name: "data-entry" }], ["call_group", "load_tools", { groups: ["batch"] }]]),
    final("I will enter the 800 lines as records, one batch row each, and read each one back."),
  ];
  const sent = [];
  const executeLlmCall = async (messages, _onText, _signal, options = {}) => {
    sent.push(normalized({ messages, tools: options.tools ?? null }));
    return replies[Math.min(sent.length - 1, replies.length - 1)];
  };
  // A desktop chat is offered mark_done (src/desktop/chats.js); the terminal is not.
  const chatDone = surface === "desktop" ? { chatDone: { offered: () => true } } : {};
  const agent = createAgent(mockUi(), { executeLlmCall, loadCustomTools: async () => [], processHooks: false, ...chatDone });
  await agent.start();
  await agent.submit(`Read ${BIG_FILE} and tell me what it covers.`);
  await agent.submit("What does the second half say?");
  await agent.submit("Now put each line of the report into the CRM's contact form as its own record.");
  agent.quit();
  if (sent.length !== REQUESTS.length) throw new Error(`${mode}: expected ${REQUESTS.length} requests, got ${sent.length}.`);
  return sent;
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
    .replace(/architecture: [a-z0-9_]+/g, "architecture: <arch>");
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

function measure(protocol, sent) {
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
    if (index === 0 && protocol === "native") {
      entry.per_tool = Object.fromEntries((request.tools ?? []).map((tool) => [tool.function.name, JSON.stringify(tool).length]));
    }
    return [REQUESTS[index], entry];
  }));
}

try {
  const native = await run("native");
  const bridge = await run("bridge");
  // A runtime's requests are built with its own profile (#789) and measured
  // in the runtime's own form (src/model-runtimes/common.js).
  const claude = await run("bridge", "claude");
  const codex = await run("bridge", "codex");
  const guided = await runWithGuidance();
  const result = { native: measure("native", native), bridge: measure("bridge", bridge),
    "runtime-claude": measure("runtime", claude), "runtime-codex": measure("runtime", codex) };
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
      sent.forEach((request, index) => writeFileSync(join(dump, `${surface}-${platform}-${name}-${REQUESTS[index]}.txt`), requestText(protocol, request)));
    }
  }
  process.stdout.write(JSON.stringify(result));
} finally {
  process.chdir(tmpdir());
  rmSync(fixture, { recursive: true, force: true });
}
