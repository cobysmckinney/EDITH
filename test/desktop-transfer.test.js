import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { fixtureHome } from "./helpers/fixture-home.js";
import { createDesktopTransfers, runTransferWorker } from "../src/desktop/data-move.js";

const { root, home } = fixtureHome("desktop-transfer");
const { dataDir } = await import("../src/data-dir.js");

function transfers(overrides = {}) {
  const calls = [], prompts = [];
  const controller = createDesktopTransfers({
    choose: async () => "chosen",
    confirm: async options => { prompts.push(options); return true; },
    checkReady: () => calls.push("ready"),
    restart: () => calls.push("restart"),
    run: async request => {
      calls.push(request);
      if (request.kind === "preview") return {
        view: { folder: "chosen", categories: [{ label: "Settings", conflict: true }] },
        review: { digest: "main process only" },
      };
      return { backup: "previous-folder", redo: ["Reconnect GitHub."] };
    },
    ...overrides,
  });
  return { controller, calls, prompts };
}

test("only the latest native selection can be confirmed and imported once after a clean shutdown", async () => {
  const { controller, calls, prompts } = transfers();
  const old = await controller.preview();
  const summary = await controller.preview();
  assert.deepEqual(Object.keys(summary).sort(), ["categories", "folder", "id"]);
  await assert.rejects(controller.apply(old.id), /Review/);
  await assert.rejects(controller.apply("chosen"), /Review/);
  assert.equal(await controller.apply(summary.id), true);
  assert.equal(prompts[0].defaultId, prompts[0].cancelId);
  assert.match(prompts[0].detail, /custom tools can run code.*scheduled tasks/);
  assert.match(prompts[0].detail, /back up and replace.*\nSettings/);
  assert.deepEqual(calls.slice(2), ["ready", { kind: "check", folder: "chosen", review: { digest: "main process only" } }, "ready", "ready", "restart"]);
  assert.equal(controller.pending, true);
  await assert.rejects(controller.preview(), /in progress/);
  await assert.rejects(controller.apply(summary.id), /in progress/);
  const completion = await controller.finish(true, [42]);
  assert.deepEqual(calls.at(-1), { kind: "import", folder: "chosen", review: { digest: "main process only" }, ownProcesses: [42] });
  assert.match(completion.detail, /previous-folder[\s\S]*Reconnect GitHub/);
  assert.equal(controller.pending, false);
  assert.equal(await controller.finish(true, [42]), null);
  await assert.rejects(controller.apply(summary.id), /Review/);
});

test("cancelled native prompts, busy chats and failed shutdowns cannot change the profile or export secrets", async () => {
  const cancelled = transfers({ confirm: async () => false });
  assert.equal(await cancelled.controller.save(true), null);
  const summary = await cancelled.controller.preview();
  assert.equal(await cancelled.controller.apply(summary.id), false);
  assert.equal(cancelled.controller.pending, false);
  assert.deepEqual(cancelled.calls.filter(call => call.kind).map(call => call.kind), ["preview", "check"]);
  const busy = transfers({ checkReady: () => { throw new Error("still working"); } });
  await assert.rejects(busy.controller.apply((await busy.controller.preview()).id), /still working/);
  assert.equal(busy.prompts.length, 0);
  const late = transfers();
  await late.controller.apply((await late.controller.preview()).id);
  await assert.rejects(late.controller.finish(false), /Nothing was imported/);
  assert.equal(late.calls.at(-1), "restart");
  assert.equal(late.controller.pending, false);
});

test("a second action cannot replace the reviewed folder during confirmation", async () => {
  let answer;
  const prompt = new Promise(resolve => { answer = resolve; });
  const { controller } = transfers({ confirm: () => prompt });
  const summary = await controller.preview();
  const submitted = controller.apply(summary.id);
  await assert.rejects(controller.save(false), /in progress/);
  await assert.rejects(controller.preview(), /in progress/);
  answer(false);
  assert.equal(await submitted, false);
  assert.equal(controller.busy, false);
});

test("the real transfer worker exports and reviews an isolated profile without returning file contents", async () => {
  const path = dataDir({ home });
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "notes.md"), "offline-transfer-private-text");
  const exported = await runTransferWorker({ kind: "export", folder: root, includeKeys: false });
  assert.equal(exported.keysIncluded, false);
  const { view, review } = await runTransferWorker({ kind: "preview", folder: exported.folder });
  assert.equal(view.categories.find(category => category.label === "Notes").conflict, true);
  assert.doesNotMatch(JSON.stringify(view), /offline-transfer-private-text/);
  assert.equal(review.digest.length, 64);
  assert.equal(await runTransferWorker({ kind: "check", folder: exported.folder, review }), true);
});

test("a stale selection fails before asking to restart or stopping chats", async () => {
  const { controller, calls, prompts } = transfers({ run: async ({ kind }) => {
    if (kind === "preview") return { view: { folder: "selected" }, review: { digest: "abc" } };
    throw new Error("Selection changed.");
  } });
  const summary = await controller.preview();
  await assert.rejects(controller.apply(summary.id), /Selection changed/);
  assert.deepEqual(prompts, []);
  assert.equal(calls.includes("restart"), false);
  assert.equal(controller.pending, false);
});

test("a quit waits for an export with keys, including cleanup on failure", async () => {
  for (const failed of [false, true]) {
    let finish;
    const started = Promise.withResolvers();
    const { controller } = transfers({ run: ({ includeKeys }) => new Promise((resolve, reject) => {
      started.resolve(includeKeys);
      finish = () => failed ? reject(new Error("copy failed")) : resolve("saved");
    }) });
    const save = controller.save(true);
    assert.equal(await started.promise, true);
    let idle = false;
    const quit = controller.whenIdle().then(() => { idle = true; });
    await Promise.resolve();
    assert.equal(idle, false);
    finish();
    if (failed) await assert.rejects(save, /copy failed/);
    else assert.equal(await save, "saved");
    await quit;
    assert.equal(idle, true);
    assert.equal(controller.busy, false);
  }
});
