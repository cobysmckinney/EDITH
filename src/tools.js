import { fileRevision } from "./file-writes.js";
import { writeDocumentBytes, writeFileBytesSync } from "./file-destination.js";
import { beforeFileChange, rememberFileChange } from "./file-undo.js";
import { readFileSync, statSync, lstatSync, realpathSync } from "node:fs";
import {
  SHELL_TOOL_NAME, DEFAULT_READ_MAX_LINES,
} from "./constants.js";
import { isPrivateConfigFile, describeProtection, resolveAbsPath } from "./paths.js";
import { isProbablyBinaryFile, decodeText, encodeText, isLosslessText } from "./binary.js";
import { runShellTool } from "./shell.js";
import {
  listFilesTool, fileInfoTool, deletePathTool, movePathTool, copyPathTool, makeDirectoryTool,
} from "./file-tools.js";
import { boundedSearchFilesTool, boundedFindFilesTool } from "./search-worker.js";
import {
  READ_CLIPBOARD_TOOL_NAME, WRITE_CLIPBOARD_TOOL_NAME, readClipboardTool, writeClipboardTool,
} from "./clipboard.js";
import { NOTIFY_TOOL_NAME, notifyExecute } from "./notify.js";
import { readBuiltInSkills } from "./built-in-skills.js";
import { LEARNED_NAME, checkSkillText, safetyReasonText } from "./learning/safety.js";
import { readSkillFile, saveSkillText, skillPath } from "./learning/skill-store.js";
import { bodyDescription } from "./learning/skill-file.js";
import { saveSourceSkill } from "./learning/from-source.js";
import { webFetchTool, webSearchTool } from "./web.js";
import { memorySaveTool, memorySearchTool, memoryDeleteTool } from "./memory.js";
import { extractDocument, readDocumentExcerpt, isBinaryDocument } from "./document-extraction.js";

const READ_MAX_LINES_CEILING = 20_000;
// Below the 60,000-character tool result budget, leaving room for metadata
// and JSON escaping, so a page is normally returned exactly as described.
export const READ_MAX_CHARS = 40_000;
const READ_CACHE_ENTRIES = 4;
// Share the old four 8 MB allowances so a single larger file can be paged
// without hashing and decoding it again. Count the source bytes, not lines.
const READ_CACHE_BYTES = 32_000_000;
// Decoded line index per file revision, so paging a large file does not
// re-read, re-hash and re-index it for every page.
const readCache = new Map();

// Every file result names its file once, as the absolute `path`: the same
// spelling in every tool, and one the model can pass straight to the next call
// whatever folder the chat works in.
function editResult(fullPath, extra) {
  return { path: fullPath, ...extra };
}

function unchangedEdit(fullPath) {
  return editResult(fullPath, {
    action: "unchanged",
    note: "The replacement text is identical to the existing text, so the file was left alone.",
  });
}

function readRange(args) {
  const rawStart = args.start_line;
  const rawLines = args.max_lines;
  const startLine = rawStart === undefined || rawStart === null || rawStart === ""
    ? 1
    : Number(rawStart);
  const maxLines = rawLines === undefined || rawLines === null || rawLines === ""
    ? DEFAULT_READ_MAX_LINES
    : Number(rawLines);

  if (!Number.isInteger(startLine) || startLine < 1) {
    throw new Error("read_file start_line must be a whole number of at least 1.");
  }
  if (!Number.isInteger(maxLines) || maxLines < 1) {
    throw new Error("read_file max_lines must be a whole number of at least 1.");
  }

  return { startLine, maxLines: Math.min(maxLines, READ_MAX_LINES_CEILING) };
}

function lineEndingStyle(content) {
  const crlf = content.includes("\r\n");
  const lf = /(?<!\r)\n/.test(content);
  return crlf && lf ? "mixed" : crlf ? "CRLF" : lf ? "LF" : "none";
}

function rememberRead(key, entry) {
  readCache.delete(key);
  readCache.set(key, entry);
  let bytes = 0;
  for (const file of readCache.values()) bytes += file.sourceBytes;
  for (const [path, file] of readCache) {
    if (readCache.size <= READ_CACHE_ENTRIES && bytes <= READ_CACHE_BYTES) break;
    readCache.delete(path);
    bytes -= file.sourceBytes;
  }
}

