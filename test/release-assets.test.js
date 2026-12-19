// The fixed-asset releases (scripts/release-assets.js and the Release assets
// workflow, docs/github-releases-plan.md P1): their tags and file names come
// from the runtime and model pins, every file is checked before anything is
// uploaded, and a second run changes nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { removeTree } from "./helpers/fixture-home.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareRelease, CONTENT_URL, downloadTo, modelPin, modelRelease, plannedReleases, runtimePin, runtimeRelease,
  syncReleases } from "../scripts/release-assets.js";

const root = new URL("../", import.meta.url);
const workflow = readFileSync(new URL(".github/workflows/release-assets.yml", root), "utf8").replace(/\r\n/g, "\n");
const runtime = runtimePin();
const model = modelPin();
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("the runtime release's tag and asset come from electron-runtime.json", () => {
  const release = runtimeRelease();
  assert.equal(release.tag, "runtime-electron-v44.4.5-signed-8ea7670d94e5");
  assert.equal(release.tag, `runtime-electron-v${runtime.version}-signed-${runtime.sha256.slice(0, 12)}`);
  assert.deepEqual(release.assets.map(({ name, size, sha256: hash }) => ({ name, size, sha256: hash })),
    [{ name: runtime.archive, size: runtime.size, sha256: runtime.sha256 }]);
  // Today's address of the signed archive on the release tree.
  assert.equal(release.assets[0].source, "https://agent.ascii.computer/content/electron/signed-8ea7670d94e5/electron-v44.4.5-win32-x64.zip");
});

test("the model release's tag and assets come from parakeet-model.json", () => {
  const release = modelRelease();
  assert.equal(release.tag, "model-parakeet-unified-en-0.6b-int8");
  assert.equal(release.tag, `model-${model.id}`);
  assert.deepEqual(release.assets.map(({ name, size, sha256: hash }) => ({ name, size, sha256: hash })),
    model.files.map((file) => ({ name: file.file, size: file.size, sha256: file.sha256 })));
  for (const asset of release.assets) assert.equal(asset.source, `${CONTENT_URL}models/${model.id}/${asset.name}`);
});

test("the workflow names the same tags the pins give, and only its own script uploads", () => {
  for (const release of plannedReleases("both")) assert.ok(workflow.includes(release.tag), `${release.tag} is named in the workflow`);
  assert.match(workflow, /node scripts\/release-assets\.js --which "\$WHICH"/);
  assert.deepEqual(plannedReleases("runtime").map((release) => release.kind), ["runtime"]);
  assert.deepEqual(plannedReleases("model").map((release) => release.kind), ["model"]);
  assert.throws(() => plannedReleases("everything"), /--which/);
});

test("the workflow runs only by hand, with contents: write and actions pinned by commit", () => {
  const on = workflow.slice(workflow.indexOf("\non:\n"), workflow.indexOf("\npermissions:"));
  assert.match(on, /^\s+workflow_dispatch:/m);
  assert.doesNotMatch(on, /^\s+(push|pull_request|pull_request_target|schedule|workflow_run|release):/m);
  for (const choice of ["both", "runtime", "model"]) assert.match(on, new RegExp(`^\\s+- ${choice}$`, "m"));
  const permissions = [...workflow.matchAll(/^(\s*)permissions:\n((?:\1  .+\n)+)/gm)].map((match) => match[2].trim());
  assert.deepEqual(permissions, ["contents: write"]);
  const uses = [...workflow.matchAll(/uses:\s*(\S+)/g)].map((match) => match[1]);
  assert.ok(uses.length > 0);
  for (const action of uses) assert.match(action, /^actions\/[a-z-]+@[0-9a-f]{40}$/, `${action} is a GitHub action pinned by full commit SHA`);
  assert.doesNotMatch(workflow, /secrets\./, "the workflow's own token is enough");
  assert.match(workflow, /persist-credentials: false/);
});

const asset = (name, bytes) => ({ name, size: bytes.length, sha256: sha256(bytes) });

