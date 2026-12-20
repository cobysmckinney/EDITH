// Offline Model2Vec inference. The neural embedding layer was distilled
// from BGE. Pooling normalized *rows* would discard learned token weights,
// so normalize only after summing the dequantized rows.
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const FILE = new URL("../vendor/potion-base-8m/embeddings.bin", import.meta.url);
const SHA256 = "b7098d8c9e75c1b72821aab01e35c1ae31a89f8842761281a0097a8b2df9c9f2";
const ROWS = 29528;
const WIDTH = 256;

export function loadEmbeddings(bytes) {
  if (createHash("sha256").update(bytes).digest("hex") !== SHA256) throw new Error("Invalid memory embedding model");
  const scales = new Float32Array(ROWS);
  for (let i = 0; i < ROWS; i++) scales[i] = bytes.readFloatLE(i * 4);
  const weights = new Int8Array(bytes.buffer, bytes.byteOffset + ROWS * 4, ROWS * WIDTH);
  const words = bytes.toString("utf8", ROWS * (4 + WIDTH)).trimEnd().split("\n");
  const vocab = new Map(words.map((word, i) => [word, i]));
  return { scales, weights, vocab };
}

let model, loading;

// Agent requests and the desktop can share the first read without
// blocking on disk. Direct synchronous library calls can also run alone.
export async function prepareEmbeddingModel() {
  if (model === undefined) {
    loading ??= readFile(FILE).then(loadEmbeddings).catch(() => null);
    model = await loading;
  }
  return Boolean(model);
}

function localModel() {
  if (model === undefined) {
    try { model = loadEmbeddings(readFileSync(FILE)); }
    catch { model = null; } // Missing or damaged assets leave word search available.
  }
  return model;
}

// Greedy BERT WordPiece without special tokens. Discard the whole word
// on an unknown suffix. Don't let two unknowns match via the UNK row.
function pieces(word, vocab) {
  if (word.length > 100) return [];
  const direct = vocab.get(word);
  if (direct !== undefined) return [direct];
  const ids = [];
  for (let start = 0; start < word.length;) {
    let end = word.length;
    while (end > start) {
      const id = vocab.get((start ? "##" : "") + word.slice(start, end));
      if (id !== undefined) { ids.push(id); break; }
      end--;
    }
    if (end === start) return [];
    start = end;
  }
  return ids;
}

export function embed(text) {
  const data = localModel();
  if (!data) return null;
  const vector = new Float32Array(WIDTH);
  const normalized = text.normalize("NFD").toLowerCase().replace(/\p{Mn}/gu, "");
  for (const [word] of normalized.matchAll(/[\p{L}\p{N}]+/gu)) {
    for (const id of pieces(word, data.vocab)) {
      const scale = data.scales[id];
      const offset = id * WIDTH;
      for (let i = 0; i < WIDTH; i++) vector[i] += scale * data.weights[offset + i];
    }
  }
  const length = Math.sqrt(similarity(vector, vector));
  if (!length) return null;
  for (let i = 0; i < WIDTH; i++) vector[i] /= length;
  return vector;
}

export function similarity(a, b) {
  let dot = 0;
  for (let i = 0; i < WIDTH; i++) dot += a[i] * b[i];
  return dot;
}
