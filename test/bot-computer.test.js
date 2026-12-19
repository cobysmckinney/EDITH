import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, symlinkSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome, removeTree } from "./helpers/fixture-home.js";
import { standInBrowser } from "./helpers/browser-stand-in.js";

const { home, workspace, root } = fixtureHome("bot-computer", { workspace: true });
const bots = await import("../src/bots.js");
const schedule = await import("../src/schedule.js");
const { botComputer, checkProfileKey, childDirectory, withComputer, isManagedFolder } = await import("../src/bot-computer.js");
const { SCHEDULE_PATH, BROWSER_PROFILE_DIR } = await import("../src/constants.js");
const api = await import("../src/desktop/bots-data.js");
const { createBrowserProfiles } = await import("../src/desktop/browser-profiles.js");
const { createVisitStore } = await import("../src/browser/visits.js");

const own = { ownBrowser: true, ownFolder: true };
const shared = { ownBrowser: false, ownFolder: false };
const make = (name, computer = own) => bots.createBot({ name, computer, mission: "Use sources.", workspace });
const add = bot => schedule.addJob({ botId: bot.id, prompt: "Summarize.", name: "Brief", schedule: "0 9 * * 1" });

test("same-named bots get distinct, persistent local computers with no renderer-controlled paths", async () => {
  const view = await api.createBotFromDesktop({ name: "../Research * /<>", mission: "Compare sources.", schedule: null,
    computer: { ...own, key: "chosen", original: "X", label: "..", folder: "Y" } }, workspace);
  const a = bots.findBot(view.created), b = make(a.name);
  assert.deepEqual(view.bots.find(item => item.id === a.id).computer, own);
  assert.ok(!JSON.stringify(view).includes(a.computer.key));
  assert.notEqual(a.workspace, b.workspace);
  assert.notEqual(botComputer(a).profile, botComputer(b).profile);
  assert.equal(a.computer.original, workspace);
  assert.equal(api.botFolder(a.id), a.workspace);
  assert.equal(api.botChatDirectory.defaultFolder(a.id), a.workspace);
  assert.equal(api.botFolder(null), workspace);
  assert.equal(botComputer(a).folder, a.workspace);
  assert.ok(a.workspace.startsWith(join(home, "Orion", "Bots", "Research - ")));
  assert.ok(lstatSync(a.workspace).isDirectory());
  const task = add(a);
  const stamp = join(a.workspace, "my file.txt");
  writeFileSync(stamp, "still here");
  bots.updateBot(a.id, { name: "A renamed bot" });
  assert.equal(api.botFolder(a.id), a.workspace);
  const stored = JSON.parse(readFileSync(SCHEDULE_PATH, "utf8")).jobs.find(item => item.id === a.id);
  assert.deepEqual(botComputer(stored), botComputer(a));
  await api.botActionFromDesktop(a.id, "computer", shared);
  assert.equal(schedule.findJob(task.id).workspace, workspace);
  assert.deepEqual(api.computerFor(a.id), { profile: null, folder: null });
  await api.botActionFromDesktop(a.id, "computer", own);
  assert.equal(schedule.findJob(task.id).workspace, a.workspace);
  assert.deepEqual(api.computerFor(a.id), botComputer(a));
  await bots.deleteBotAsync(a.id);
  assert.throws(() => api.computerFor(a.id), /no longer/);
  assert.equal(readFileSync(stamp, "utf8"), "still here", "files outlive the profile");
});

test("renamed bot folders keep their exact files when a bot switches to shared and back", () => {
  const bot = make("Archive");
  const { key, label, original } = bot.computer;
  for (const root of ["Orion", "Wingman"]) {
    const computer = { ...own, key, label, original, ...(root === "Orion" ? { root } : {}) };
    const folder = childDirectory(home, root, "Bots", `${label} - ${key.slice(0, 8)}`);
    writeFileSync(join(folder, "readme.txt"), root);
    const old = { ...bot, workspace: folder, computer };
    assert.equal(botComputer(old).folder, folder);
    assert.equal(isManagedFolder(folder), true);
    const next = withComputer(withComputer(old, shared), own);
    assert.equal(readFileSync(join(next.workspace, "readme.txt"), "utf8"), root);
    assert.throws(() => botComputer({ ...old, computer: { ...computer, root: ".." } }), /Invalid working folder/);
  }
});