// Index one line in each block. A few megabytes of short lines can use
// hundreds of megabytes if every line gets its own string in the cache.
const LINE_BLOCK = 256;
function indexLines(text) {
  const blocks = [0];
  let totalLines = 1;
  for (let lf = text.indexOf("\n"); lf !== -1 && lf < text.length - 1; lf = text.indexOf("\n", lf + 1)) {
    if (totalLines % LINE_BLOCK === 0) blocks.push(lf + 1);
    totalLines++;
  }
  return { text, blocks, totalLines };
}

// Reused while size, timestamps and inode are unchanged. edit_file still
// checks the revision against the bytes on disk.
function fileLines(fullPath, stats) {
  const stamp = `${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}:${stats.ino}`;
  const cached = readCache.get(fullPath);
  if (cached?.stamp === stamp) {
    rememberRead(fullPath, cached);
    return cached;
  }
  const rawBytes = readFileSync(fullPath);
  const decoded = decodeText(rawBytes);
  const entry = {
    stamp,
    sourceBytes: rawBytes.length,
    revision: fileRevision(rawBytes),
    ...indexLines(decoded.text),
    eol: lineEndingStyle(decoded.text),
    encoding: decoded.encoding,
    bom: decoded.bom,
  };
  rememberRead(fullPath, entry);
  return entry;
}

