// Turns recorded speech into text with the dictation process (worker.js).
// The process starts on the first request (or on prepare(), called when a
// recording starts, so the model loads while the user speaks), keeps the
// model loaded between requests, and is ended after IDLE_MS without one,
// which frees its memory.
// Requests run one at a time in the order they arrive.
import { fork as forkChild } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

export const SAMPLE_RATE = 16000;
export const MIN_SECONDS = 0.2;
export const MAX_SECONDS = 300;
export const IDLE_MS = 5 * 60_000;
export const WORKER_PATH = fileURLToPath(new URL("./worker.js", import.meta.url));
// Loading the model takes a few seconds; decoding well under real time.
const LOAD_ALLOWANCE_MS = 90_000;
const PER_AUDIO_SECOND_MS = 2_000;

// Recorded audio as the renderer sends it: 16 kHz mono samples in [-1, 1].
export function validateSamples(samples) {
  if (!(samples instanceof Float32Array)) throw new Error("Dictation audio must be 16 kHz samples.");
  const seconds = samples.length / SAMPLE_RATE;
  if (seconds < MIN_SECONDS) throw new Error("The recording is too short to transcribe.");
  if (seconds > MAX_SECONDS) throw new Error(`A recording can be at most ${MAX_SECONDS / 60} minutes long.`);
  for (let index = 0; index < samples.length; index++) {
    const value = samples[index];
    if (!(value >= -1.5 && value <= 1.5)) throw new Error("The recording has invalid samples.");
  }
  return samples;
}

export const defaultThreads = () => Math.max(1, Math.min(4, availableParallelism() - 1));

// A Node child running worker.js (tests, and anywhere without Electron's
// utility processes). The advanced serialization keeps Float32Array intact.
export function forkNodeWorker({ env = process.env } = {}) {
  const child = forkChild(WORKER_PATH, [], { serialization: "advanced", stdio: "ignore", env, windowsHide: true });
  return {
    send: message => child.send(message),
    onMessage: handler => child.on("message", handler),
    onExit: handler => {
      child.once("error", () => handler(null));
      child.once("exit", code => handler(code));
    },
    kill: () => child.kill(),
  };
}

// paths: modelPaths() of the installed model. fork(): starts worker.js and
// returns { send, onMessage, onExit, kill }.
export function createTranscriber({ paths, fork = forkNodeWorker, idleMs = IDLE_MS, threads = defaultThreads(),
  setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let worker = null, nextId = 1, idleTimer = null;
  const pending = new Map();

  const stopIdleTimer = () => { if (idleTimer) clearTimer(idleTimer); idleTimer = null; };
  const settle = (id, outcome) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimer(request.timer);
    if (outcome.error) request.reject(new Error(outcome.error));
    else request.resolve(outcome.text);
    if (!pending.size && worker) idleTimer = setTimer(stop, idleMs);
  };
  function start() {
    const current = fork();
    current.onMessage(message => { if (worker === current && Number.isSafeInteger(message?.id)) settle(message.id, message); });
    current.onExit(code => {
      if (worker !== current) return;
      worker = null;
      stopIdleTimer();
      for (const id of [...pending.keys()]) settle(id, { error: `Dictation stopped unexpectedly (exit code ${code ?? "unknown"}). Try again.` });
    });
    return current;
  }
  function stop() {
    stopIdleTimer();
    const current = worker;
    worker = null;
    for (const id of [...pending.keys()]) settle(id, { error: "Dictation was stopped." });
    try { current?.kill(); } catch { /* the worker has already gone */ }
  }
  function send(message) {
    try { worker.send(message); }
    catch (error) {
      // The channel can close before its exit event. Reject every pending
      // decode and clear its timeout so it cannot kill a replacement worker.
      stop();
      throw error;
    }
  }

  return {
    // Starts the process and loads the model ahead of a transcribe.
    prepare() {
      if (pending.size) return;
      stopIdleTimer();
      worker ??= start();
      send({ type: "load", paths, sampleRate: SAMPLE_RATE, threads });
      idleTimer = setTimer(stop, idleMs + MAX_SECONDS * 1000);
    },
    async transcribe(samples) {
      validateSamples(samples);
      stopIdleTimer();
      worker ??= start();
      const id = nextId++;
      const seconds = samples.length / SAMPLE_RATE;
      return new Promise((resolve, reject) => {
        const timer = setTimer(() => {
          settle(id, { error: "Transcribing took too long, so it was stopped. Try a shorter recording." });
          stop();
        }, LOAD_ALLOWANCE_MS + seconds * PER_AUDIO_SECOND_MS);
        pending.set(id, { resolve, reject, timer });
        send({ id, type: "transcribe", samples, paths, sampleRate: SAMPLE_RATE, threads });
      });
    },
    get running() { return worker !== null; },
    get busy() { return pending.size > 0; },
    dispose: stop,
  };
}
