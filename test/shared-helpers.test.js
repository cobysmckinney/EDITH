// Helpers that had one copy per caller: the abortable sleep, reading a fetch
// answer within a limit, the network failure reason, the admin-consent test
// and the store for screenshots kept for one model request.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, utimesSync } from "node:fs";
import { temporaryFolder } from "./helpers/fixture-home.js";
import { basename, dirname, join } from "node:path";
import { abortableSleep } from "../src/abortable-sleep.js";
import { readLimited, networkReason } from "../src/http-body.js";
import { isAdminConsentError } from "../src/graph/oauth.js";
import { createImageStore, pruneStaleImageFolders, pruneRetiredCuaFolders, MAX_IMAGES } from "../src/image-store.js";

test("an abortable sleep rejects with the signal's reason, or ends early when asked to", async () => {
  await abortableSleep(1);
  const controller = new AbortController();
  const waiting = abortableSleep(60_000, controller.signal);
  const reason = new Error("stop");
  controller.abort(reason);
  await assert.rejects(waiting, (error) => error === reason);
  await assert.rejects(abortableSleep(1, controller.signal), (error) => error === reason);
  const early = new AbortController();
  const settling = abortableSleep(60_000, early.signal, { settle: "resolve" });
  early.abort();
  assert.equal(await settling, undefined);
  assert.equal(await abortableSleep(60_000, early.signal, { settle: "resolve" }), undefined);
});

test("readLimited keeps exactly the limit and says when there was more", async () => {
  const body = (chunks) => new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(Buffer.from(chunk)); controller.close(); } }));
  assert.deepEqual(await readLimited(body(["abc", "def"]), 6), { bytes: Buffer.from("abcdef"), truncated: false });
  const cut = await readLimited(body(["abc", "def", "ghi"]), 5);
  assert.equal(cut.bytes.toString(), "abcde");
  assert.equal(cut.truncated, true);
  assert.deepEqual(await readLimited({ body: null }, 5), { bytes: Buffer.alloc(0), truncated: false });
});

test("a network failure is named by its code, or by the DOMException's name", () => {
  assert.equal(networkReason(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })), "ECONNREFUSED");
  assert.equal(networkReason(new DOMException("timed out", "TimeoutError")), "TimeoutError");
  assert.equal(networkReason({ code: "ENOTFOUND" }), "ENOTFOUND");
  assert.equal(networkReason(undefined), "network error");
  assert.equal(networkReason({ cause: { code: "x".repeat(100) } }).length, 80);
});

test("an organization's admin-consent refusal is recognised by code or wording", () => {
  assert.equal(isAdminConsentError({ code: "invalid_grant", message: "AADSTS65001: The user or administrator has not consented." }), true);
  assert.equal(isAdminConsentError({ code: "consent_required", message: "" }), true);
  assert.equal(isAdminConsentError({ message: "Need admin approval" }), true);
  assert.equal(isAdminConsentError({ code: "network", message: "Could not reach Microsoft sign-in (ENOTFOUND)." }), false);
  assert.equal(isAdminConsentError({ message: "The sign-in did not finish." }), false);
  assert.equal(isAdminConsentError(undefined), false);
});

test("every image store keeps the newest few within one byte limit", () => {
  const directory = temporaryFolder("orion-images-");
  const store = createImageStore({ kind: "cua-screens", file: "screen", directory, keep: 3, maxBytes: 10 });
  const first = store.save(Buffer.from("1234"), "png");
  assert.match(basename(dirname(first)), new RegExp(`^orion-cua-screens-${process.pid}-[A-Za-z0-9]{6}$`));
  assert.match(basename(first), /^screen-1\.png$/);
  const second = store.save(Buffer.from("1234"), "jpg");
  // 12 bytes is over the limit: the oldest goes.
  const third = store.save(Buffer.from("1234"), "png");
  assert.deepEqual([first, second, third].map((path) => existsSync(path)), [false, true, true]);
  // An image larger than the limit is still kept, alone.
  const big = store.save(Buffer.alloc(20), "png");
  assert.deepEqual([second, third, big].map((path) => existsSync(path)), [false, false, true]);
  const counted = createImageStore({ kind: "browser-pages", directory });
  const paths = Array.from({ length: MAX_IMAGES + 2 }, () => counted.save(Buffer.from("x"), "png"));
  assert.equal(paths.filter((path) => existsSync(path)).length, MAX_IMAGES);
  store.dispose(); counted.dispose();
  assert.deepEqual(readdirSync(directory), []);
  assert.throws(() => createImageStore({ kind: "../up" }), /lowercase words/);
});

test("folders of a kind whose process is gone are removed; other kinds stay", () => {
  const directory = temporaryFolder("orion-images-");
  // Include both earlier product names when pruning retired folders.
  for (const name of ["edith-cua-screens-4343-AbC123", "orion-cua-screens-4343-XyZ789", "wingman-cua-screens-4343-AbC123",
    "wingman-browser-pages-4343-AbC123", "edith-browser-pages-4343-AbC123", "orion-browser-pages-4343-AbC123",
    "edith-cua-screens-4343-toolong1", "edith-cua-AbC123", "other-cua-screens-4343-AbC123"]) mkdirSync(join(directory, name));
  pruneStaleImageFolders("cua-screens", directory, { pid: 1, alive: () => false });
  assert.deepEqual(readdirSync(directory).sort(), ["edith-browser-pages-4343-AbC123", "edith-cua-AbC123", "edith-cua-screens-4343-toolong1",
    "orion-browser-pages-4343-AbC123", "other-cua-screens-4343-AbC123", "wingman-browser-pages-4343-AbC123"]);
});

// The computer tool is gone (27.1, #828); what 6.x left behind still goes (#768).
test("screenshot folders of the retired Cua driver are removed; fresh, running and other folders stay", () => {
  const directory = temporaryFolder("orion-images-");
  const names = ["edith-cua-screens-4343-AbC123", "edith-cua-screens-4444-AbC123", "edith-cua-OldOne", "edith-cua-NewOne", "edith-browser-pages-4343-AbC123"];
  for (const name of names) mkdirSync(join(directory, name));
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
  utimesSync(join(directory, "edith-cua-OldOne"), twoDaysAgo, twoDaysAgo);
  pruneRetiredCuaFolders(directory, { pid: 1, alive: (owner) => owner === 4444 });
  assert.deepEqual(readdirSync(directory).sort(), ["edith-browser-pages-4343-AbC123", "edith-cua-NewOne", "edith-cua-screens-4444-AbC123"]);
});
