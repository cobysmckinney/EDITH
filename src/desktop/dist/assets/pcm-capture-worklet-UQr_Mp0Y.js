// Runs on the audio thread while the user dictates: collects the
// microphone's mono samples (the AudioContext already resamples to 16 kHz)
// and posts them to the page in quarter-second chunks, with the chunk's
// loudness for the level meter. 'flush' posts what is left, marked flushed.
// It produces no sound.
const CHUNK_FRAMES = 4000;

class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(CHUNK_FRAMES);
    this.filled = 0;
    this.port.onmessage = event => { if (event.data === 'flush') this.post(true); };
  }

  post(flushed = false) {
    const samples = this.buffer.slice(0, this.filled);
    let sum = 0;
    for (const value of samples) sum += value * value;
    this.port.postMessage({ samples, level: samples.length ? Math.sqrt(sum / samples.length) : 0, flushed }, [samples.buffer]);
    this.filled = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (let offset = 0; offset < channel.length;) {
      const count = Math.min(channel.length - offset, CHUNK_FRAMES - this.filled);
      this.buffer.set(channel.subarray(offset, offset + count), this.filled);
      this.filled += count;
      offset += count;
      if (this.filled === CHUNK_FRAMES) this.post();
    }
    return true;
  }
}

registerProcessor('edith-pcm-capture', PcmCapture);