test("existing bots keep their workspace and sign-ins until the user switches, and busy work blocks a change", async () => {
  const old = bots.createBot({ name: "Before", mission: "Check dates.", workspace });
  const task = add(old);
  assert.deepEqual(api.computerFor(old.id), { folder: null, profile: null });
  assert.equal(api.botFolder(old.id), workspace);
  assert.equal(api.botChatDirectory.defaultFolder(old.id), null, "old message sessions keep their previous default");
  await assert.rejects(api.botActionFromDesktop(old.id, "computer", { ...own, ownFolder: "yes" }), /working folder/);
  await assert.rejects(api.botActionFromDesktop(old.id, "computer", own, { checkIdle: () => { throw new Error("busy"); } }), /busy/);
  schedule.updateJobs(jobs => jobs.map(job => job.id === task.id ? { ...job, last_status: "running" } : job));
  await assert.rejects(api.botActionFromDesktop(old.id, "computer", own), /scheduled work/);
  assert.deepEqual(bots.findBot(old.id), old);
  schedule.updateJobs(jobs => jobs.map(job => job.id === task.id ? { ...job, last_status: "Timed out", child_pid: process.pid } : job));
  await assert.rejects(api.botActionFromDesktop(old.id, "computer", own), /scheduled work/);
  schedule.updateJobs(jobs => jobs.map(job => job.id === task.id ? task : job));
  await api.botActionFromDesktop(old.id, "computer", { ownFolder: true, ownBrowser: false });
  const info = api.computerFor(old.id);
  assert.equal(info.profile, null);
  assert.notEqual(info.folder, workspace);
  assert.equal(schedule.findJob(task.id).workspace, info.folder);
  assert.deepEqual(api.computerFor(null), null);
});

test("local computer names cannot traverse folders or follow an existing link", () => {
  for (const invalid of ["../other", "123", null, {}, "/folder", "C:\\test"]) assert.throws(() => checkProfileKey(invalid));
  for (const invalid of ["..", "a/b", "a\\b", "C:foo"]) assert.throws(() => childDirectory(workspace, invalid), /Invalid/);
  const link = join(root, "link"), outside = join(root, "elsewhere");
  mkdirSync(outside);
  symlinkSync(outside, link, "junction");
  assert.throws(() => childDirectory(root, "link", "Downloads"), /regular folder/);
  assert.throws(() => childDirectory(link, "Downloads"), /regular folder/);
  assert.equal(existsSync(join(outside, "Downloads")), false);
});

test("replacing a bot’s folder with a link cannot redirect downloads or unattended work", async () => {
  const { runJobHere } = await import("../src/scheduler.js");
  const bot = make("Reviews"), task = add(bot);
  const outside = join(root, "not-the-bot");
  mkdirSync(outside);
  assert.ok(bot.workspace.startsWith(join(home, "Orion", "Bots", "Reviews - ")));
  removeTree(bot.workspace);
  symlinkSync(outside, bot.workspace, "junction");
  assert.throws(() => api.botFolder(bot.id), /regular folder/);
  await assert.rejects(api.botActionFromDesktop(bot.id, "computer", own), /regular folder/);
  assert.throws(() => childDirectory(bot.workspace, "Downloads"), /regular folder/);
  const result = await runJobHere(task.id, { createAgent: () => assert.fail("must not start an agent") });
  assert.equal(result.outcome, "Failed");
  assert.match(result.error, /Nothing was run/);
  assert.equal(existsSync(join(outside, "Downloads")), false);
  await bots.deleteBotAsync(bot.id);
});

test("an imported bot cannot start scheduled work in a valid folder from a different home", async () => {
  const { runJobHere } = await import("../src/scheduler.js");
  const bot = make("Moved"), task = add(bot);
  schedule.updateJobs(jobs => jobs.map(job => job.id === bot.id ? { ...job, workspace } : job));
  for (const job of [bot, task]) {
    const result = await runJobHere(job.id, { createAgent: () => assert.fail("must not start an agent") });
    assert.equal(result.outcome, "Failed");
    assert.match(result.error, /Nothing was run/);
  }
  const view = await api.botActionFromDesktop(bot.id, "computer", own);
  assert.equal(view.bots.find(row => row.id === bot.id).folderUnavailable, undefined);
  assert.equal(api.botFolder(bot.id), bot.workspace);
  assert.equal(schedule.findJob(task.id).workspace, bot.workspace);
});

