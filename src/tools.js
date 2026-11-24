import { atomicWriteFile, fileRevision } from "./file-writes.js";
import { readFileSync, readdirSync, statSync, lstatSync, realpathSync } from "node:fs";
import { relative, join } from "node:path";
import {
  SHELL_TOOL_NAME, DEFAULT_READ_MAX_LINES, DEFAULT_READ_MAX_CHARS, SKILLS_DIR, SKILL_NAME_PATTERN,
} from "./constants.js";
import { isPrivateConfigFile, describeProtection, resolveAbsPath } from "./paths.js";
import { isProbablyBinaryFile } from "./binary.js";
import { runShellTool } from "./shell.js";
import { COMPUTER_TOOL_NAME, computerExecute } from "./computer.js";
import {
  findFilesTool, fileInfoTool, deletePathTool, movePathTool, makeDirectoryTool,
} from "./file-tools.js";
import { boundedSearchFilesTool } from "./search-worker.js";
import {
  READ_CLIPBOARD_TOOL_NAME, WRITE_CLIPBOARD_TOOL_NAME, readClipboardTool, writeClipboardTool,
} from "./clipboard.js";
import { NOTIFY_TOOL_NAME, notifyExecute } from "./notify.js";
import { readBuiltInSkills } from "./built-in-skills.js";
import { parseSkillMetadata } from "./skill-metadata.js";
import { webFetchTool, webSearchTool } from "./web.js";
import { memorySaveTool, memorySearchTool, memoryDeleteTool } from "./memory.js";
import { scheduleTaskTool, listScheduledTasksTool, cancelScheduledTaskTool } from "./schedule.js";
import { extractDocument, readDocumentExcerpt } from "./document-extraction.js";

const READ_MAX_LINES_CEILING = 20_000;

// Absolute paths are long and repetitive, so results report a workspace-relative
// path when the file is inside the workspace and the absolute path otherwise.
function displayPath(fullPath) {
  const relativePath = relative(process.cwd(), fullPath);
  if (!relativePath || relativePath.startsWith("..")) return fullPath;
  return relativePath;
}