// Locate the page within its block, then slice the original text once so
// mixed LF/CRLF terminators can be copied into exact edits.
function selectPage({ text, blocks, totalLines }, startLine, maxLines) {
  const offset = startLine - 1;
  let start = blocks[Math.floor(offset / LINE_BLOCK)];
  for (let i = 0; i < offset % LINE_BLOCK; i++) start = text.indexOf("\n", start) + 1;

  const count = Math.min(maxLines, totalLines - offset);
  let end = start;
  let consumed = 0;
  while (consumed < count) {
    const lf = text.indexOf("\n", end);
    const next = lf < 0 ? text.length : lf + 1;
    if (next - start > READ_MAX_CHARS) break;
    end = next;
    consumed++;
  }
  if (!consumed) {
    // A single longer line returns a prefix. Keep a surrogate pair intact.
    end = start + READ_MAX_CHARS;
    if ((text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
  }
  return { content: text.slice(start, end), consumed, partialLine: !consumed, limitedByChars: consumed < count };
}

function pageNote({ startLine, lastLine, totalLines, partialLine, limitedByChars }) {
  if (partialLine) {
    return `Line ${startLine} is longer than ${READ_MAX_CHARS.toLocaleString("en-US")} characters; only its beginning is returned and it is not complete. Use a bounded character-range inspection for the rest of this line; do not skip it. The next line is start_line ${startLine + 1}.`;
  }
  const reason = limitedByChars ? ` (stopped before the ${READ_MAX_CHARS.toLocaleString("en-US")}-character page limit)` : "";
  return `Returned complete lines ${startLine}-${lastLine} of ${totalLines}${reason}. Request the next range with start_line ${lastLine + 1}.`;
}

export function readFileTool(args = {}) {
  // "filename" is the parameter's old name. It is no longer advertised, but
  // saved sessions and learned skills still call with it.
  const requested = typeof args.path === "string" && args.path ? args.path : args.filename;
  if (!requested) {
    return { error: "read_file needs a path." };
  }
  const fullPath = resolveAbsPath(requested);

  try {
    if (isPrivateConfigFile(fullPath)) {
      return { path: fullPath, error: "Orion private configuration is not exposed to the model." };
    }

    const stats = statSync(fullPath);
    if (!stats.isFile()) {
      return {
        path: fullPath,
        error: "Path is not a regular file. Use list_files or find_files for directories.",
      };
    }
    if (stats.size > 32_000_000) {
      return { path: fullPath, size_bytes: stats.size,
        error: "File exceeds the 32 MB read_file limit. Use run_shell for a targeted inspection." };
    }
    if (isProbablyBinaryFile(fullPath)) {
      return {
        path: fullPath,
        size_bytes: stats.size,
        error: isBinaryDocument(fullPath)
          ? "This is a PDF or Office document, not plain text, so read_file cannot show it. Read its text with extract_document."
          : "File looks like binary data, so its contents were not returned. Use run_shell for a hex or text dump.",
      };
    }

    const { startLine, maxLines } = readRange(args);
    const file = fileLines(fullPath, stats);
    const { totalLines } = file;

    if (startLine > totalLines) {
      return {
        path: fullPath,
        total_lines: totalLines,
        error: `start_line ${startLine} is past the end of the file (${totalLines} lines).`,
      };
    }

    const page = selectPage(file, startLine, maxLines);
    const lastLine = startLine - 1 + page.consumed;
    const result = {
      path: fullPath,
      total_lines: totalLines,
      revision: file.revision,
      eol: file.eol,
      encoding: file.encoding,
      ...(file.bom ? { bom: true } : {}),
      start_line: startLine,
      returned_lines: page.consumed,
      content: page.content,
    };
    if (page.partialLine || lastLine < totalLines) {
      const next = page.partialLine ? startLine + 1 : lastLine + 1;
      result.truncated = true;
      // The line to pass as start_line for the next page.
      if (next <= totalLines) result.next_start = next;
      result.note = pageNote({ startLine, lastLine, totalLines, ...page });
    }
    return result;
  } catch (err) {
    return {
      path: fullPath,
      error: err.message,
    };
  }
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count++;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function lineOf(content, index) {
  let line = 1;
  for (let position = 0; position < index; position++) {
    if (content[position] === "\n") line++;
  }
  return line;
}

function matchEol(oldStr, eol) {
  // Models usually emit "\n"; the workspace files are often CRLF. Accept either
  // spelling rather than failing an exact-match edit on an invisible difference.
  const normalized = oldStr.replace(/\r\n/g, "\n");
  if (eol === "\r\n") return normalized.replace(/\n/g, "\r\n");
  return normalized;
}

// An edit_file error returned before any write began is a clean refusal: the
// file was not touched, so the call is marked not_executed and a linked batch
// row stays open for a corrected call. A failure during the write is not.
export function editFileTool(args = {}, context = {}) {
  const { signal } = context;
  const plan = {};
  const result = prepareEdit(args, plan);
  if (result.error) return { ...result, not_executed: true };
  if (!plan.write) return result;
  const { target, bytes, previous, originalBytes } = plan.write;
  // Retry only the planned write. Recomputing the edit could apply it to
  // different text if another program saved the file while we waited.
  const failed = error => {
    if (signal?.aborted) throw error;
    return editResult(result.path, { error: error.message });
  };
  // Agent calls have a signal and can yield to other chats or be stopped.
  if (signal) {
    const change = originalBytes && beforeFileChange(context, result.path, originalBytes);
    return writeDocumentBytes(target, bytes, previous, signal).then(() => rememberFileChange(change, result), failed);
  }
  // Direct callers without a request keep the synchronous interface.
  try {
    writeFileBytesSync(target, bytes, previous);
    return result;
  } catch (error) { return failed(error); }
}

function prepareEdit(args, plan) {
  if (typeof args.path !== "string" || !args.path.trim()) {
    return { error: "edit_file needs a path." };
  }
  if (typeof args.new_str !== "string") {
    return { path: args.path, error: "edit_file needs new_str as text. Pass an empty string to write nothing." };
  }

  const oldStr = typeof args.old_str === "string" ? args.old_str : "";
  const fullPath = resolveAbsPath(args.path);
  const replaceAll = args.replace_all === true;

  try {
    const protection = describeProtection(fullPath);
    if (protection) return editResult(fullPath, { error: protection });
    if (args.expected_revision !== undefined && (typeof args.expected_revision !== "string" || !/^[a-f0-9]{64}$/.test(args.expected_revision))) {
      return editResult(fullPath, { error: "expected_revision must be a SHA-256 revision from read_file." });
    }
    let entry;
    try { entry = lstatSync(fullPath); } catch (err) { if (err.code !== "ENOENT") throw err; }
    if (!entry) {
      if (oldStr !== "" || args.expected_revision !== undefined) {
        return editResult(fullPath, { action: "file_not_found", error: "File does not exist. Use empty old_str without expected_revision to create it." });
      }
      plan.write = { target: fullPath, bytes: args.new_str, previous: null };
      return editResult(fullPath, { action: "file_created", bytes_written: Buffer.byteLength(args.new_str), revision: fileRevision(args.new_str) });
    }

    // Resolve the existing target, not the link itself, so replacement preserves
    // symlink identity. Dangling links fail rather than becoming regular files.
    const writePath = realpathSync(fullPath);
    const targetProtection = describeProtection(writePath);
    if (targetProtection) return editResult(fullPath, { error: targetProtection });
    const stats = statSync(writePath);
    if (!stats.isFile()) return editResult(fullPath, { error: "Path is not a regular file." });
    if (stats.nlink > 1) return editResult(fullPath, { error: "Refusing to replace a multiply hardlinked file. Manage its links explicitly outside edit_file first." });
    if (isProbablyBinaryFile(writePath)) {
      return editResult(fullPath, { error: "File looks like binary data, so Orion refused to rewrite it as UTF-8 text." });
    }
    const originalBytes = readFileSync(writePath);
    const decoded = decodeText(originalBytes);
    if (decoded.encoding !== "utf-8" && !decoded.encoding.startsWith("utf-16")) {
      return editResult(fullPath, { error: `File is not valid UTF-8 or UTF-16 text (it decodes as ${decoded.encoding}); refusing a lossy rewrite. Convert it to UTF-8 first.` });
    }
    if (!isLosslessText(originalBytes, decoded)) {
      return editResult(fullPath, { error: `File is not valid ${decoded.encoding} text; refusing a lossy rewrite.` });
    }
    // Writes keep the original encoding and byte order mark.
    const encode = (text) => encodeText(text, decoded);
    const original = decoded.text;
    const revision = fileRevision(originalBytes);
    const previous = { mode: stats.mode, uid: stats.uid, gid: stats.gid, ino: stats.ino, dev: stats.dev, revision };
    if (args.expected_revision !== undefined && args.expected_revision !== revision) {
      return editResult(fullPath, { error: "Stale expected_revision. File changed since read_file; read it again. Nothing changed." });
    }
    const eolStyle = lineEndingStyle(original);
    const normalizeText = (text) => eolStyle === "mixed" || eolStyle === "none"
      ? text : matchEol(text, eolStyle === "CRLF" ? "\r\n" : "\n");
    if (oldStr === "") {
      if (args.overwrite !== true || args.expected_revision === undefined) {
        return editResult(fullPath, { error: "File already exists. Whole-file replacement requires overwrite:true and expected_revision from read_file. Use nonempty old_str for an exact edit." });
      }
      const replacementBytes = encode(normalizeText(args.new_str));
      // An atomic rewrite would invalidate the last undoable file identity.
      if (replacementBytes.equals(originalBytes)) return unchangedEdit(fullPath);
      plan.write = { target: writePath, bytes: replacementBytes, previous, originalBytes };
      return editResult(fullPath, { action: "file_overwritten", bytes_before: originalBytes.length, bytes_written: replacementBytes.length, revision: fileRevision(replacementBytes) });
    }
    const normalizedOld = normalizeText(oldStr);
    const occurrences = countOccurrences(original, normalizedOld);

    if (occurrences === 0) {
      const generic = countOccurrences(original.replace(/\r\n/g, "\n"), oldStr.replace(/\r\n/g, "\n"));
      return editResult(fullPath, {
        action: "old_str_not_found",
        error: generic > 0
          ? "old_str was found only after normalizing line endings, so the file was not modified. Re-read the file and copy the exact text."
          : "old_str was not found in the file. Nothing changed. Read the file again and copy the exact current text.",
      });
    }

    if (occurrences > 1 && !replaceAll) {
      return editResult(fullPath, {
        action: "multiple_matches",
        occurrences,
        error: `old_str matches ${occurrences} places. Include more surrounding text to make it unique, or pass replace_all: true to change every occurrence.`,
      });
    }

    const newStr = normalizeText(args.new_str);
    const replacement = replaceAll
      ? original.split(normalizedOld).join(newStr)
      : original.replace(normalizedOld, () => newStr);
    const firstIndex = original.indexOf(normalizedOld);

    if (replacement === original) return unchangedEdit(fullPath);

    const replacementBytes = encode(replacement);
    plan.write = { target: writePath, bytes: replacementBytes, previous, originalBytes };

    const linesBefore = original.split("\n").length;
    const linesAfter = replacement.split("\n").length;

    return editResult(fullPath, {
      action: "modified",
      revision: fileRevision(replacementBytes),
      ...(args.expected_revision === undefined ? { note: "Compatibility exact edit: matching text was checked, but no read revision was supplied; unrelated stale changes are not detected." } : {}),
      replacements: replaceAll ? occurrences : 1,
      first_line: firstIndex === -1 ? null : lineOf(original, firstIndex),
      lines_before: linesBefore,
      lines_after: linesAfter,
      line_delta: linesAfter - linesBefore,
      bytes_written: replacementBytes.length,
      eol: lineEndingStyle(replacement),
      ...(decoded.encoding !== "utf-8" || decoded.bom ? { encoding: decoded.encoding, bom: decoded.bom } : {}),
    });
  } catch (err) {
    return editResult(fullPath, { error: err.message });
  }
}

export const TOOL_REGISTRY = {
  save_skill: saveSkillTool,
  read_file: readFileTool,
  extract_document: extractDocument,
  read_document_excerpt: readDocumentExcerpt,
  list_files: listFilesTool,
  edit_file: editFileTool,
  search_files: boundedSearchFilesTool,
  find_files: boundedFindFilesTool,
  file_info: fileInfoTool,
  delete_path: deletePathTool,
  move_path: movePathTool,
  copy_path: copyPathTool,
  make_directory: makeDirectoryTool,
  [SHELL_TOOL_NAME]: runShellTool,
  [READ_CLIPBOARD_TOOL_NAME]: readClipboardTool,
  [WRITE_CLIPBOARD_TOOL_NAME]: writeClipboardTool,
  [NOTIFY_TOOL_NAME]: notifyExecute,
  web_search: webSearchTool,
  web_fetch: webFetchTool,
  memory_save: memorySaveTool,
  memory_search: memorySearchTool,
  memory_delete: memoryDeleteTool,
};

export function saveSkillTool(args = {}, context = {}) {
  // During a /learn task the model names the skills and may update them.
  if (context.learningSource) return saveSourceSkill(args, { source: context.learningSource, conversationId: context.conversationId });
  if (typeof args.name !== "string" || !LEARNED_NAME.test(args.name) ||
      !context.authorizedSkillName || args.name !== context.authorizedSkillName) {
    return { error: "Start /author-skill for this name before saving a workflow. To learn skills from documents, a folder, " +
      "a web page or a described workflow, the user runs /learn <source>; skills are saved only while that task runs." };
  }
  return saveAuthoredSkill(args.name, args.content, context.conversationId);
}

// save_skill during /author-skill: a new skill only. It passes the checks
// every learned skill passes (no credentials, no instructions to skip
// approvals, nothing that changes Orion's settings, the size limit) and is
// written through the versioned skill store, so History and /skills undo work.
function saveAuthoredSkill(name, content, conversationId = "") {
  if (readBuiltInSkills().some((skill) => skill.name.toLowerCase() === name.toLowerCase())) {
    return { error: "This name belongs to a built-in skill. Choose a different name." };
  }
  const text = typeof content === "string" ? content.replace(/\r\n/g, "\n") : "";
  const checked = checkSkillText(text);
  if (!checked.ok) return { name, error: `Not saved: ${safetyReasonText(checked.reasons)}. Nothing changed.`, not_executed: true };
  if (readSkillFile(name)) return { name, error: "A skill with this name already exists; choose another name." };
  try {
    const saved = saveSkillText({ name, description: bodyDescription(text) || name, body: text, sessionId: conversationId ?? "", mode: "create" });
    return { action: "skill_saved", name, path: skillPath(name), version: saved.version, bytes_written: Buffer.byteLength(text, "utf8") };
  } catch (error) {
    return { name, error: `Not saved: ${error.message}` };
  }
}