test("tab scopes share a profile only with their own runs or by explicit choice", async () => {
  const one = botComputer(make("Alpha")), two = botComputer(make("Beta"));
  const profileRoot = join(root, "browser"); mkdirSync(profileRoot);
  const visits = createVisitStore({ path: join(root, "unused.json") });
  const opened = [];
  const profiles = createBrowserProfiles({ root: profileRoot, visits, claim() {},
    computerForChat: id => ({ one, two, main: null })[id],
    open(path) {
      const session = { path, cleared: [], async clearStorageData() { this.cleared.push("storage"); },
        async clearCache() { this.cleared.push("cache"); } };
      opened.push(session);
      return session;
    } });
  assert.equal(profiles.ownBrowser("chat:one"), undefined);
  assert.equal(opened.length, 0);
  const first = profiles.session("chat:one"), second = profiles.session("chat:two"), main = profiles.session("chat:main");
  assert.notEqual(first.path, second.path);
  assert.equal(main.path, profileRoot);
  profiles.bindRun("run:a", one);
  profiles.bindRun("run:b", null);
  assert.equal(profiles.session("run:a"), first);
  assert.equal(profiles.session("run:b"), main);
  assert.equal(profiles.downloads("run:a", home), join(one.folder, "Downloads"));
  assert.equal(profiles.downloads("run:b", home), home);
  assert.equal(opened.length, 3);
  const timelines = new Map([["chat:one", [1]], ["chat:two", [2]]]);
  assert.equal(profiles.ownBrowser("chat:one"), true);
  assert.equal(profiles.ownBrowser("chat:main"), false);
  for (const [scope, own] of [["chat:one", false], ["chat:main", true]]) {
    await assert.rejects(profiles.clear(scope, assert.fail, new Map(), true, own), /profile has changed/);
  }
  assert.deepEqual(first.cleared, []);
  await profiles.clear("chat:one", key => timelines.delete(key), new Map(), true, true);
  assert.deepEqual(first.cleared, ["storage", "cache"]);
  assert.deepEqual(second.cleared, []);
  assert.deepEqual(main.cleared, []);
  assert.deepEqual([...timelines], [["chat:two", [2]]]);
  profiles.end("chat:one");
  await assert.rejects(profiles.clearBot(one.profile), /still in use/, "the scheduled run still owns this session");
  profiles.end("run:a");
  assert.throws(() => profiles.session("run:a"), /closed/);
  await assert.rejects(profiles.clearBot(null), /Invalid browser profile/);
  await assert.rejects(profiles.clearBot("../shared"), /Invalid browser profile/);
  const clearing = profiles.clearBot(one.profile);
  assert.throws(() => profiles.session("chat:one"), /being cleared/);
  await clearing;
  assert.deepEqual(first.cleared, ["storage", "cache", "storage", "cache"]);
  assert.deepEqual(second.cleared, []);
  assert.deepEqual(main.cleared, []);
  profiles.dispose(() => {});
});

test("removing a bot can clear only its own browser, including after switching to shared", async () => {
  const bot = make("Removal"), other = make("Keep");
  const task = add(bot);
  const profile = bot.computer.key;
  const fields = { tasks: 1, clearBrowser: true };
  const removed = [];
  const controls = { closeBot: id => removed.push(id), clearBotProfile: key => removed.push(key) };
  const view = () => api.botsView().bots.find(item => item.id === bot.id);
  const remove = (review, hooks = controls) => api.botActionFromDesktop(bot.id, "remove", review, hooks);
  assert.ok(!view().hasPrivateBrowser);
  mkdirSync(BROWSER_PROFILE_DIR, { recursive: true });
  childDirectory(BROWSER_PROFILE_DIR, "bots", profile, "sites");
  assert.equal(view().hasPrivateBrowser, true);
  await api.botActionFromDesktop(bot.id, "computer", shared);
  assert.equal(view().hasPrivateBrowser, true);
  assert.ok(!JSON.stringify(view()).includes(profile));
  await assert.rejects(remove({ ...fields, clearBrowser: other.computer.key }), /Invalid bot removal/);
  await assert.rejects(remove({ ...fields, tasks: 0 }), /task list changed/);
  await assert.rejects(remove(fields, {}), /browser is unavailable/);
  assert.deepEqual(removed, [], "a rejected review never closes the bot");
  await assert.rejects(remove(fields, { clearBotProfile: async () => { throw new Error("in use"); } }), /in use/);
  assert.ok(view() && schedule.findJob(task.id), "leave the bot available for a retry");
  await remove(fields);
  assert.deepEqual(removed, [bot.id, profile]);
  assert.ok(!view() && !schedule.findJob(task.id));
  assert.ok(existsSync(bot.workspace) && bots.findBot(other.id));
  await api.botActionFromDesktop(other.id, "remove", { tasks: 0, clearBrowser: false }, controls);
  assert.deepEqual(removed, [bot.id, profile, other.id]);
});

