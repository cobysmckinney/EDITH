// Records the microphone for dictation: 16 kHz mono samples, captured by
// pcm-capture-worklet.js and handed on as they arrive (a tenth of a second
// at a time) for live transcription (dictation-stream.js). Recording only
// starts on the user's click, and the microphone is released as soon as it
// stops.
const DICTATION_SAMPLE_RATE = 16000;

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

// A follow-up or failed send can come back while the preview is showing.
// In an empty box that text is still useful on cancel, but a successful
// recording takes precedence. An explicit replacement always wins.
export function finishDictation(base, draft, words) {
  if (!base || (draft !== base.text && draft !== base.fallback)) return null;
  if (!words?.trim()) {
    return draft === base.text ? { text: draft, start: base.start, end: base.end }
      : { text: draft, start: draft.length, end: draft.length };
  }
  const { text, caret } = insertDictation(base.text, base.start, base.end, words);
  return { text, start: caret, end: caret };
}

// A chunk's loudness (its RMS) as a bar height for the waveform, 0..1, on a
// decibel scale so quiet speech still moves it.
export function levelHeight(loudness) {
  if (!(loudness > 0)) return 0;
  const decibels = 20 * Math.log10(loudness);
  return Math.max(0, Math.min(1, (decibels + 60) / 48));
}

// Why the microphone could not be opened, in words for the user.
function microphoneProblem(error) {
  const name = error?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Wingman may not use the microphone. Check that apps may use it in your system privacy settings.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone was found. Connect one and try again.';
  if (name === 'NotReadableError') return 'The microphone is in use by another app or could not be started.';
  return `The microphone could not be started: ${error?.message ?? error}`;
}

const AUDIO_PROCESSING = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };

// deviceId: a microphone from enumerateDevices, or null for the system
// default. One that cannot be opened (unplugged since it was listed) falls
// back to the default: fellBack says so.
async function openMicrophone(deviceId, signal) {
  signal?.throwIfAborted();
  const open = audio => navigator.mediaDevices.getUserMedia({ audio, video: false });
  if (deviceId) {
    try { return { stream: await open({ ...AUDIO_PROCESSING, deviceId: { exact: deviceId } }), fellBack: false }; }
    catch (error) { if (error?.name !== 'OverconstrainedError' && error?.name !== 'NotFoundError') throw new Error(microphoneProblem(error)); }
  }
  signal?.throwIfAborted();
  try { return { stream: await open(AUDIO_PROCESSING), fellBack: Boolean(deviceId) }; }
  catch (error) { throw new Error(microphoneProblem(error)); }
}

// Starts recording. onAudio(samples) for each chunk; onLevel(loudness) with
// each chunk's RMS; onLimit() once maxSeconds is reached (the caller then
// stops). Resolves { stop(): Promise (after the last chunk was delivered),
// cancel(), fellBack }.
export async function startRecording({ deviceId = null, maxSeconds, signal, onAudio = () => {}, onLevel = () => {}, onLimit = () => {} }) {
  const maxSamples = Math.round(maxSeconds * DICTATION_SAMPLE_RATE);
  const { stream, fellBack } = await openMicrophone(deviceId, signal);
  let context, released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const track of stream.getTracks()) track.stop();
    context?.close().catch(() => {});
  };
  try {
    // A microphone permission or worklet load can outlive the composer.
    signal?.throwIfAborted();
    signal?.addEventListener('abort', release, { once: true });
    context = new AudioContext({ sampleRate: DICTATION_SAMPLE_RATE });
    await context.audioWorklet.addModule(new URL('./pcm-capture-worklet.js', import.meta.url));
    signal?.throwIfAborted();
    const source = context.createMediaStreamSource(stream);
    const capture = new AudioWorkletNode(context, 'edith-pcm-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
    const stopped = Promise.withResolvers();
    let recorded = 0, live = true, timer = null;
    const finish = () => {
      if (!live) return;
      live = false;
      clearTimeout(timer);
      capture.port.onmessage = null;
      release();
      stopped.resolve();
    };
    capture.port.onmessage = ({ data }) => {
      if (!live) return;
      const room = maxSamples - recorded;
      if (room > 0 && data.samples.length) {
        const samples = data.samples.length > room ? data.samples.subarray(0, room) : data.samples;
        recorded += samples.length;
        onAudio(samples);
        onLevel(data.level);
        if (recorded >= maxSamples) onLimit();
      }
      if (data.flushed) finish();
    };
    // The node's output is silence; connecting it keeps the graph running.
    source.connect(capture).connect(context.destination);
    return {
      fellBack,
      stop() {
        if (live && timer === null) {
          // A suspended audio thread never answers and a disconnected port
          // can throw. In either case release the mic and keep what arrived.
          timer = setTimeout(finish, 1000);
          try { capture.port.postMessage('flush'); } catch { finish(); }
        }
        return stopped.promise;
      },
      cancel: finish,
    };
  } catch (error) {
    release();
    throw error;
  } finally {
    signal?.removeEventListener('abort', release);
  }
}
