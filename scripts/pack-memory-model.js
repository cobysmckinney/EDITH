// Maintainer-only, offline. See vendor/potion-base-8m/README.md for the
// upstream revision. No model code is loaded or executed.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function verified(file, hash) {
  const bytes = readFileSync(join(process.argv[2], file));
  if (createHash("sha256").update(bytes).digest("hex") !== hash) throw new Error("Unexpected " + file);
  return bytes;
}

const vocab = verified("vocab.txt", "1394523a67ddd404a825428018c0582a6998bcfa044ecbcbf1f4d71adb94c61c");
const model = verified("model.safetensors", "f65d0f325faadc1e121c319e2faa41170d3fa07d8c89abd48ca5358d9a223de2");
const start = 8 + Number(model.readBigUInt64LE());
const { embeddings } = JSON.parse(model.toString("utf8", 8, start));
const [rows, width] = embeddings.shape;
if (embeddings.dtype !== "F32" || rows !== 29528 || width !== 256 || embeddings.data_offsets[0] !== 0 ||
    model.length !== start + rows * width * 4) throw new Error("Unexpected tensor layout");

// Layout: one little-endian float scale per row, signed int8 rows, then
// the original LF-separated WordPiece vocabulary in token ID order.
const packed = Buffer.alloc(rows * (4 + width) + vocab.length);
for (let row = 0; row < rows; row++) {
  const offset = row * width;
  const values = Array.from({ length: width }, (_, i) => model.readFloatLE(start + 4 * (offset + i)));
  const scale = Math.max(...values.map(Math.abs)) / 127 || 1;
  packed.writeFloatLE(scale, row * 4);
  values.forEach((value, i) => packed.writeInt8(Math.round(value / scale), rows * 4 + offset + i));
}
vocab.copy(packed, rows * (4 + width));
writeFileSync(new URL("../vendor/potion-base-8m/embeddings.bin", import.meta.url), packed);
console.log(createHash("sha256").update(packed).digest("hex"), packed.length);