test("removal checks the reviewed tasks again after closing the bot and inside the schedule lock", async () => {
  const bot = make("Keep new work");
  const original = add(bot);
  const remove = (review, hooks) => api.botActionFromDesktop(bot.id, "remove", review, hooks);
  const review = { tasks: 1, taskIds: [original.id], clearBrowser: true };
  const changed = /task list changed/i;
  const cleared = [];
  const controls = { clearBotProfile: key => cleared.push(key) };

  await assert.rejects(remove({ ...review, taskIds: [bot.id] }, controls), changed);
  await assert.rejects(remove({ ...review, taskIds: "all" }, controls), /Invalid bot removal/);
  await assert.rejects(remove(review, { ...controls, closeBot: () => add(bot) }), changed);
  assert.equal(bots.tasksOf(bot.id).length, 2);
  assert.deepEqual(cleared, [], "a change before clearing leaves the profile alone");

  const two = { tasks: 2, taskIds: bots.tasksOf(bot.id).map(task => task.id), clearBrowser: true };
  const replace = () => { schedule.removeJob(original.id); add(bot); };
  await assert.rejects(remove(two, { clearBotProfile: replace }), /browser was cleared.*task list changed/i);
  assert.ok(bots.findBot(bot.id));
  assert.equal(bots.tasksOf(bot.id).length, 2, "a task replaced during the clear survives");
  await assert.rejects(remove(two, controls), changed, "retrying an outdated review must not delete the replacement");

  const latest = bots.tasksOf(bot.id).map(task => task.id).reverse();
  await remove({ tasks: 2, taskIds: latest, clearBrowser: false }, controls);
  assert.equal(bots.findBot(bot.id), null);
  assert.equal(bots.tasksOf(bot.id).length, 0);
});

test("switching back during a profile write keeps new visits visible and never restores a cleared list", async () => {
  const store = createVisitStore({ path: join(root, "queued.json") });
  const first = "https://one.example/", second = "https://two.example/", last = "https://three.example/";
  const urls = () => store.list().map(item => item.url);
  store.record({ url: first });
  const earlier = store.flush();
  assert.deepEqual(urls(), [first]);
  store.record({ url: second });
  const later = store.flush();
  store.retitle(second, "Updated title");
  assert.deepEqual(urls(), [second, first]);
  assert.equal(store.list()[0].title, "Updated title");
  await earlier;
  assert.deepEqual(urls(), [second, first]);
  const cleared = store.clear();
  assert.deepEqual(urls(), []);
  store.record({ url: last });
  const saved = store.flush();
  assert.deepEqual(urls(), [last]);
  await Promise.all([later, cleared, saved]);
  assert.deepEqual(urls(), [last]);
});

const stand = await standInBrowser();
test("a bot's history is scoped, stays on reopen and never includes the pages of a scheduled run", { skip: stand.skip }, async () => {
  const computers = { a: botComputer(make("Moss")), b: botComputer(make("Indigo")) };
  const browser = stand.createBrowserManager({ profilePath: join(root, "manager"),
    computerForChat: id => computers[id], visits: createVisitStore({ path: join(root, "visits.json") }) });
  browser.attachWindow(new stand.StandInWindow());
  const open = async (chat, url) => {
    browser.showChat(chat);
    browser.user.open(url);
    await stand.settle(); await stand.settle();
  };
  const urls = () => browser.user.history({}).map(item => item.url);
  try {
    await open("a", "https://office.example/one");
    await open("b", "https://office.example/two");
    const changed = /bot in view has changed/;
    for (const read of [() => browser.user.history({ chatId: "a" }), () => browser.user.timeline("a"),
      () => browser.user.open("https://office.example/wrong", "a"), () => browser.user.reopen("a"),
      () => browser.user.openBookmark("b1", "a"), () => browser.user.tabMenu("a")]) {
      assert.throws(read, changed);
    }
    await assert.rejects(browser.user.clearData("a"), changed);
    await assert.rejects(browser.user.clearHistory("a"), changed);
    assert.equal(browser.user.state().tabs.length, 1);
    assert.deepEqual(urls(), ["https://office.example/two"]);
    await browser.run("open", { url: "https://office.example/run" }, { run: "daily", computer: computers.a });
    await stand.settle();
    browser.endRun("daily");
    browser.showChat("a");
    assert.deepEqual(urls(), ["https://office.example/one"]);
    browser.endChat("a");
    assert.deepEqual(urls(), ["https://office.example/one"]);
    await open("a", "https://office.example/closed");
    browser.user.close(browser.user.state().activeTabId);
    const clear = browser.user.clearData("a");
    browser.showChat("b");
    await clear;
    assert.deepEqual(urls(), ["https://office.example/two"]);
    browser.showChat("a");
    assert.equal(browser.user.reopen("a"), null);
    assert.deepEqual(urls(), []);
    browser.showChat("b");
    assert.deepEqual(urls(), ["https://office.example/two"]);
  } finally { browser.dispose(); }
});
