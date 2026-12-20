// Files the user attaches to a message. Each one is copied into
// ~/.edith/attachments so the conversation keeps working after the original
// moves, and so saved sessions can refer to it later.
import { closeSync, constants, copyFileSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { removeTreeSync } from "./core/remove-tree.js";
import { basename, extname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { ATTACHMENTS_DIR } from "./constants.js";
import { inspectImage, MAX_IMAGE_BYTES } from "./image-format.js";
import { isProbablyBinaryFile, readTextFile } from "./binary.js";
import { resolveAbsPath, isPrivateConfigFile } from "./paths.js";

export const MAX_ATTACHMENT_BYTES = 25_000_000;
export const MAX_ATTACHMENTS = 10;
const INLINE_TEXT_CHARS = 20_000;
const RETENTION_DAYS = 90;
// Formats extract_document reads (document-extraction.js).
const EXTRACTABLE_EXTENSIONS = new Set([".pdf", ".docx", ".xlsx", ".pptx", ".csv", ".tsv"]);

const MIME_TYPES = {
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".tsv": "text/tab-separated-values", ".json": "application/json",
  ".html": "text/html", ".xml": "application/xml", ".yaml": "application/yaml", ".yml": "application/yaml", ".log": "text/plain",
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".zip": "application/zip", ".eml": "message/rfc822",
};

const MAX_NAME_CHARS = 120;
// Linux and macOS allow 255 bytes in a file name, and a letter outside ASCII
// takes two to four of them. The stored name also carries a 9-character prefix.
const MAX_STORED_NAME_BYTES = 200;

// Shortens a name from the end of its stem, so the extension that tools and
// the MIME type go by survives.
function shortenName(name, maxChars, maxBytes = Infinity) {
  const extension = extname(name);
  const kept = [...extension].length <= 16 ? extension : "";
  const stem = [...name.slice(0, name.length - kept.length)];
  const fits = () => stem.length + [...kept].length <= maxChars && Buffer.byteLength(stem.join("") + kept) <= maxBytes;
  while (stem.length && !fits()) stem.pop();
  return stem.join("") + kept;
}

// The name as the user knows it: shown in the chat, given to the model and
// kept in the session. Only what could break the line it is written on goes:
// control characters, line separators and the marks that reverse text.
function displayName(name) {
  const cleaned = basename(String(name ?? "")).replace(/[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]+/gu, "").trim();
  return shortenName(cleaned, MAX_NAME_CHARS) || "attachment";
}

// The name of the stored copy. Letters, digits and accents of every script
// stay, so two files are still told apart in ~/.edith/attachments; anything
// else outside ". _ - ( )" and the space becomes "_", which covers path
// separators and the characters Windows reserves. Windows drops a trailing
// dot or space, so those go too.
function storedName(name) {
  const cleaned = name.replace(/[^\p{L}\p{N}\p{M}._\- ()]+/gu, "_").replace(/^[. ]+|[. ]+$/g, "");
  return shortenName(cleaned, MAX_NAME_CHARS, MAX_STORED_NAME_BYTES) || "attachment";
}

function prepareDirectory() {
  const day = new Date().toISOString().slice(0, 10);
  const directory = join(ATTACHMENTS_DIR, day);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(ATTACHMENTS_DIR, 0o700);
  return directory;
}

// Day folders past the retention window are removed on the next attach.
export function pruneAttachments(now = Date.now()) {
  let days;
  try { days = readdirSync(ATTACHMENTS_DIR); } catch { return; }
  const cutoff = new Date(now - RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
  for (const day of days) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < cutoff) removeTreeSync(join(ATTACHMENTS_DIR, day));
  }
}

function classify(path, name) {
  const size = statSync(path).size;
  if (size > MAX_ATTACHMENT_BYTES) throw new Error(`${name} is larger than ${MAX_ATTACHMENT_BYTES / 1_000_000} MB.`);
  const image = size <= MAX_IMAGE_BYTES ? inspectImage(readFileSync(path)) : null;
  if (image) return { kind: "image", mime: image.mime, size };
  const mime = MIME_TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";
  const text = !isProbablyBinaryFile(path);
  return { kind: text ? "text" : "file", mime: text && mime === "application/octet-stream" ? "text/plain" : mime, size };
}

function discardCopy(path) {
  try { rmSync(path, { force: true }); } catch { /* retried by the prune */ }
}

// Create exclusively. A collision belongs to another message, while a
// partial write or an unreadable new copy belongs to this attempt.
function storeCopy(name, source) {
  pruneAttachments();
  const path = join(prepareDirectory(), `${randomUUID().slice(0, 8)}-${storedName(name)}`);
  let created = false;
  try {
    if (Buffer.isBuffer(source)) {
      const fd = openSync(path, "wx", 0o600);
      created = true;
      try { writeFileSync(fd, source); } finally { closeSync(fd); }
    } else {
      copyFileSync(source, path, constants.COPYFILE_EXCL);
      created = true;
      if (process.platform !== "win32") chmodSync(path, 0o600);
    }
    return { id: randomUUID(), name, path, ...classify(path, name) };
  } catch (error) {
    if (created) discardCopy(path);
    throw error;
  }
}

export function storeAttachmentFromPath(sourcePath) {
  const source = resolveAbsPath(sourcePath);
  if (isPrivateConfigFile(source)) throw new Error("Orion private configuration cannot be attached.");
  const stats = statSync(source);
  if (!stats.isFile()) throw new Error(`${basename(source)} is not a file.`);
  if (stats.size > MAX_ATTACHMENT_BYTES) throw new Error(`${basename(source)} is larger than ${MAX_ATTACHMENT_BYTES / 1_000_000} MB.`);
  return storeCopy(displayName(source), source);
}

export function storeAttachmentFromBytes(name, bytes) {
  const buffer = Buffer.from(bytes);
  if (!buffer.length || buffer.length > MAX_ATTACHMENT_BYTES) throw new Error(`Attachments must be 1 byte to ${MAX_ATTACHMENT_BYTES / 1_000_000} MB.`);
  return storeCopy(displayName(name), buffer);
}

// --- Staging for a chat's next message ---------------------------------------
// The desktop keeps the attachments of the message being written per chat, as
// a Map of id -> attachment that holds at most MAX_ATTACHMENTS.

function assertRoom(staged, count) {
  if (staged.size + count <= MAX_ATTACHMENTS) return;
  throw new Error(`At most ${MAX_ATTACHMENTS} attachments per message.${staged.size ? ` ${staged.size} ${staged.size === 1 ? "is" : "are"} attached already.` : ""}`);
}

// Stores and stages the files together or not at all, and returns them. The
// count is checked before anything is copied, and a file that cannot be
// attached (too large, a folder, unreadable) removes the copies made before
// it: a failed call must not leave attachments the user never sees.
export function stageAttachmentsFromPaths(staged, paths) {
  assertRoom(staged, paths.length);
  const stored = [];
  try {
    for (const path of paths) stored.push(storeAttachmentFromPath(path));
  } catch (error) {
    for (const attachment of stored) discardCopy(attachment.path);
    throw error;
  }
  for (const attachment of stored) staged.set(attachment.id, attachment);
  return stored;
}

// One pasted or dropped file, given as bytes.
export function stageAttachmentFromBytes(staged, name, bytes) {
  assertRoom(staged, 1);
  const attachment = storeAttachmentFromBytes(name, bytes);
  staged.set(attachment.id, attachment);
  return attachment;
}

// The user removed a staged file, or its message will never be sent (the
// chat closed): its copy is deleted now rather than kept until the prune (#501).
// Files a message was sent with leave the staging first and are kept.
export function unstageAttachment(staged, id) {
  const attachment = staged.get(id);
  if (!attachment) return false;
  staged.delete(id);
  discardCopy(attachment.path);
  return true;
}

export function discardStagedAttachments(staged) {
  for (const id of [...staged.keys()]) unstageAttachment(staged, id);
}

function sizeLabel(bytes) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1_048_576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`;
}

// A draft may have been open when an old copy was pruned. Images and
// non-text files also have to exist, even when no text is read from them.
export function checkAttachmentFiles(attachments) {
  for (const { path, name } of attachments) {
    const file = statSync(path, { throwIfNoEntry: false });
    if (!file?.isFile() || file.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`The copy of ${name} is no longer available. Remove it and attach the file again.`);
    }
  }
}

// The text added to the user's message: every attachment by saved path,
// small text files inline, and a note for images (sent as image parts).
export function describeAttachments(attachments) {
  if (!attachments.length) return "";
  const lines = ["", "", "ATTACHED FILES (copies saved by Orion)"];
  const inline = [];
  for (const attachment of attachments) {
    lines.push(`- ${attachment.name} (${attachment.mime}, ${sizeLabel(attachment.size)}): ${attachment.path}`);
    if (attachment.kind === "image") continue;
    if (attachment.kind === "text") {
      // Even four bytes per character plus a BOM could not fit. Do not
      // decode an entire multi-megabyte file just to count its characters.
      const text = attachment.size > INLINE_TEXT_CHARS * 4 + 3 ? null : readTextFile(attachment.path).text;
      if (text !== null && text.length <= INLINE_TEXT_CHARS) inline.push(`Contents of ${attachment.name}:\n\`\`\`\n${text.replace(/```/g, "`​``")}\n\`\`\``);
      else {
        const count = text === null ? "" : ` (${text.length.toLocaleString()} characters)`;
        lines.push(`  Large text file${count}. Read it in pages with read_file${EXTRACTABLE_EXTENSIONS.has(extname(attachment.name).toLowerCase()) ? " or extract_document" : ""}.`);
      }
    } else if (EXTRACTABLE_EXTENSIONS.has(extname(attachment.name).toLowerCase())) {
      lines.push("  Not plain text. Read its text with extract_document on the saved path above.");
    } else {
      lines.push("  Not text. Inspect it with a suitable tool (run_shell) if its contents are needed.");
    }
  }
  if (attachments.some((attachment) => attachment.kind === "image")) lines.push("Images are shown with this message; view_image shows one again later.");
  return [...lines, ...inline.map((block) => `\n${block}`)].join("\n");
}

// Metadata kept on the user message and in saved sessions.
export function attachmentRecord({ name, path, mime, kind, size }) {
  return { name, path, mime, kind, size };
}

export function imagePartsFor(attachments) {
  const parts = [];
  for (const attachment of attachments) {
    if (attachment.kind !== "image") continue;
    try {
      const bytes = readFileSync(attachment.path);
      const info = inspectImage(bytes);
      if (!info || bytes.length > MAX_IMAGE_BYTES) continue;
      parts.push({ type: "image_url", image_url: { url: `data:${info.mime};base64,${bytes.toString("base64")}`, detail: "high" } });
    } catch {}
  }
  return parts;
}
