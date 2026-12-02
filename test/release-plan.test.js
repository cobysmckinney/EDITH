import test from "node:test";
import assert from "node:assert/strict";
import { planRelease, expiryWarnings, fetchManifest, overtakenByStable, tagChannel } from "../scripts/release-plan.js";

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

// #682: the vendored bundle's tag starts with "v" too.
test("only v<version> and nightly-* tags are releases; a vendored-v* tag is neither channel's", () => {
  assert.equal(tagChannel("v6.3.0"), "stable");
  assert.equal(tagChannel("nightly-20261201-0123456"), "beta");
  for (const tag of ["vendored-v6.3.0", "", "next"]) {
    assert.throws(() => planRelease({ event: "push", refName: tag, commit, manifests: { stable: null, beta: null } }), /is not a release tag/, tag);
  }
});

// #682: beta copies run whichever of beta and stable was released later, so
// the install check after such an upload would install stable and fail.
test("a commit the live stable release is not older than is not published to beta", () => {
  const stable = { commit: "fedcba987654", releasedAt: "2026-12-01T12:00:00-08:00" };
  const older = "2026-12-01T19:59:59+00:00", newer = "2026-12-01T20:00:01+00:00";
  const nightly = (commitDate, manifests = { stable, beta: null }) => planRelease({ event: "schedule", commit, commitDate, manifests, today: "20261202" });
  assert.deepEqual([nightly(older).tag, nightly(older).publish], ["", false]);
  assert.match(nightly(older).reason, /^Nothing to publish: next 0123456789ab is from 2026-12-01T19:59:59\+00:00, not later than the live stable release \(2026-12-01T12:00:00-08:00\)/);
  assert.equal(nightly("2026-12-01T20:00:00+00:00").publish, false, "the same moment: stable wins, as in the updater");
  assert.deepEqual([nightly(newer).tag, nightly(newer).publish], ["nightly-20261202", true]);
  assert.equal(nightly(older, { stable: null, beta: null }).publish, true, "no stable release yet");
  assert.equal(nightly(undefined).publish, true, "without the commit's date nothing changes");
  // An existing nightly tag given by hand stops the run instead: nothing is recorded as published.
  assert.throws(() => planRelease({ event: "push", refName: "nightly-20261201", commit, commitDate: older, manifests: { stable, beta: null } }), /not later than the live stable release/);
  assert.equal(planRelease({ event: "push", refName: "nightly-20261201", commit, commitDate: newer, manifests: { stable, beta: null } }).publish, true);
  // Stable itself, and a beta of the commit stable serves, are not affected.
  assert.equal(planRelease({ event: "push", refName: "v6.3.0", commit, commitDate: older, manifests: { stable, beta: null } }).publish, true);
  assert.equal(overtakenByStable({ commit, commitDate: older, manifests: { stable: { ...stable, commit: commit.slice(0, 12) } } }), null);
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
