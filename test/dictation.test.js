import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadModel, modelBaseUrl, modelInstalled, modelPaths, modelSize, readModelManifest, removeModel, validateModelManifest } from "../src/dictation/model.js";
import { createTranscriber, forkNodeWorker, MAX_SECONDS, SAMPLE_RATE, validateSamples } from "../src/dictation/transcriber.js";
import { createDictationController, dictationSupported, microphonePermissions, workerEnvironment } from "../src/desktop/dictation.js";
import { insertDictation, joinChunks } from "../src/desktop/renderer/dictation-recorder.js";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const temp = () => mkdtempSync(join(tmpdir(), "edith-dictation-"));
const FAKE_ENGINE = fileURLToPath(new URL("./fixtures/dictation-engine.cjs", import.meta.url));

// A small manifest whose "model" files are served by a fake transport.
function fakeModel(contents = { "encoder.onnx": "encoder bytes", "decoder.onnx": "decoder", "joiner.onnx": "joiner", "tokens.txt": "<unk> 0\n" }) {
  const files = Object.entries(contents).map(([file, text]) => ({ file, size: Buffer.byteLength(text), sha256: sha256(text) }));
  const manifest = validateModelManifest({ id: "test-model", name: "Test model", license: "Test license", sampleRate: 16000,
    roles: { encoder: "encoder.onnx", decoder: "decoder.onnx", joiner: "joiner.onnx", tokens: "tokens.txt" }, files });
  const requests = [];
  const served = { ...contents };
  const downloads = { retrieve: async (url, onChunk) => {
    requests.push(url);
    const name = url.split("/").pop();
    if (!(name in served)) throw new Error(`404 ${name}`);
    onChunk(Buffer.from(served[name]));
  } };
  return { manifest, downloads, requests, served };
}

test("the committed Parakeet manifest is valid and names all four model files", () => {
  const manifest = readModelManifest();
  assert.equal(manifest.id, "parakeet-unified-en-0.6b-int8");
  assert.equal(manifest.sampleRate, SAMPLE_RATE);
  assert.deepEqual(Object.keys(manifest.roles).sort(), ["decoder", "encoder", "joiner", "tokens"]);
  assert.ok(modelSize(manifest) > 600_000_000);
  assert.equal(modelBaseUrl(manifest, {}), "https://agent.ascii.computer/content/models/parakeet-unified-en-0.6b-int8/");
  assert.equal(modelBaseUrl(manifest, { EDITH_UPDATE_URL: "http://127.0.0.1:9/c" }), "http://127.0.0.1:9/c/models/parakeet-unified-en-0.6b-int8/");
});

test("a model manifest with a bad hash, path or missing role is refused", () => {
  const { manifest } = fakeModel();
  const broken = changes => () => validateModelManifest({ ...manifest, ...changes });
  assert.throws(broken({ files: manifest.files.map((entry, index) => (index ? entry : { ...entry, sha256: "abc" })) }), /invalid values/);
  assert.throws(broken({ files: manifest.files.map((entry, index) => (index ? entry : { ...entry, file: "../encoder.onnx" })) }), /invalid values/);
  assert.throws(broken({ roles: { ...manifest.roles, joiner: "missing.onnx" } }), /invalid values/);
  assert.throws(broken({ id: "Has Spaces" }), /invalid values/);
});

