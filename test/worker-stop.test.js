import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { workerStop } from "../src/worker-stop.js";

for (const phase of ["starting", "online", "stalled", "exited"]) {
  test(`worker termination during ${phase} state`, (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const worker = new EventEmitter();
    worker.terminate = t.mock.fn(async () => 1);
    const stop = workerStop(worker);
    if (phase === "online") worker.emit("online");
    stop();
    stop();
    assert.equal(worker.terminate.mock.callCount(), phase === "online" ? 1 : 0);
    if (phase === "exited") worker.emit("exit", 1);
    if (phase === "starting") {
      worker.emit("online");
      assert.equal(worker.terminate.mock.callCount(), 1);
    }
    t.mock.timers.tick(1_000);
    assert.equal(worker.terminate.mock.callCount(), phase === "exited" ? 0 : 1);
    worker.emit("online");
    stop();
    assert.equal(worker.terminate.mock.callCount(), phase === "exited" ? 0 : 1);
  });
}
