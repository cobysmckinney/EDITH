// The dictation process: loads sherpa-onnx (a native addon) and the speech
// model once, then turns 16 kHz mono samples into text. It runs apart from
// Wingman (an Electron utility process, or a Node child in tests) so a native
// crash or the model's ~1 GB of memory never lands in the main process; the
// host (transcriber.js) ends it when dictation has been idle a while.
//
// Messages in:  { type: "load", paths, sampleRate, threads } (no reply; a
//               failure shows on the next transcribe)
//               { id, type: "transcribe", samples: Float32Array, paths, sampleRate, threads }
// Messages out: { id, text } or { id, error }
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
// Electron's utility process has parentPort; a forked Node child has process.send.
const port = process.parentPort;
const send = message => (port ? port.postMessage(message) : process.send(message));
const onMessage = handler => (port ? port.on("message", event => handler(event.data)) : process.on("message", handler));

let recognizer = null;
let loaded = null;
// WINGMAN_TEST_DICTATION_ENGINE: a module with the same OfflineRecognizer API, so
// tests can run this process without the native addon or a model.
const engine = () => require(process.env.WINGMAN_TEST_DICTATION_ENGINE || "sherpa-onnx-node");

async function recognizerFor({ paths, sampleRate, threads }) {
  const key = JSON.stringify({ paths, sampleRate, threads });
  if (recognizer && loaded === key) return recognizer;
  recognizer = await engine().OfflineRecognizer.createAsync({
    featConfig: { sampleRate, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: paths.encoder, decoder: paths.decoder, joiner: paths.joiner },
      tokens: paths.tokens, numThreads: threads, provider: "cpu", debug: 0, modelType: "nemo_transducer",
    },
    decodingMethod: "greedy_search",
  });
  loaded = key;
  return recognizer;
}

async function transcribe(request) {
  const active = await recognizerFor(request);
  const stream = active.createStream();
  stream.acceptWaveform({ samples: request.samples, sampleRate: request.sampleRate });
  const result = await active.decodeAsync(stream);
  return String(result?.text ?? "").trim();
}

// One request at a time: decodes share the recognizer.
let queue = Promise.resolve();
onMessage(message => {
  if (message?.type === "load") { queue = queue.then(() => recognizerFor(message)).catch(() => {}); return; }
  if (message?.type !== "transcribe") return;
  queue = queue.then(() => transcribe(message)).then(
    text => send({ id: message.id, text }),
    error => send({ id: message.id, error: String(error?.message ?? error).slice(0, 500) }));
});
send({ type: "ready" });

