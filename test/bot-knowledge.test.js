import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { agentFixture, baseConfig, removeTree, spyOnFs } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";

const fixture = agentFixture("bot-knowledge");
const { CONFIG_DIR, CONFIG_PATH, BOTS_DIR, MEMORY_DIR, SKILLS_DIR } = await import("../src/constants.js");
const { botKnowledge, withBotKnowledge, knowledgeRoot, knowledgeFolders, knowledgeFile } = await import("../src/bot-knowledge.js");
const bots = await import("../src/bots.js");
const { addJob, removeJob } = await import("../src/schedule.js");
const { runJobHere } = await import("../src/scheduler.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { saveMemory, readMemory, listMemories, deleteMemoryAsync, memoryRevision } = await import("../src/memory.js");
const { saveSession, saveRecovery, listSessions, loadSession, makeSessionId } = await import("../src/sessions.js");
const { searchSessions, readSessionExcerpt } = await import("../src/learning/session-index.js");
const { readUserSkills, readBuiltInSkills } = await import("../src/extensions.js");
const { recordSkillUse, saveSkillText, readSkillFile } = await import("../src/learning/skill-store.js");
const { queueSuggestion, takeReflectionSlot, markCurated, lastCurated } = await import("../src/learning/state.js");
const { createLearner } = await import("../src/learning/learner.js");
const { learnedNotice } = await import("../src/desktop/ui.js");
const { forBot, memoriesView, relatedMemories, skillsView, desktopFolder, saveMemoryFromDesktop, undoLearnedMemoryFromDesktop } =
  await import("../src/desktop/data.js");
const learning = await import("../src/desktop/learning-data.js");
const { isPrivateConfigFile } = await import("../src/paths.js");

beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, baseConfig + "LEARNING=off\n");
});

