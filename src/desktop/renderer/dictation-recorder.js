// Records the microphone for dictation: 16 kHz mono samples, captured by
// pcm-capture-worklet.js. Recording only starts on the user's click, and the
// microphone is released as soon as it stops.
export const DICTATION_SAMPLE_RATE = 16000;

// One Float32Array from the recorded chunks, at most maxSamples long.
export function joinChunks(chunks, maxSamples = Infinity) {
  const total = Math.min(maxSamples, chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  const joined = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= total) break;
    const part = chunk.subarray(0, total - offset);
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

// The message text with the dictated words put where the cursor was
// (replacing a selection), spaced from the words around them. Returns the
// new text and where the cursor goes.
export function insertDictation(text, start, end, words) {
  const spoken = String(words ?? '').trim();
  const from = Math.max(0, Math.min(start ?? text.length, text.length));
  const to = Math.max(from, Math.min(end ?? from, text.length));
  if (!spoken) return { text, caret: to };
  const before = text.slice(0, from), after = text.slice(to);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const trail = after && !/^[\s.,;:!?)]/.test(after) ? ' ' : '';
  const inserted = `${lead}${spoken}${trail}`;
  return { text: before + inserted + after, caret: from + lead.length + spoken.length };
}

// Why the microphone could not be opened, in words for the user.
export function microphoneProblem(error) {
  const name = error?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'EDITH may not use the microphone. Check that apps may use it in your system privacy settings.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone was found. Connect one and try again.';
  if (name === 'NotReadableError') return 'The microphone is in use by another app or could not be started.';
  return `The microphone could not be started: ${error?.message ?? error}`;
}

// Starts recording. onLevel(0..1) about four times a second; onLimit() once
// maxSeconds is reached (the caller then stops). Resolves
// { stop(): Promise<Float32Array>, cancel() }.
export async function startRecording({ maxSeconds, onLevel = () => {}, onLimit = () => {} }) {
  const maxSamples = Math.round(maxSeconds * DICTATION_SAMPLE_RATE);
  let stream, context;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
  } catch (error) { throw new Error(microphoneProblem(error)); }
  const release = () => {
    for (const track of stream.getTracks()) track.stop();
    context?.close().catch(() => {});
  };
  try {
    context = new AudioContext({ sampleRate: DICTATION_SAMPLE_RATE });
    await context.audioWorklet.addModule(new URL('./pcm-capture-worklet.js', import.meta.url));
    const source = context.createMediaStreamSource(stream);
    const capture = new AudioWorkletNode(context, 'edith-pcm-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
    const chunks = [];
    let recorded = 0, limited = false, finish = null;
    capture.port.onmessage = ({ data }) => {
      chunks.push(data.samples);
      recorded += data.samples.length;
      onLevel(Math.min(1, data.level * 4));
      if (!limited && recorded >= maxSamples) { limited = true; onLimit(); }
      if (data.flushed) finish?.();
    };
    // The node's output is silence; connecting it keeps the graph running.
    source.connect(capture).connect(context.destination);
    let ended = false;
    return {
      stop() {
        if (ended) return Promise.resolve(new Float32Array(0));
        ended = true;
        return new Promise(resolve => {
          let done = false;
          finish = () => { if (done) return; done = true; release(); resolve(joinChunks(chunks, maxSamples)); };
          capture.port.postMessage('flush');
          // A suspended audio thread never answers; keep what arrived.
          setTimeout(finish, 1000);
        });
      },
      cancel() { ended = true; release(); },
    };
  } catch (error) {
    release();
    throw error;
  }
}
