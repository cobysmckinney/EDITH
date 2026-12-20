// Live dictation. The speech model turns a whole recording into text, so to
// show words while the user is still speaking the audio is split into
// utterances at short pauses (a simple loudness gate over 20 ms frames).
// The utterance being spoken is decoded again as it grows (a draft) and
// each finished one is decoded once more for its final text. One request is
// in flight at a time, finals first, so a slow computer gets fewer drafts
// rather than a backlog. A long silence after speech calls onPause, which
// the composer uses to end dictation.
//
// If the gate never hears speech (a very quiet microphone), finish()
// decodes the whole recording instead, as dictation did before streaming.
const FRAME = 320; // 20 ms
const frames = milliseconds => Math.round(milliseconds / 20);
const ONSET = 3; // frames of sound before it counts as speech
const UTTERANCE_PAUSE = frames(700);
const PRE_ROLL = frames(300);
const TAIL_KEEP = frames(300);
const MAX_UTTERANCE = frames(20_000);
const CUT_WINDOW = frames(5_000);
const DRAFT_STEP = frames(600);
const MIN_DECODE_SAMPLES = 4000; // the model needs at least 0.2 s
const MIN_FALLBACK = frames(300);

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

function frameLoudness(frame) {
  let sum = 0;
  for (const value of frame) sum += value * value;
  return frame.length ? Math.sqrt(sum / frame.length) : 0;
}

// Whether a frame is louder than the room. The room's level is the
// quietest frame of the last few seconds: speech has short gaps between
// words, so this follows steady background noise (a fan, a hum) without
// learning the voice itself.
export function createSpeechGate({ minimum = 0.004, ratio = 3, windowFrames = frames(3_000) } = {}) {
  // Until it has heard a few seconds, only the minimum applies.
  const recent = new Float32Array(windowFrames);
  let next = 0;
  return loudness => {
    recent[next] = loudness;
    next = (next + 1) % windowFrames;
    let floor = Infinity;
    for (const value of recent) if (value < floor) floor = value;
    return loudness > Math.max(minimum, floor * ratio);
  };
}

const padded = samples => {
  if (samples.length >= MIN_DECODE_SAMPLES) return samples;
  const longer = new Float32Array(MIN_DECODE_SAMPLES);
  longer.set(samples);
  return longer;
};

