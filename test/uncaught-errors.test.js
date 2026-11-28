import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { describeUncaughtError, keepRunningOnUncaughtErrors } from "../src/desktop/uncaught-errors.js";

const moduleUrl = new URL("../src/desktop/uncaught-errors.js", import.meta.url).href;

test("an uncaught error is described with its stack and where it came from", () => {
  const error = new Error("boom");
  const thrown = describeUncaughtError(error, "uncaughtException");
  assert.match(thrown, /^Wingman desktop: exception nothing caught in the main process; it keeps running\.\n/);
  assert.ok(thrown.includes(error.stack));
  assert.match(describeUncaughtError(new Error("no"), "unhandledRejection"), /promise rejection nothing handled/);
  assert.match(describeUncaughtError("plain text", "uncaughtException"), /\nplain text\n$/);
});

test("the description is bounded and never throws", () => {
  const huge = new Error("x".repeat(100_000));
  assert.ok(describeUncaughtError(huge, "uncaughtException").length < 5_000);
  const hostile = { toString() { throw new Error("no description"); } };
  assert.match(describeUncaughtError(hostile, "uncaughtException"), /could not be described/);
});

test("the handler writes the error, is installed once and survives a failing writer", () => {
  const target = new EventEmitter();
  const written = [];
  keepRunningOnUncaughtErrors({ target, write: (text) => written.push(text) });
  keepRunningOnUncaughtErrors({ target, write: (text) => written.push(`second ${text}`) });
  assert.equal(target.listenerCount("uncaughtException"), 1);
  target.emit("uncaughtException", new Error("first"), "uncaughtException");
  assert.equal(written.length, 1);
  assert.match(written[0], /Error: first/);

  const failing = new EventEmitter();
  keepRunningOnUncaughtErrors({ target: failing, write: () => { throw new Error("stderr closed"); } });
  assert.doesNotThrow(() => failing.emit("uncaughtException", new Error("second"), "uncaughtException"));
});

// Without a handler Node ends the process and Electron stops it behind a
// modal box (#342); with it, timers keep running and the process exits normally.
test("a process with the handler keeps running after an uncaught throw and an unhandled rejection", () => {
  const script = `
    const { keepRunningOnUncaughtErrors } = await import(${JSON.stringify(moduleUrl)});
    keepRunningOnUncaughtErrors();
    setTimeout(() => { throw new Error("thrown in a timer"); }, 0);
    setTimeout(() => { Promise.reject(new Error("rejected in a timer")); }, 10);
    setTimeout(() => { console.log("still running"); }, 100);
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "still running");
  assert.match(run.stderr, /exception nothing caught[^]*thrown in a timer/);
  assert.match(run.stderr, /promise rejection nothing handled[^]*rejected in a timer/);
});