const bot = name => bots.createBot({ name, mission: "Track the daily digest." });
const task = profile => addJob({ name: "Digest", botId: profile.id, schedule: "every 2h", prompt: "Review the daily digest." });
const memory = (content, name = "digest") => ({ name, description: "Daily digest " + content, content, type: "fact" });
const skill = (body, mode = "create") => saveSkillText({ name: "daily-digest", description: "Summarize the daily digest.", body, mode });
const transcript = content => ({ messages: [{ role: "user", content }, { role: "assistant", content: "Done." }] });
const call = (name, args) => finishReply({ role: "assistant", content: null, tool_calls: [{ id: "tool1", type: "function",
  function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
const done = () => finishReply({ role: "assistant", content: "Done." }, "stop");

test("parallel related-memory searches only return the selected bot's records", async () => {
  const a = bot("Research"), b = bot("Writing");
  const query = "When is the garbage collected?";
  const note = { name: "weekly", description: "Trash pickup", content: "Waste removal happens every Wednesday." };
  const saved = withBotKnowledge(a.id, () => saveMemory(note));
  withBotKnowledge(b.id, () => saveMemory(memory("Invoices are due on Fridays.", "weekly")));
  const search = forBot(relatedMemories);
  const results = await Promise.all([search(a.id, query), search(b.id, query), search(null, query)]);
  assert.deepEqual(results, [[{ name: "weekly", revision: memoryRevision(saved) }], [], []]);
});

test("existing files stay with Orion and simultaneous desktop saves never depend on the active tab", async () => {
  const a = bot("Research"), b = bot("Writing");
  assert.equal(saveMemory(memory("original")).path, join(MEMORY_DIR, "digest.md"));
  skill("Use the original procedure.");
  assert.equal(readSkillFile("daily-digest").path, join(SKILLS_DIR, "daily-digest.md"));
  const save = forBot(saveMemoryFromDesktop), read = forBot(memoriesView);
  await Promise.all([a, b].map(async profile => {
    assert.deepEqual(read(profile.id), []);
    assert.deepEqual(forBot(readUserSkills)(profile.id), []);
    const saved = await save(profile.id, { ...memory(profile.name), create: true });
    assert.equal(saved[0].content, profile.name);
    assert.equal(desktopFolder("memory", profile.id), join(BOTS_DIR, profile.id, "memory"));
  }));
  assert.equal(botKnowledge().id, null);
  assert.equal(read(null)[0].content, "original");
  assert.equal(read(a.id)[0].content, "Research");
  assert.equal(read(b.id)[0].content, "Writing");
  await assert.rejects(save(b.id, { ...memory("late edit"), revision: read(a.id)[0].revision }), /changed elsewhere/);
  for (const invalid of [undefined, "../", "", "main", false, "f0000000", task(a).id]) {
    assert.throws(() => read(invalid), /bot is unavailable/);
  }
  assert.throws(() => desktopFolder("tools", a.id), /Unknown folder/);
  assert.throws(() => knowledgeRoot("../"), /Invalid bot id/);
});

test("versions, archives, built-in usage, curation and suggestions belong to the same bot", () => {
  const a = bot("Research"), b = bot("Writing");
  const builtin = readBuiltInSkills()[0].name;
  forBot(skill)(a.id, "Use A.");
  forBot(skill)(b.id, "Use B.");
  forBot(skill)(a.id, "Use revised A.", "update");
  assert.deepEqual(forBot(learning.historyView)(a.id, "daily-digest").map(row => row.text.trim()), ["Use revised A.", "Use A."]);
  assert.deepEqual(forBot(learning.historyView)(b.id, "daily-digest").map(row => row.text.trim()), ["Use B."]);
  forBot(learning.undoFromDesktop)(a.id, "daily-digest", 2);
  forBot(learning.archiveFromDesktop)(a.id, "daily-digest");
  assert.equal(forBot(learning.learningView)(a.id).archived[0].name, "daily-digest");
  assert.deepEqual(forBot(learning.learningView)(b.id).archived, []);
  forBot(learning.unarchiveFromDesktop)(a.id, "daily-digest");
  assert.equal(forBot(readUserSkills)(a.id)[0].content.trim(), "Use A.");
  assert.equal(forBot(readUserSkills)(b.id)[0].content.trim(), "Use B.");
  const suggestion = withBotKnowledge(a.id, () => {
    recordSkillUse(builtin, true);
    recordSkillUse("daily-digest", false);
    markCurated();
    assert.equal(takeReflectionSlot(1), true);
    return queueSuggestion({ kind: "memory", memory: memory("Review this.") });
  });
  const usage = id => forBot(skillsView)(id).find(row => row.name === builtin).stats;
  assert.equal(usage(a.id).successes, 1);
  assert.equal(usage(b.id), null);
  assert.equal(forBot(readSkillFile)(a.id, "daily-digest").meta.failures, 1);
  assert.equal(forBot(readSkillFile)(b.id, "daily-digest").meta.failures, 0);
  assert.ok(forBot(lastCurated)(a.id));
  assert.equal(forBot(lastCurated)(b.id), 0);
  assert.equal(forBot(takeReflectionSlot)(b.id, 1), false, "the app keeps a single model-call limit");
  assert.throws(() => forBot(learning.suggestionFromDesktop)(b.id, suggestion.id, "reject"), /no longer pending/);
  assert.equal(forBot(learning.learningView)(a.id).memorySuggestions[0].id, suggestion.id);
  assert.deepEqual(learning.learningView().memorySuggestions, []);
});

test("a delayed review writes and offers undo to the originating bot even after the host changes chats", async () => {
  const a = bot("Research"), b = bot("Writing");
  const learner = createLearner({ readConfig: () => ({ mode: "auto", dailyLimit: 10, minToolCalls: 1 }) });
  const review = Promise.withResolvers();
  let notice;
  const conversationId = makeSessionId();
  const session = saveSession({ ...transcript("Research summary"), botChat: a.id, conversationId });
  const started = withBotKnowledge(a.id, () => learner.onRequestFinished({
    kind: "turn", outcome: "Finished", conversationId, info: { toolLog: [{ name: "read_file", args: {} }], userText: "Review a digest." },
    callModel: () => review.promise, notify: event => { notice = learnedNotice(event, 1); },
  }));
  assert.equal(started.started, true);
  await withBotKnowledge(b.id, async () => {
    saveMemory(memory("Writing"), { learnedFrom: conversationId });
    review.resolve({ text: JSON.stringify({ action: "save_memory", memory: memory("Research") }) });
    await learner.idle();
    assert.equal(readMemory("digest").content, "Writing");
    assert.deepEqual(memoriesView()[0].learnedFrom, { title: "", sessionId: null });
  });
  assert.equal(notice.botId, a.id);
  assert.equal(forBot(memoriesView)(a.id)[0].learnedFrom.sessionId, session.id);
  await assert.rejects(forBot(undoLearnedMemoryFromDesktop)(b.id, notice.name, notice.version), /changed/);
  await forBot(undoLearnedMemoryFromDesktop)(notice.botId, notice.name, notice.version);
  assert.deepEqual(forBot(listMemories)(a.id), []);
  assert.equal(forBot(readMemory)(b.id, "digest").content, "Writing");
  assert.deepEqual(listMemories(), []);
  learner.close();
});

test("the skills page reads the bot's usage file once for the entire list", t => {
  const profile = bot("Research");
  forBot(recordSkillUse)(profile.id, readBuiltInSkills()[0].name, true);
  const path = join(knowledgeFolders(profile.id).learning, "skill-stats.json");
  const reads = spyOnFs(t, "readFileSync");
  try {
    assert.ok(forBot(skillsView)(profile.id).length > 1);
    assert.equal(reads.spy.mock.calls.filter(call => call.arguments[0] === path).length, 1);
  } finally { reads.restore(); }
});

test("memory replacements and deletions hold the owning library lock across nested updates", async () => {
  const a = bot("Research"), b = bot("Writing");
  forBot(saveMemory)(b.id, memory("Writing"));
  await withBotKnowledge(a.id, async () => {
    assert.throws(() => saveMemory({ ...memory("Second", "second"), replaces: "digest" }), /active memory/);
    saveMemory(memory("Research"));
    saveMemory({ ...memory("Second", "second"), replaces: "digest" });
    saveMemory({ ...memory("Third", "third"), replaces: "second" });
    await deleteMemoryAsync("second", memoryRevision(readMemory("second")));
    assert.equal(readMemory("digest").replaced_by, "third");
    assert.equal((await deleteMemoryAsync("third")).reactivated, "digest");
  });
  assert.equal(forBot(readMemory)(b.id, "digest").status, "active");
});

test("recall ranks and opens only this bot's sessions, scheduled tasks and recovery checkpoints", () => {
  const a = bot("Research"), b = bot("Writing"), job = task(a);
  const ordinary = saveSession(transcript("Digest for Orion"));
  const chat = saveSession({ ...transcript("Digest for Research"), botChat: a.id });
  const other = saveSession({ ...transcript("Digest for Writing"), botChat: b.id });
  const legacy = saveSession(transcript("Digest legacy"), { scheduledJob: job.id });
  const scheduled = saveSession(transcript("Digest task"), { scheduledJob: job.id, scheduledBot: a.id });
  const main = saveSession(transcript("Digest independent"), { scheduledJob: "10000000", scheduledBot: null });
  const recovery = saveRecovery({ ...transcript("Digest recovery"), scheduled: job.id, scheduledBot: a.id },
    "recovery-" + makeSessionId(), "owner");
  const check = (id, ...items) => withBotKnowledge(id, () => {
    const { indexed, results } = searchSessions("digest", 10);
    assert.equal(indexed, items.length);
    assert.deepEqual(results.map(item => item.session_id).sort(), items.map(item => item.id).sort());
    for (const item of [ordinary, chat, other, legacy, scheduled, main, recovery]) {
      if (items.includes(item)) assert.match(readSessionExcerpt(item.id).messages[0].text, /Digest/);
      else assert.throws(() => readSessionExcerpt(item.id), /No readable saved session/);
    }
  });
  check(null, ordinary, main);
  check(a.id, chat, legacy, scheduled, recovery);
  check(b.id, other);
  removeJob(job.id);
  check(a.id, chat, scheduled, recovery);
  check(null, ordinary, main);
  assert.equal(listSessions().find(entry => entry.id === scheduled.id).scheduledBot, a.id);
  assert.equal(listSessions().find(entry => entry.id === main.id).scheduledBot, null);
  assert.throws(() => saveSession(transcript("Invalid"), { scheduledJob: job.id, scheduledBot: "../" }), /scheduled bot/);
});

test("concurrent chats refresh skills after binding and dispatch memory tools under their own owner", async () => {
  const a = bot("Research"), b = bot("Writing");
  saveMemory(memory("MainRecord"));
  skill("MainWorkflow");
  await Promise.all([a, b].map(async profile => {
    withBotKnowledge(profile.id, () => {
      saveMemory(memory(profile.name + "Record"));
      skill(profile.name + "Workflow");
    });
    const requests = [];
    const agent = fixture.quitAfter(createAgent(approvingUi(), { processHooks: false, loadCustomTools: async () => [],
      executeLlmCall: async messages => {
        requests.push(JSON.stringify(messages));
        return requests.length === 1 ? call("memory_save", memory(profile.name + "Result", "result")) : done();
      } }));
    await agent.start();
    agent.featureAction("bindBotChat", profile.id);
    await agent.submit("Please use daily-digest and remember the result.");
    assert.match(requests[0], new RegExp(profile.name + "Record"));
    assert.match(requests[0], new RegExp(profile.name + "Workflow"));
    assert.doesNotMatch(requests[0], /MainRecord|MainWorkflow/);
    assert.doesNotMatch(requests[0], profile === a ? /WritingRecord|WritingWorkflow/ : /ResearchRecord|ResearchWorkflow/);
    assert.equal(forBot(readMemory)(profile.id, "result").content, profile.name + "Result");
    await agent.quit();
  }));
  assert.equal(readMemory("result"), null);
});

test("the unattended runner loads the owning bot's library and keeps that owner when the task is removed", async () => {
  const a = bot("Research"), job = task(a);
  saveMemory(memory("MainRecord"));
  forBot(saveMemory)(a.id, memory("ResearchRecord"));
  forBot(skill)(a.id, "ResearchWorkflow");
  let prompt;
  const executeLlmCall = async messages => {
    if (prompt) return done();
    prompt = JSON.stringify(messages);
    return call("bot_notebook", { id: a.id, notebook: "Checked the latest digest." });
  };
  const result = await runJobHere(job.id, {
    createAgent: (ui, options) => createAgent(ui, { ...options, processHooks: false, executeLlmCall, loadCustomTools: async () => [] }),
  });
  assert.equal(result.outcome, "Finished");
  assert.match(prompt, /ResearchRecord/);
  assert.match(prompt, /daily-digest/);
  assert.doesNotMatch(prompt, /MainRecord/);
  removeJob(job.id);
  assert.equal(loadSession(result.sessionId).scheduledBot, a.id);
  assert.equal(forBot(searchSessions)(a.id, "digest").results[0].session_id, result.sessionId);
  assert.throws(() => readSessionExcerpt(result.sessionId), /No readable saved session/);
});

test("file tools can open a long skill from their own library but cannot bypass recall through the data folder", async () => {
  const { boundedSearchFilesTool } = await import("../src/search-worker.js");
  const a = bot("Research"), b = bot("Writing");
  skill("MainWorkflow");
  forBot(skill)(a.id, "ResearchWorkflow");
  forBot(skill)(b.id, "WritingWorkflow");
  const own = forBot(readSkillFile)(a.id, "daily-digest").path;
  const other = forBot(readSkillFile)(b.id, "daily-digest").path;
  const main = readSkillFile("daily-digest").path;
  const record = forBot(saveMemory)(a.id, memory("Research")).path;
  assert.equal(isPrivateConfigFile(own), true);
  assert.equal(isPrivateConfigFile(main), false);
  await withBotKnowledge(a.id, async () => {
    assert.equal(isPrivateConfigFile(own), false);
    for (const file of [main, other, record, join(CONFIG_DIR, "index", "sessions.json"), join(MEMORY_DIR, "digest.md")]) {
      assert.equal(isPrivateConfigFile(file), true);
    }
    assert.throws(() => knowledgeFile(own + "/../../../../memory/digest.md"), /Invalid bot library path/);
    assert.equal((await boundedSearchFilesTool({ path: own, pattern: "ResearchWorkflow" })).matches.length, 1);
    const denied = await boundedSearchFilesTool({ path: other, pattern: "WritingWorkflow" });
    assert.match(denied.error, /private/);
  });
});

test("deletion keeps saved conversations, rejects late writes and does not follow linked bot folders", async () => {
  const a = bot("Research"), b = bot("Writing");
  const saved = saveSession({ ...transcript("Research chat"), botChat: a.id });
  const root = knowledgeRoot(a.id);
  const original = forBot(saveMemory)(b.id, memory("Writing"));
  forBot(skill)(a.id, "ResearchWorkflow");
  const gate = Promise.withResolvers();
  const late = withBotKnowledge(a.id, async () => {
    await gate.promise;
    assert.deepEqual(readUserSkills(), []);
    assert.throws(() => skill("Too late."), /bot is unavailable/);
    assert.throws(() => saveMemory(memory("Too late.")), /storage failed/);
  });
  const link = (source, dest) => symlinkSync(source, dest, process.platform === "win32" ? "junction" : "dir");
  link(knowledgeFolders(b.id).memory, join(root, "memory"));
  assert.throws(() => forBot(memoriesView)(a.id), /regular library folder/);
  await bots.deleteBotAsync(a.id);
  gate.resolve();
  await late;
  assert.equal(existsSync(root), false);
  assert.equal(loadSession(saved.id).botChat, a.id);
  assert.throws(() => readSessionExcerpt(saved.id), /No readable/);
  assert.throws(() => forBot(skillsView)(a.id), /unavailable/);
  const c = bot("Planning");
  link(knowledgeRoot(b.id), knowledgeRoot(c.id));
  assert.throws(() => forBot(skillsView)(c.id), /regular library folder/);
  bots.deleteBot(c.id);
  assert.equal(existsSync(knowledgeRoot(c.id)), false);
  assert.match(readFileSync(original.path, "utf8"), /Writing/);
});

test("the original Orion library never follows a folder link into another bot", () => {
  const a = bot("Research");
  withBotKnowledge(a.id, () => {
    saveMemory(memory("Private research"));
    skill("Review the private report.");
    markCurated();
  });
  const source = knowledgeFolders(a.id), original = knowledgeFolders(null);
  for (const key of ["memory", "skills", "learning"]) {
    removeTree(original[key]);
    symlinkSync(source[key], original[key], process.platform === "win32" ? "junction" : "dir");
  }
  assert.deepEqual(listMemories(), []);
  assert.deepEqual(readUserSkills(), []);
  assert.equal(lastCurated(), 0);
  assert.throws(() => saveMemory(memory("New", "other")), /storage failed|regular library folder/);
  assert.throws(() => skill("New"), /regular library folder/);
  assert.throws(() => markCurated(), /regular library folder/);
  assert.throws(() => forBot(takeReflectionSlot)(a.id, 4), /regular library folder/);
  assert.throws(() => desktopFolder("memory"), /regular library folder/);
  assert.throws(() => desktopFolder("skills"), /regular library folder/);
  assert.equal(forBot(readMemory)(a.id, "digest").content, "Private research");
  assert.equal(forBot(listMemories)(a.id).length, 1);
});

test("skill history ignores a nested folder link even when the library itself is intact", async () => {
  const { historyVersions } = await import("../src/learning/skill-store.js");
  const a = bot("Research");
  forBot(skill)(a.id, "Private original");
  forBot(skill)(a.id, "Private update", "update");
  const history = join(SKILLS_DIR, ".history");
  mkdirSync(history, { recursive: true });
  symlinkSync(join(knowledgeFolders(a.id).skills, ".history", "daily-digest"), join(history, "daily-digest"),
    process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(historyVersions("daily-digest"), []);
  assert.deepEqual(forBot(historyVersions)(a.id, "daily-digest"), [1]);
});

test("hard-linked skills or backups cannot supply a different bot's text", () => {
  const a = bot("Research"), b = bot("Writing");
  const original = forBot(saveMemory)(b.id, memory("Writing"));
  const folder = knowledgeFolders(a.id).skills;
  mkdirSync(folder, { recursive: true });
  linkSync(original.path, join(folder, "linked.md"));
  assert.deepEqual(forBot(readUserSkills)(a.id), []);
  mkdirSync(SKILLS_DIR, { recursive: true });
  linkSync(original.path, join(SKILLS_DIR, "linked.md"));
  assert.deepEqual(readUserSkills(), []);
  const alias = join(fixture.workspace, "linked.txt");
  linkSync(original.path, alias);
  assert.equal(isPrivateConfigFile(alias), true);
  assert.equal(forBot(isPrivateConfigFile)(a.id, alias), true);
  linkSync(original.path, join(folder, "daily-digest.md.bak"));
  assert.throws(() => forBot(skill)(a.id, "Bad backup"), /regular library file/);
  bots.deleteBot(a.id);
  removeTree(alias);
  removeTree(join(SKILLS_DIR, "linked.md"));
  assert.equal(forBot(readMemory)(b.id, "digest").content, "Writing");
});

test("moving to another computer carries the same bot ids, workflows, memories and custom avatars", async () => {
  const { dataDir } = await import("../src/data-dir.js");
  const { exportData, importData } = await import("../src/data-transfer.js");
  const { createPreferences, PREFERENCES_PATH } = await import("../src/desktop/preferences.js");
  const { shapeSettings } = await import("../src/desktop/renderer/bot-shape.js");
  const profile = bot("Research");
  const chosen = { main: { shape: 4, color: 2 }, [profile.id]: { shape: { ...shapeSettings(1), width: 115 }, color: "#47bd57" } };
  const prefs = createPreferences();
  await prefs.ensure();
  await prefs.set({ botLooks: chosen, animateBots: false });
  saveMemory(memory("Original"));
  withBotKnowledge(profile.id, () => {
    saveMemory(memory("Research"));
    skill("Initial instructions.");
    skill("Updated instructions.", "update");
    queueSuggestion({ kind: "memory", memory: memory("Pending") });
  });
  const transfer = join(fixture.root, "portable");
  const home = join(fixture.root, "second-machine");
  exportData(transfer, { home: fixture.home });
  importData(transfer, { home });
  const target = dataDir({ home });
  const library = join(target, "bots", profile.id);
  const read = (...parts) => readFileSync(join(...parts), "utf8");
  assert.equal(JSON.parse(read(target, "schedule.json")).jobs[0].id, profile.id);
  assert.match(read(target, "memory", "digest.md"), /Original/);
  assert.match(read(library, "memory", "digest.md"), /Research/);
  assert.match(read(library, "skills", "daily-digest.md"), /Updated instructions/);
  assert.match(read(library, "skills", ".history", "daily-digest", "1.md"), /Initial instructions/);
  assert.match(read(library, "learning", "suggestions.json"), /Pending/);
  const restored = createPreferences({ path: join(target, basename(PREFERENCES_PATH)) }).read();
  assert.deepEqual(restored.botLooks, chosen);
  assert.equal(restored.animateBots, false);
});