test("an existing asset is compared by size and digest; a stray or different one is a problem", () => {
  const planned = { tag: "model-x", assets: [{ ...asset("a.bin", Buffer.from("a")), source: `${CONTENT_URL}a` }, { ...asset("b.bin", Buffer.from("bb")), source: `${CONTENT_URL}b` }] };
  const [a, b] = planned.assets;
  assert.deepEqual(compareRelease(planned, null).missing, planned.assets);
  const good = { draft: false, prerelease: true, assets: [
    { id: 1, name: "a.bin", size: a.size, digest: `sha256:${a.sha256}`, state: "uploaded" },
    { id: 2, name: "b.bin", size: b.size, digest: `sha256:${b.sha256}`, state: "uploaded" }] };
  assert.deepEqual(compareRelease(planned, good), { problems: [], missing: [], unverified: [] });
  const partial = { ...good, draft: true, assets: [good.assets[0]] };
  assert.deepEqual(compareRelease(planned, partial).missing, [b]);
  const noDigest = { ...good, assets: [good.assets[0], { ...good.assets[1], digest: null }] };
  assert.deepEqual(compareRelease(planned, noDigest).unverified.map((entry) => entry.name), ["b.bin"]);
  const wrongDigest = { ...good, assets: [good.assets[0], { ...good.assets[1], digest: `sha256:${"0".repeat(64)}` }] };
  assert.equal(compareRelease(planned, wrongDigest).problems.length, 1);
  const wrongSize = { ...good, assets: [good.assets[0], { ...good.assets[1], size: 3 }] };
  assert.equal(compareRelease(planned, wrongSize).problems.length, 1);
  const stray = { ...good, assets: [...good.assets, { id: 3, name: "c.bin", size: 1, digest: null, state: "uploaded" }] };
  assert.match(compareRelease(planned, stray).problems.join("\n"), /c\.bin/);
  assert.match(compareRelease(planned, { ...good, prerelease: false }).problems.join("\n"), /pre-release/);
});

// A fake gh over a fake set of releases, and downloads served from memory.
function fakeGitHub(releases, served) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    if (args[0] === "api") {
      return [...releases.values()].map((release) => JSON.stringify(release)).join("\n");
    }
    const [, command, tag] = args;
    const files = args.filter((arg) => arg.includes("release-assets-") && !arg.startsWith("--"));
    if (command === "create") {
      releases.set(tag, { tag, draft: true, prerelease: true, assets: [] });
    }
    if (command === "create" || command === "upload") {
      const release = releases.get(tag);
      for (const path of files) {
        const bytes = readFileSync(path);
        release.assets.push({ id: release.assets.length + 1, name: path.split(/[\\/]/).at(-1), size: bytes.length, digest: `sha256:${sha256(bytes)}`, state: "uploaded" });
      }
    }
    if (command === "edit") Object.assign(releases.get(tag), { draft: false });
    return "";
  };
  const download = async (url, path) => {
    if (!served.has(url)) throw new Error(`${url} answered HTTP 404.`);
    writeFileSync(path, served.get(url));
  };
  return { gh, calls, download };
}

const mutating = (calls) => calls.filter((args) => args[0] === "release" && ["create", "upload", "edit", "delete"].includes(args[1]));

test("a missing release is created as a draft from checked files, then published as a pre-release that is never latest", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "release-assets-"));
  t.after(() => removeTree(work));
  writeFileSync(join(work, "notes.txt"), "keep");
  // The fake serves bytes whose size and hash are written into a pin.
  const bytes = Buffer.from("runtime archive");
  const pinned = { ...runtime, size: bytes.length, sha256: sha256(bytes) };
  const release = runtimeRelease(pinned);
  const served = new Map([[release.assets[0].source, bytes]]);
  const { gh, calls, download } = fakeGitHub(new Map(), served);
  const results = await syncReleasesWith({ which: "runtime", work, gh, download, pins: { runtime: pinned } });
  assert.deepEqual(readdirSync(work), ["notes.txt"]);
  assert.equal(readFileSync(join(work, "notes.txt"), "utf8"), "keep");
  assert.deepEqual(results.map(({ created, published }) => ({ created, published })), [{ created: true, published: true }]);
  const create = calls.find((args) => args[1] === "create");
  assert.ok(create.includes("--draft") && create.includes("--prerelease") && create.includes("--latest=false"));
  const edit = calls.find((args) => args[1] === "edit");
  assert.ok(edit.includes("--draft=false") && edit.includes("--prerelease") && edit.includes("--latest=false"));

  // Run again: nothing to do, nothing changed.
  calls.length = 0;
  await syncReleasesWith({ which: "runtime", work, gh, download, pins: { runtime: pinned } });
  assert.deepEqual(mutating(calls), []);
});

