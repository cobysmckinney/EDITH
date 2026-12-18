// PDF.js runs in a bounded worker; the host retains source hashes and handles.
import { Worker } from 'node:worker_threads';

const MAX_WORKER_RESULT = 1_000_000;
const PDF_WORKER = new URL('./pdf-worker.js', import.meta.url);
const SAFE_ERRORS = /^PDF (page|text item|page text|worker output) .*limit|^Malformed|^Encrypted/;

// A tool batch can otherwise start eight copies of PDF.js at once, each
// competing for the same CPU and memory until all their timers expire.
// Queue before loading bytes or starting the document's deadline.
const MAX_ACTIVE_PDFS = 2;
let activePdfs = 0;
const waiting = new Set();

function waitForSlot(signal) {
  return new Promise((resolve, reject) => {
    const resume = () => {
      waiting.delete(resume);
      signal?.removeEventListener('abort', cancel);
      resolve();
    };
    const cancel = () => {
      waiting.delete(resume);
      reject(new Error('Extraction cancelled.'));
    };
    waiting.add(resume);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

export async function withPdfSlot(signal, read) {
  if (signal?.aborted) throw new Error('Extraction cancelled.');
  if (activePdfs < MAX_ACTIVE_PDFS) activePdfs++;
  else await waitForSlot(signal);
  try {
    if (signal?.aborted) throw new Error('Extraction cancelled.');
    return await read();
  } finally {
    // Hand the slot directly to the oldest waiter, even on failure.
    const next = waiting.values().next().value;
    if (next) next();
    else activePdfs--;
  }
}

// workerUrl: tests run noncooperative fixture workers through the same
// limits; tool callers never control it.
export function runPdfWorker(bytes, signal, timeoutMs, { workerUrl = PDF_WORKER } = {}) {
  if (signal?.aborted) return Promise.reject(new Error('Extraction cancelled.'));
  if (timeoutMs <= 0) return Promise.reject(new Error('Extraction time limit exceeded.'));
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(workerUrl, {
        workerData: new Uint8Array(bytes),
        resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
        execArgv: [],
      });
    } catch {
      reject(new Error('PDF worker unavailable.'));
      return;
    }
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      // terminate() is asynchronous; attach rejection handler so late exits never leak.
      void worker.terminate().catch(() => {});
      if (error) reject(error);
      else resolve(result);
    };
    const cancel = () => finish(new Error('Extraction cancelled.'));
    const timer = setTimeout(() => finish(new Error('Extraction time limit exceeded.')), timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    worker.on('message', message => {
      if (signal?.aborted) return cancel();
      if (message?.error) return finish(new Error(SAFE_ERRORS.test(message.error) ? message.error : 'PDF worker unavailable.'));
      const result = message?.result;
      if (!result || !Array.isArray(result.items) || JSON.stringify(result).length > MAX_WORKER_RESULT)
        return finish(new Error('PDF worker output limit exceeded.'));
      finish(null, result);
    });
    worker.on('error', error => finish(new Error(error.code === 'ERR_WORKER_OUT_OF_MEMORY'
      ? 'PDF worker resource limit exceeded.' : 'PDF worker unavailable.')));
    worker.on('exit', () => finish(new Error('PDF worker exited before extraction completed.')));
    if (signal?.aborted) cancel();
  });
}

export async function parsePdf(bytes, check, signal, deadline) {
  check();
  const result = await runPdfWorker(bytes, signal, deadline - Date.now());
  check();
  return result;
}