// transcribe(samples, { draft }) -> Promise<string>; clean(text) tidies each
// utterance's text; onText(text) gets the whole text so far whenever it
// changes. pauseSeconds 0 never calls onPause. maxSeconds bounds the audio
// kept for the fallback decode.
export function createDictationStream({ transcribe, clean = text => String(text ?? '').trim(), onText = () => {}, onPause = () => {},
  onError = () => {}, pauseSeconds = 0, maxSeconds = 300 }) {
  const pauseFrames = pauseSeconds > 0 ? frames(pauseSeconds * 1000) : Infinity;
  const fallbackLimit = frames(maxSeconds * 1000);
  const gate = createSpeechGate();
  const utterances = [];
  let open = null, leftover = new Float32Array(0), run = 0, sinceSpeech = 0, heardAny = false, paused = false;
  const completion = Promise.withResolvers();
  let fallback = [], busy = false, stopping = false, cancelled = false, failed = false, shown = '';

  const newUtterance = (startFrames = [], heard = false) => {
    open = { frames: startFrames, loudness: startFrames.map(frameLoudness), heard, silence: 0, draftedAt: 0, text: '', closed: false, final: false, audio: null };
    utterances.push(open);
  };
  const text = () => utterances.map(utterance => utterance.text).filter(Boolean).join(' ');
  const emit = () => {
    if (cancelled) return;
    const current = text();
    if (current !== shown) { shown = current; onText(current); }
  };
  const close = (utterance, keep = utterance.frames.length) => {
    utterance.audio = joinChunks(utterance.frames.slice(0, keep));
    utterance.closed = true;
    utterance.frames = null;
    utterance.loudness = null;
  };
  const done = () => !busy && utterances.every(utterance => utterance.final || (!utterance.closed && !utterance.heard));

  function request(utterance, samples, draft) {
    busy = true;
    Promise.resolve().then(() => {
      if (!cancelled) return transcribe(padded(samples), { draft });
    }).then(result => {
      if (cancelled) return;
      if (!utterance.final) utterance.text = clean(result);
      if (!draft) utterance.final = true;
    }, error => {
      if (draft) return;
      utterance.final = true;
      if (!failed && !cancelled) { failed = true; onError(error); }
    }).finally(() => {
      busy = false;
      emit();
      pump();
    });
  }
  function pump() {
    if (cancelled) return;
    if (!busy) {
      const next = utterances.find(utterance => utterance.closed && !utterance.final);
      if (next) {
        request(next, next.audio, false);
        next.audio = null; // only the text is needed after the final decode
        return;
      }
      if (!stopping && open?.heard && open.frames.length - open.draftedAt >= DRAFT_STEP) {
        open.draftedAt = open.frames.length;
        request(open, joinChunks(open.frames), true);
        return;
      }
    }
    if (stopping && done()) completion.resolve(text());
  }

  function closeAtPause() {
    // A new word can be starting in the last frame or two, before ONSET.
    const onset = run < ONSET ? run : 0;
    const keep = open.frames.length - Math.max(onset, open.silence - TAIL_KEEP);
    const tail = open.frames.slice(Math.max(keep, open.frames.length - PRE_ROLL));
    close(open, keep);
    newUtterance(tail);
  }

  // A long utterance is cut at its quietest moment in the last few seconds.
  function cutLongUtterance() {
    const from = open.frames.length - CUT_WINDOW;
    let quietest = open.frames.length - 1;
    for (let index = from; index < open.frames.length - 1; index++) if (open.loudness[index] < open.loudness[quietest]) quietest = index;
    const silence = open.silence;
    // If no speech follows the cut, wait for speech to start again.
    if (quietest + 1 >= open.frames.length - silence) return closeAtPause();
    const rest = open.frames.slice(quietest + 1);
    close(open, quietest + 1);
    newUtterance(rest, true);
    open.silence = silence;
  }

  function addFrame(frame) {
    const loudness = frameLoudness(frame);
    run = gate(loudness) ? run + 1 : 0;
    const voiced = run >= ONSET;
    if (!heardAny) { fallback.push(frame); if (fallback.length > fallbackLimit) fallback.shift(); }
    open.frames.push(frame);
    open.loudness.push(loudness);
    if (!open.heard) {
      if (voiced) { open.heard = true; heardAny = true; fallback = []; }
      else if (open.frames.length > PRE_ROLL + ONSET) { open.frames.shift(); open.loudness.shift(); }
    } else {
      open.silence = voiced ? 0 : open.silence + 1;
      if (open.silence >= UTTERANCE_PAUSE) closeAtPause();
      else if (open.frames.length >= MAX_UTTERANCE) cutLongUtterance();
    }
    sinceSpeech = voiced ? 0 : sinceSpeech + 1;
    if (heardAny && !paused && sinceSpeech >= pauseFrames) { paused = true; onPause(); }
  }

  newUtterance();
  return {
    // Microphone samples as they arrive (any chunk size).
    push(samples) {
      if (stopping || cancelled) return;
      const joined = leftover.length ? joinChunks([leftover, samples]) : samples;
      let offset = 0;
      for (; offset + FRAME <= joined.length; offset += FRAME) addFrame(joined.slice(offset, offset + FRAME));
      leftover = joined.slice(offset);
      pump();
    },
    // Ends the recording; resolves the whole text once every utterance has
    // its final text.
    finish() {
      if (cancelled) return Promise.resolve('');
      if (!stopping) {
        stopping = true;
        if (leftover.length) { open.frames.push(leftover); open.loudness.push(frameLoudness(leftover)); }
        if (open.heard) close(open, open.frames.length - Math.max(0, open.silence - TAIL_KEEP));
        else if (!heardAny && fallback.length >= MIN_FALLBACK) {
          utterances.length = 0;
          open = { text: '', closed: true, final: false, heard: true, audio: joinChunks([...fallback, leftover]) };
          utterances.push(open);
        }
      }
      pump();
      return completion.promise;
    },
    // Throws the recording away; nothing more is shown.
    cancel() { cancelled = true; stopping = true; completion.resolve(''); },
    get text() { return text(); },
  };
}