test("a downloaded file that does not match its pin stops the run before anything is uploaded", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "release-assets-"));
  t.after(() => removeTree(work));
  const bytes = Buffer.from("runtime archive");
  const pinned = { ...runtime, size: bytes.length, sha256: sha256(bytes) };
  const tampered = Buffer.from("runtime archivX");
  const served = new Map([[runtimeRelease(pinned).assets[0].source, tampered]]);
  const { gh, calls, download } = fakeGitHub(new Map(), served);
  await assert.rejects(syncReleasesWith({ which: "runtime", work, gh, download, pins: { runtime: pinned } }), /does not match its pin .*; nothing was uploaded/);
  assert.deepEqual(readdirSync(work), [], "a failed verification leaves no download");
  assert.deepEqual(mutating(calls), []);
});

test("an existing release with a mismatching asset fails and changes nothing", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "release-assets-"));
  t.after(() => removeTree(work));
  const bytes = Buffer.from("runtime archive");
  const pinned = { ...runtime, size: bytes.length, sha256: sha256(bytes) };
  const release = runtimeRelease(pinned);
  const releases = new Map([[release.tag, { tag: release.tag, draft: false, prerelease: true,
    assets: [{ id: 1, name: runtime.archive, size: bytes.length, digest: `sha256:${"1".repeat(64)}`, state: "uploaded" }] }]]);
  const { gh, calls, download } = fakeGitHub(releases, new Map([[release.assets[0].source, bytes]]));
  await assert.rejects(syncReleasesWith({ which: "runtime", work, gh, download, pins: { runtime: pinned } }), /Nothing was changed/);
  assert.deepEqual(mutating(calls), []);
});

test("a draft left by an interrupted run gets its missing assets, then is published", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "release-assets-"));
  t.after(() => removeTree(work));
  const first = Buffer.from("encoder"), second = Buffer.from("tokens");
  const pinned = { ...model, files: [{ file: "encoder.int8.onnx", ...sizeAndHash(first) }, { file: "tokens.txt", ...sizeAndHash(second) }] };
  const release = modelRelease(pinned);
  const releases = new Map([[release.tag, { tag: release.tag, draft: true, prerelease: true,
    assets: [{ id: 1, name: "encoder.int8.onnx", size: first.length, digest: `sha256:${sha256(first)}`, state: "uploaded" }] }]]);
  const served = new Map(release.assets.map((entry, index) => [entry.source, [first, second][index]]));
  const { gh, calls, download } = fakeGitHub(releases, served);
  const [result] = await syncReleasesWith({ which: "model", work, gh, download, pins: { model: pinned } });
  assert.deepEqual(result.uploaded, ["tokens.txt"]);
  assert.equal(result.published, true);
  assert.equal(calls.filter((args) => args[1] === "create").length, 0);
  assert.equal(releases.get(release.tag).draft, false);
});

test("downloads refuse anything over the pinned size", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "release-assets-"));
  t.after(() => removeTree(work));
  const fetchImpl = async () => new Response(Buffer.from("0123456789"));
  await assert.rejects(downloadTo("https://agent.ascii.computer/content/x", join(work, "x"), 4, { fetchImpl }), /larger than its pin/);
  await downloadTo("https://agent.ascii.computer/content/x", join(work, "y"), 10, { fetchImpl });
  assert.equal(readFileSync(join(work, "y"), "utf8"), "0123456789");
  await assert.rejects(downloadTo("http://agent.ascii.computer/content/x", join(work, "z"), 10, { fetchImpl }), /not an HTTPS address/);
});

function sizeAndHash(bytes) { return { size: bytes.length, sha256: sha256(bytes) }; }

// syncReleases with pins given in place of the files in the repository.
function syncReleasesWith({ pins, ...options }) {
  return syncReleases({ ...options, pins, log: () => {} });
}