function editResult(fullPath, extra) {
  return { path: fullPath, file_path: displayPath(fullPath), ...extra };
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

export function readFileTool(args = {}) {
  if (!args.filename) {
    return { error: "read_file needs a filename." };
  }
  const fullPath = resolveAbsPath(args.filename);

  try {
    if (isPrivateConfigFile(fullPath)) {
      return { file_path: displayPath(fullPath), error: "EDITH private configuration is not exposed to the model." };
    }

    const stats = statSync(fullPath);
    if (!stats.isFile()) {
      return {
        file_path: displayPath(fullPath),
        error: "Path is not a regular file. Use list_files or find_files for directories.",
      };
    }
    if (stats.size > 32_000_000) {
      return { file_path: displayPath(fullPath), size_bytes: stats.size,
        error: "File exceeds the 32 MB read_file limit. Use run_shell for a targeted inspection." };
    }
    if (isProbablyBinaryFile(fullPath)) {
      return {
        file_path: displayPath(fullPath),
        size_bytes: stats.size,
        error: "File looks like binary data, so its contents were not returned. Use run_shell for a hex or text dump.",
      };
    }

    const { startLine, maxLines } = readRange(args);
    const rawBytes = readFileSync(fullPath);
    const revision = fileRevision(rawBytes);
    const raw = rawBytes.toString("utf8");
    // Keep each original terminator so returned text can be copied into exact
    // edits, including files containing both LF and CRLF.
    const lines = raw.split(/(?<=\n)/);
    const totalLines = lines.length;

    if (startLine > totalLines) {
      return {
        file_path: displayPath(fullPath),
        total_lines: totalLines,
        error: `start_line ${startLine} is past the end of the file (${totalLines} lines).`,
      };
    }

    const selected = lines.slice(startLine - 1, startLine - 1 + maxLines);
    const consumed = selected.length;
    const lastLine = startLine - 1 + consumed;
    const truncatedByLines = lastLine < totalLines;
    let content = selected.join("");
    let truncatedByChars = false;

    if (content.length > DEFAULT_READ_MAX_CHARS) {
      content = content.slice(0, DEFAULT_READ_MAX_CHARS);
      truncatedByChars = true;
    }

    const result = {
      file_path: displayPath(fullPath),
      total_lines: totalLines,
      revision,
      eol: lineEndingStyle(raw),
      start_line: startLine,
      returned_lines: truncatedByChars ? undefined : consumed,
      content,
    };
    if (truncatedByLines && !truncatedByChars) {
      result.truncated = true;
      result.note = `Returned lines ${startLine}-${lastLine} of ${totalLines}. Request the next range with start_line ${lastLine + 1}.`;
    } else if (truncatedByChars) {
      result.truncated = true;
      result.note = `Output stopped at ${DEFAULT_READ_MAX_CHARS.toLocaleString()} characters. Re-read with start_line to page through the file.`;
    }
    return result;
  } catch (err) {
    return {
      file_path: displayPath(fullPath),
      error: err.message,
    };
  }
}

export function listFilesTool(args = {}) {
  const fullPath = resolveAbsPath(args.path || ".");

  try {
    const items = readdirSync(fullPath, { withFileTypes: true });
    const allFiles = items.map((item) => ({
      filename: item.name,
      type: item.isFile() ? "file" : item.isDirectory() ? "dir" : "other",
    }));

    return {
      path: fullPath,
      count: allFiles.length,
      files: allFiles,
    };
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

export function editFileTool(args = {}) {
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
      atomicWriteFile(fullPath, args.new_str);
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
      return editResult(fullPath, { error: "File looks like binary data, so EDITH refused to rewrite it as UTF-8 text." });
    }
    const originalBytes = readFileSync(writePath);
    const original = originalBytes.toString("utf8");
    if (!Buffer.from(original, "utf8").equals(originalBytes)) {
      return editResult(fullPath, { error: "File is not valid UTF-8; refusing a lossy rewrite." });
    }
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
      const replacement = normalizeText(args.new_str);
      atomicWriteFile(writePath, replacement, previous);
      return editResult(fullPath, { action: "file_overwritten", bytes_before: originalBytes.length, bytes_written: Buffer.byteLength(replacement), revision: fileRevision(replacement) });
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

    if (replacement === original) {
      return editResult(fullPath, {
        action: "unchanged",
        note: "The replacement text is identical to the existing text, so the file was left alone.",
      });
    }

    atomicWriteFile(writePath, replacement, previous);

    const linesBefore = original.split("\n").length;
    const linesAfter = replacement.split("\n").length;

    return editResult(fullPath, {
      action: "modified",
      revision: fileRevision(replacement),
      ...(args.expected_revision === undefined ? { note: "Compatibility exact edit: matching text was checked, but no read revision was supplied; unrelated stale changes are not detected." } : {}),
      replacements: replaceAll ? occurrences : 1,
      first_line: firstIndex === -1 ? null : lineOf(original, firstIndex),
      lines_before: linesBefore,
      lines_after: linesAfter,
      line_delta: linesAfter - linesBefore,
      bytes_written: Buffer.byteLength(replacement, "utf8"),
      eol: lineEndingStyle(replacement),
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
  find_files: findFilesTool,
  file_info: fileInfoTool,
  delete_path: deletePathTool,
  move_path: movePathTool,
  make_directory: makeDirectoryTool,
  [SHELL_TOOL_NAME]: runShellTool,
  [COMPUTER_TOOL_NAME]: computerExecute,
  [READ_CLIPBOARD_TOOL_NAME]: readClipboardTool,
  [WRITE_CLIPBOARD_TOOL_NAME]: writeClipboardTool,
  [NOTIFY_TOOL_NAME]: notifyExecute,
  web_search: webSearchTool,
  web_fetch: webFetchTool,
  memory_save: memorySaveTool,
  memory_search: memorySearchTool,
  memory_delete: memoryDeleteTool,
  schedule_task: scheduleTaskTool,
  list_scheduled_tasks: listScheduledTasksTool,
  cancel_scheduled_task: cancelScheduledTaskTool,
};

export function saveSkillTool(args = {}, context = {}) {
  if (typeof args.name !== "string" || !SKILL_NAME_PATTERN.test(args.name) ||
      !context.authorizedSkillName || args.name !== context.authorizedSkillName) {
    return { error: "Start /author-skill for this name before saving a workflow." };
  }
  if (readBuiltInSkills().some((skill) => skill.name.toLowerCase() === args.name.toLowerCase())) {
    return { error: "This name belongs to a built-in skill. Choose a different name." };
  }
  if (typeof args.content !== "string" || !args.content.trim() || args.content.length > 32_000) {
    return { error: "Skill content must contain 1 to 32,000 characters." };
  }
  const target = join(SKILLS_DIR, `${args.name}.md`);
  try {
    parseSkillMetadata(args.content);
    atomicWriteFile(target, args.content);
    return { action: "skill_saved", path: target, bytes_written: Buffer.byteLength(args.content, "utf8") };
  } catch (error) {
    return { path: target, error: error.code === "EEXIST" ? "A skill with this name already exists; choose another name." : error.message };
  }
}
