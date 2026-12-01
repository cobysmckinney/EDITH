import test from "node:test";
import assert from "node:assert/strict";
import { planRelease, expiryWarnings, fetchManifest } from "../scripts/release-plan.js";

const commit = "0123456789abcdef0123456789abcdef01234567";
const served = { commit: commit.slice(0, 12) };
const other = { commit: "fedcba987654" };

test("a nightly is cut from next unless either channel already serves the commit (#540)", () => {
  const plan = planRelease({ event: "schedule", commit, manifests: { stable: other, beta: other }, today: "20261201" });
  assert.deepEqual([plan.tag, plan.channel, plan.publish], ["nightly-20261201", "beta", true]);
  // Published by hand to stable without a tag: not republished to beta.
  const handPublished = planRelease({ event: "schedule", commit, manifests: { stable: served, beta: other }, today: "20261201" });
  assert.deepEqual([handPublished.tag, handPublished.publish], ["", false]);
  assert.match(handPublished.reason, /already released on stable/);
  assert.equal(planRelease({ event: "workflow_dispatch", commit, manifests: { stable: null, beta: served }, today: "20261201" }).publish, false);
  // A second nightly the same day gets the commit in its name.
  const again = planRelease({ event: "schedule", commit, manifests: { stable: null, beta: null }, today: "20261201", tagTaken: tag => tag === "nightly-20261201" });
  assert.equal(again.tag, "nightly-20261201-0123456");
});

test("a pushed tag publishes its channel, or only records a release published by hand (#540)", () => {
  const stable = planRelease({ event: "push", refName: "v6.2.0", commit, manifests: { stable: other, beta: served } });
  assert.deepEqual([stable.tag, stable.channel, stable.publish], ["v6.2.0", "stable", true]);
  // Tagging 6.1.1 after publishing it by hand with --sign must not rebuild it unsigned.
  const recorded = planRelease({ event: "push", refName: "v6.1.1", commit, manifests: { stable: served, beta: other } });
  assert.deepEqual([recorded.channel, recorded.publish], ["stable", false]);
  const nightly = planRelease({ event: "push", refName: "nightly-20261201", commit, manifests: { stable: null, beta: other } });
  assert.deepEqual([nightly.channel, nightly.publish], ["beta", true]);
});

test("a manifest within 30 days of expiring, or past it, is reported (#546)", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  const manifests = {
    stable: { expires: "2026-12-15T00:00:00Z" },
    beta: { expires: "2027-05-01T00:00:00Z" },
  };
  assert.deepEqual(expiryWarnings(manifests, now), ["channels/stable.json expires in 14 days (2026-12-15): publish a stable release before then."]);
  assert.match(expiryWarnings({ stable: { expires: "2026-11-01T00:00:00Z" }, beta: null }, now)[0], /expired on 2026-11-01/);
  assert.deepEqual(expiryWarnings({ stable: null, beta: {} }, now), []);
});

test("a channel never published is null; an unreachable server stops the run", async () => {
  const answer = status => async () => new Response(status === 200 ? JSON.stringify(served) : "", { status });
  assert.deepEqual(await fetchManifest("https://example.test/content/", "stable", answer(200)), served);
  assert.equal(await fetchManifest("https://example.test/content/", "beta", answer(404)), null);
  await assert.rejects(fetchManifest("https://example.test/content/", "beta", answer(503)), /answered 503/);
});