test("downloading the model verifies every file, reports progress and marks it installed", async () => {
  const directory = temp();
  try {
    const { manifest, downloads } = fakeModel();
    assert.equal(modelInstalled(manifest, directory), false);
    const progress = [];
    await downloadModel(manifest, { directory, baseUrl: "https://example.test/models/test-model/", downloads, onProgress: value => progress.push(value) });
    assert.equal(modelInstalled(manifest, directory), true);
    assert.deepEqual(progress.at(-1), { received: modelSize(manifest), total: modelSize(manifest) });
    assert.equal(readFileSync(modelPaths(manifest, directory).tokens, "utf8"), "<unk> 0\n");
    // A changed file on disk means the model is no longer installed.
    writeFileSync(join(directory, "joiner.onnx"), "joiner!!");
    assert.equal(modelInstalled(manifest, directory), false);
    removeModel(manifest, directory);
    assert.equal(existsSync(directory), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a tampered model file is deleted and nothing is marked installed; a retry fetches only what is missing", async () => {
  const directory = temp();
  try {
    const { manifest, downloads, requests, served } = fakeModel();
    served["joiner.onnx"] = "jOiner";
    await assert.rejects(downloadModel(manifest, { directory, baseUrl: "https://example.test/m/", downloads }), /joiner\.onnx did not match/);
    assert.equal(existsSync(join(directory, "joiner.onnx")), false);
    assert.equal(modelInstalled(manifest, directory), false);
    served["joiner.onnx"] = "joiner";
    requests.length = 0;
    await downloadModel(manifest, { directory, baseUrl: "https://example.test/m/", downloads });
    assert.deepEqual(requests, ["https://example.test/m/joiner.onnx", "https://example.test/m/tokens.txt"]);
    assert.equal(modelInstalled(manifest, directory), true);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("recordings must be 16 kHz samples within the length limits", () => {
  assert.throws(() => validateSamples([0, 0, 0]), /16 kHz samples/);
  assert.throws(() => validateSamples(new Float32Array(100)), /too short/);
  assert.throws(() => validateSamples(new Float32Array(SAMPLE_RATE * MAX_SECONDS + 1)), /at most 5 minutes/);
  const bad = new Float32Array(SAMPLE_RATE); bad[10] = Number.NaN;
  assert.throws(() => validateSamples(bad), /invalid samples/);
  assert.equal(validateSamples(new Float32Array(SAMPLE_RATE)).length, SAMPLE_RATE);
});

const recording = (first = 0, seconds = 1) => { const samples = new Float32Array(SAMPLE_RATE * seconds); samples[0] = first; return samples; };
const fakeWorker = () => forkNodeWorker({ env: { ...process.env, EDITH_DICTATION_ENGINE: FAKE_ENGINE } });

test("the dictation process transcribes, keeps the model loaded, and reports a failed decode", async () => {
  const transcriber = createTranscriber({ paths: { encoder: "e", decoder: "d", joiner: "j", tokens: "t" }, fork: fakeWorker, threads: 1 });
  try {
    assert.equal(await transcriber.transcribe(recording()), "heard 16000 samples at 16000 with nemo_transducer (load 1)");
    assert.equal(await transcriber.transcribe(recording(0, 2)), "heard 32000 samples at 16000 with nemo_transducer (load 1)");
    await assert.rejects(transcriber.transcribe(recording(1)), /decoder failed/);
    assert.equal(transcriber.running, true);
  } finally { transcriber.dispose(); }
  assert.equal(transcriber.running, false);
});

test("a crashed dictation process fails its request and the next one starts a fresh process", async () => {
  const transcriber = createTranscriber({ paths: { encoder: "e", decoder: "d", joiner: "j", tokens: "t" }, fork: fakeWorker, threads: 1 });
  try {
    await assert.rejects(transcriber.transcribe(recording(1.25)), /stopped unexpectedly \(exit code 3\)/);
    assert.equal(transcriber.running, false);
    assert.match(await transcriber.transcribe(recording()), /^heard 16000 samples .*\(load 1\)$/);
  } finally { transcriber.dispose(); }
});

test("the dictation process is ended after it has been idle", async () => {
  const timers = [];
  const killed = [];
  const fork = () => {
    let handler;
    return { send: message => setImmediate(() => handler({ id: message.id, text: "ok" })), onMessage: h => { handler = h; }, onExit: () => {}, kill: () => killed.push(true) };
  };
  const transcriber = createTranscriber({ paths: {}, fork, idleMs: 1234, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {} });
  assert.equal(await transcriber.transcribe(recording()), "ok");
  const idle = timers.find(timer => timer.ms === 1234);
  assert.ok(idle);
  idle.fn();
  assert.equal(killed.length, 1);
  assert.equal(transcriber.running, false);
});

test("the controller downloads in the background, refuses dictation before it is installed, and removes the model", async () => {
  const directory = temp();
  try {
    const { manifest, downloads } = fakeModel();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const transcribed = [];
    const controller = createDictationController({ manifest, directory, downloads, supported: true,
      download: async (...args) => { await gate; return downloadModel(...args); },
      transcriberFor: () => ({ transcribe: async samples => { transcribed.push(samples.length); return "hello there"; }, dispose() {} }) });
    await assert.rejects(controller.transcribe(recording()), /Download the dictation model first/);
    const started = controller.download();
    assert.equal(started.phase, "downloading");
    assert.equal(started.installed, false);
    assert.throws(() => controller.remove(), /Cancel the download first/);
    release();
    for (let tries = 0; controller.view().phase === "downloading" && tries < 100; tries++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(controller.view().phase, "idle");
    assert.equal(controller.view().installed, true);
    assert.equal(await controller.transcribe(recording()), "hello there");
    assert.deepEqual(transcribed, [SAMPLE_RATE]);
    assert.equal(controller.remove().installed, false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a cancelled download goes back to idle without an error", async () => {
  const directory = temp();
  try {
    const { manifest, downloads } = fakeModel();
    const controller = createDictationController({ manifest, directory, downloads, supported: true,
      download: (_manifest, { signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled")))) });
    controller.download();
    controller.cancel();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual([controller.view().phase, controller.view().error], ["idle", ""]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("dictation is offered only where sherpa-onnx's package for this platform is installed", () => {
  const resolve = names => name => { if (!names.includes(name)) throw new Error("not found"); return name; };
  assert.equal(dictationSupported({ platform: "win32", arch: "x64", resolve: resolve(["sherpa-onnx-node", "sherpa-onnx-win-x64/package.json"]) }), true);
  assert.equal(dictationSupported({ platform: "linux", arch: "arm64", resolve: resolve(["sherpa-onnx-node", "sherpa-onnx-win-x64/package.json"]) }), false);
  const controller = createDictationController({ manifest: fakeModel().manifest, directory: temp(), supported: false });
  assert.throws(() => controller.download(), /not available on this computer/);
  assert.equal(controller.view().supported, false);
});

test("only EDITH's own page gets the microphone, only for audio, and only while dictation is ready", () => {
  const contents = {};
  const page = "file:///C:/EDITH/src/desktop/dist/index.html";
  let ready = true;
  const permissions = microphonePermissions({ contents: () => contents, page, allowed: () => ready });
  const ask = (requester, permission, details) => { let answer; permissions.request(requester, permission, value => { answer = value; }, details); return answer; };
  assert.equal(ask(contents, "media", { mediaTypes: ["audio"], requestingUrl: page }), true);
  assert.equal(ask(contents, "media", { mediaTypes: ["audio", "video"], requestingUrl: page }), false);
  assert.equal(ask(contents, "media", { mediaTypes: ["video"], requestingUrl: page }), false);
  assert.equal(ask(contents, "media", { mediaTypes: [], requestingUrl: page }), false);
  assert.equal(ask(contents, "media", { mediaTypes: ["audio"], requestingUrl: "https://example.com/" }), false);
  assert.equal(ask({}, "media", { mediaTypes: ["audio"], requestingUrl: page }), false);
  assert.equal(ask(contents, "notifications", { requestingUrl: page }), false);
  assert.equal(permissions.check(contents, "media", "file:///", { mediaType: "audio" }), true);
  assert.equal(permissions.check(contents, "media", "file:///", { mediaType: "video" }), false);
  assert.equal(permissions.check(null, "media", "file:///", { mediaType: "audio" }), false);
  ready = false;
  assert.equal(ask(contents, "media", { mediaTypes: ["audio"], requestingUrl: page }), false);
  assert.equal(permissions.check(contents, "media", "file:///", { mediaType: "audio" }), false);
});

test("dictated words go where the cursor is, spaced from the words around them", () => {
  assert.deepEqual(insertDictation("", 0, 0, " Hello there. "), { text: "Hello there.", caret: 12 });
  assert.deepEqual(insertDictation("Please", 6, 6, "call Ana."), { text: "Please call Ana.", caret: 16 });
  assert.deepEqual(insertDictation("Say  today", 4, 4, "hi"), { text: "Say hi today", caret: 6 });
  assert.deepEqual(insertDictation("Email Bob.", 6, 9, "Ana"), { text: "Email Ana.", caret: 9 });
  assert.deepEqual(insertDictation("Hi", 2, 2, "   "), { text: "Hi", caret: 2 });
  assert.deepEqual(insertDictation("Hi", undefined, undefined, "there"), { text: "Hi there", caret: 8 });
});

test("recorded chunks are joined and cut at the length limit", () => {
  const chunks = [new Float32Array([1, 2]), new Float32Array([3, 4, 5]), new Float32Array([6])];
  assert.deepEqual([...joinChunks(chunks)], [1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...joinChunks(chunks, 4)], [1, 2, 3, 4]);
  assert.equal(joinChunks([]).length, 0);
});

test("prepare starts the dictation process and loads the model before the recording arrives", async () => {
  const transcriber = createTranscriber({ paths: { encoder: "e", decoder: "d", joiner: "j", tokens: "t" }, fork: fakeWorker, threads: 1 });
  try {
    assert.equal(transcriber.running, false);
    transcriber.prepare();
    assert.equal(transcriber.running, true);
    assert.equal(await transcriber.transcribe(recording()), "heard 16000 samples at 16000 with nemo_transducer (load 1)");
  } finally { transcriber.dispose(); }
  const controller = createDictationController({ manifest: fakeModel().manifest, directory: temp(), supported: true });
  assert.equal(controller.prepare(), false, "nothing to load before the model is installed");
});

test("on Linux and macOS the dictation process finds the addon's libraries through the library path", () => {
  const resolve = name => `/app/node_modules/${name}`;
  assert.equal(workerEnvironment({ env: { A: "1" }, platform: "linux", arch: "x64", resolve }).LD_LIBRARY_PATH, "/app/node_modules/sherpa-onnx-linux-x64");
  assert.equal(workerEnvironment({ env: { DYLD_LIBRARY_PATH: "/x" }, platform: "darwin", arch: "arm64", resolve }).DYLD_LIBRARY_PATH, "/app/node_modules/sherpa-onnx-darwin-arm64:/x");
  const env = { A: "1" };
  assert.equal(workerEnvironment({ env, platform: "win32", arch: "x64", resolve }), env);
});
