// Shared by the document writers: XML text, the ZIP package of an Office
// file, and reading an image's type and size from its first bytes.
import JSZip from "jszip";

export const XML_HEAD = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n";

// Text as XML character data: characters XML cannot carry are dropped.
export function xmlText(value) {
  return String(value).toWellFormed().replace(/[^\x09\x0A\x0D\x20-퟿-�\u{10000}-\u{10FFFF}]/gu, "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;");
}

const ZIP_OPTIONS = Object.freeze({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 }, platform: "DOS" });

// A ZIP package of the given [name, content] parts, without folder entries
// (Office writes none, and EDITH's own reader refuses them).
export async function packParts(parts) {
  const zip = new JSZip();
  for (const [name, content] of parts) zip.file(name, content, { createFolders: false });
  return zip.generateAsync(ZIP_OPTIONS);
}

// The same package with its folder entries removed.
export async function repackWithoutFolders(bytes) {
  const source = await JSZip.loadAsync(bytes);
  const parts = [];
  for (const [name, entry] of Object.entries(source.files)) if (!entry.dir) parts.push([name, await entry.async("nodebuffer")]);
  return packParts(parts);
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
