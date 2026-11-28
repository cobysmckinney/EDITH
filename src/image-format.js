// Largest screenshot Wingman stores or sends to the model.
export const MAX_IMAGE_BYTES = 5_000_000;

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_EDGE = 16_384;
const MAX_PIXELS = 50_000_000;

function valid(width, height) {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 &&
    width <= MAX_EDGE && height <= MAX_EDGE && width * height <= MAX_PIXELS;
}

export function inspectImage(bytes) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG) && bytes.toString("ascii", 12, 16) === "IHDR") {
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    return valid(width, height) ? { mime: "image/png", width, height } : null;
  }
  if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  for (let offset = 2; offset + 8 < bytes.length;) {
    if (bytes[offset] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0xd8 || marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) continue;
    if (offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      // A frame header cut off before its dimensions is not an image.
      if (offset + 7 > bytes.length) return null;
      const height = bytes.readUInt16BE(offset + 3), width = bytes.readUInt16BE(offset + 5);
      return valid(width, height) ? { mime: "image/jpeg", width, height } : null;
    }
    offset += length;
  }
  return null;
}
