// For the presentation writer: the ZIP package without folder entries, and
// an image's type and size from its first bytes.
// jszip is loaded on first use, so processes that never write a deck do not pay for it.
const loadJSZip = async () => (await import("jszip")).default;

const ZIP_OPTIONS = Object.freeze({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 }, platform: "DOS" });
// Pictures are already compressed; deflating them again costs time and saves nothing.
const STORED = /\.(?:png|jpe?g|gif)$/i;

// A ZIP package of the given [name, content] parts, without folder entries
// (Office writes none, and Wingman's own reader refuses them).
async function packParts(JSZip, parts) {
  const zip = new JSZip();
  for (const [name, content] of parts) {
    zip.file(name, content, { createFolders: false, ...(STORED.test(name) ? { compression: "STORE" } : {}) });
  }
  return zip.generateAsync(ZIP_OPTIONS);
}

// The same package with its folder entries removed.
export async function repackWithoutFolders(bytes) {
  const JSZip = await loadJSZip();
  const source = await JSZip.loadAsync(bytes);
  const parts = [];
  for (const [name, entry] of Object.entries(source.files)) if (!entry.dir) parts.push([name, await entry.async("nodebuffer")]);
  return packParts(JSZip, parts);
}

function jpegSize(bytes) {
  for (let at = 2; at + 9 < bytes.length;) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker === 0xff) { at++; continue; }
    // Start-of-frame markers carry the picture's height and width.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { at += 2; continue; }
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return null;
}

// { type: "png" | "jpeg" | "gif", mime, width, height } of an image file's
// bytes, or null when it is not one of those (or its header is damaged).
export function imageInfo(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 24) return null;
  let found = null;
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    found = { type: "png", mime: "image/png", width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  } else if (["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("latin1"))) {
    found = { type: "gif", mime: "image/gif", width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const size = jpegSize(bytes);
    if (size) found = { type: "jpeg", mime: "image/jpeg", ...size };
  }
  return found && found.width > 0 && found.height > 0 && found.width <= 30_000 && found.height <= 30_000 ? found : null;
}
