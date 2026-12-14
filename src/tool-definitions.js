// Built-in tool declarations and their host-side effect metadata. Kept apart
// from constants.js so plain configuration values do not pull in the
// clipboard and notification modules (the search worker imports constants).
import { SHELL_TOOL_NAME, SHELL_DESCRIPTION, SHELL_SYNTAX_NOTE } from "./constants.js";
import { CLIPBOARD_TOOL_DEFINITIONS, READ_CLIPBOARD_TOOL_NAME } from "./clipboard.js";
import { NOTIFY_TOOL_DEFINITION } from "./notify.js";
import { webToolDefinitions } from "./web.js";
import { MEMORY_TOOL_DEFINITIONS } from "./memory.js";
import { AGENT_TOOL_DEFINITIONS } from "./agent-tools.js";
import { FEATURE_TOOL_DEFINITIONS, FEATURE_READ_ONLY_TOOLS, withFeatureParameters } from "./features/index.js";
import { LOAD_TOOLS_DEFINITION, LOAD_TOOLS_NAME } from "./toolsets.js";
import { ASK_USER_DEFINITION, ASK_USER_NAME } from "./agent/ask-user.js";
import { MARK_DONE_DEFINITION, MARK_DONE_NAME } from "./agent/mark-done.js";
import { sourceSkillApprovalText } from "./learning/from-source.js";
import { overwriteApprovalDetail, deleteApprovalDetail } from "./file-change-preview.js";

// A tool batch only runs concurrently when every call is read-only. Anything
// that can change the filesystem or the machine stays serial and ordered.
// This set is the single source of built-in tool effects: definitions do not
// declare their own, and every other built-in is "mutating".
export const READ_ONLY_TOOLS = new Set([
  "read_file",
  "extract_document",
  "read_document_excerpt",
  "list_files",
  "search_files",
  "find_files",
  "file_info",
  READ_CLIPBOARD_TOOL_NAME,
  "web_search",
  "web_fetch",
  "memory_search",
  "update_plan",
  "task_notes",
  "use_skill",
  "view_image",
  LOAD_TOOLS_NAME,
  ASK_USER_NAME,
  MARK_DONE_NAME,
  ...FEATURE_READ_ONLY_TOOLS,
]);

// Host-only metadata. Unknown/custom tools are potentially mutating unless
// their trusted extension explicitly declares effect: "read-only". A host
// definition may compute its effect from the call's arguments (delegate_task:
// the chosen subagent's access); anything but "read-only" is mutating.
export function getToolEffect(name, definitions = TOOL_DEFINITIONS, args) {
  const definition = definitions.find((tool) => tool.function?.name === name);
  let effect = definition?.effect;
  if (typeof effect === "function") {
    try { effect = effect(args ?? {}); } catch { effect = "mutating"; }
  }
  return effect === "read-only" ? "read-only" : "mutating";
}

export function isReadOnlyTool(name, definitions = TOOL_DEFINITIONS, args) {
  return getToolEffect(name, definitions, args) === "read-only";
}

// isReadOnlyTool bound to one toolset: (name, args) => boolean. Context
// management takes it to word the notes of shortened results.
export function readOnlyCheck(definitions = TOOL_DEFINITIONS) {
  return (name, args) => isReadOnlyTool(name, definitions, args);
}

export function providerToolDefinitions(definitions = TOOL_DEFINITIONS) {
  return definitions.map(({ type, function: fn }) => ({ type, function: fn }));
}

export const SHELL_TOOL_DEFINITION = {
  type: "function",
  function: {
    name: SHELL_TOOL_NAME,
    description:
      "Run a shell command directly on the user's computer. This is the only way to execute programs, run builds and tests, inspect processes, query the " +
      "system, or otherwise interact with the machine beyond reading and editing files. " +
      "Use it whenever the task requires running a command instead of guessing its output. " +
      `The command runs in ${SHELL_DESCRIPTION} with the ` +
      "workspace as the initial working directory. " +
      (process.platform === "win32"
        ? "Calls share one persistent PowerShell session per chat: variables, functions, imported " +
          "modules, PSSessions and Set-Location carry over to later calls (reset it with shell_session, " +
          "or pass fresh: true for an isolated one-off process). Prompts such as Read-Host fail " +
          "instead of waiting for input. "
        : "Each call starts a fresh process, so directory changes and variables do not persist between calls. ") +
      "Returns stdout, stderr, and the exit code. " +
      "The exit code reflects the shell's result. On Windows, cmdlet errors are " +
      "treated as failures; benign native stderr alone is not failure. Long output keeps its " +
      "beginning and end; the complete output is then saved to the file named by full_output_path.",
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description:
            `Command text for ${SHELL_DESCRIPTION}. ` +
            (process.platform === "win32"
              ? `For example, "Get-ChildItem -Force" or "npm test". Do not prefix with pwsh or powershell -Command. ${SHELL_SYNTAX_NOTE}`
              : 'For example, "ls -la" or "npm test". Do not prefix with bash -c.'),
        },
        cwd: {
          type: "string",
          description:
            "Optional working directory for the command. The path must already exist. " +
            (process.platform === "win32"
              ? "In the persistent session it sets the session's location, which later calls keep; " +
                "omitted, the command runs in the session's current location (initially the workspace)."
              : "Defaults to the Wingman workspace. Because every call is a new process, pass cwd " +
                "instead of relying on cd from an earlier call."),
        },
        timeout_ms: {
          type: "integer",
          description:
            "Optional timeout in milliseconds. Defaults to 60000 and is capped at 300000. " +
            "When it elapses the command is stopped (with the processes it started) and the call " +
            "returns a timeout error. If a stuck command cannot be stopped, the session restarts " +
            "and the result says session_reset.",
        },
        fresh: {
          type: "boolean",
          description:
            "Optional. true runs this command in a separate one-off shell process that shares no " +
            "state with the persistent session (and does not change it).",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
};

export const TOOL_DEFINITIONS = withFeatureParameters([
  {
    type: "function",
    function: {
      name: "extract_document",
      description: "Read a local file or saved attachment as located items: text lines, CSV/TSV rows, PDF text-layer pages, DOCX paragraphs/table cells, XLSX rows ({sheet,row,cells by column}; formulas as {formula,cached_value}) or PPTX slide text/table cells/notes. Returns about 40,000 characters with SHA-256, warnings and a handle; if has_more, continue with read_document_excerpt. PDF: text layer only, no OCR. XLSX: cached formula values; formats not interpreted. Encrypted, malformed or unsafe files are refused; no PPTX layout or graphics.",
      parameters: { type: "object", properties: {
        path: { type: "string", description: "Local source path." },
        query: { type: "string", description: "Find this text instead (any case): matches' locations, snippets and start indexes." },
        max_items: { type: "integer", minimum: 1, maximum: 10000, description: "Cap on items per page." },
      }, required: ["path"], additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "read_document_excerpt",
      description: "Read items from an extract_document handle, from start. Refuses a changed source or expired handle.",
      parameters: { type: "object", properties: {
        handle: { type: "string", description: "Handle from extract_document." },
        start: { type: "integer", minimum: 1, description: "1-based item index; pass next_start." },
        offset: { type: "integer", minimum: 0, description: "Pass next_offset when a page gives one." },
        max_items: { type: "integer", minimum: 1, maximum: 10000 },
      }, required: ["handle"], additionalProperties: false },
    },
  },
  {
    type: "function",
    // A /learn save says whether it adds a skill or replaces one.
    approvalDetail: (args, context) => (context?.learningSource
      ? { approval_text: sourceSkillApprovalText(args, { source: context.learningSource }) } : null),
    subagents: false,
    // Exclusive skill installation checks itself: not a task-record action.
    evidence: false,
    function: {
      name: "save_skill",
      // Sent with every request: keep it no longer than it is.
      description: "Save a personal workflow. /author-skill: the active name only, once the user confirmed the steps; never overwrites. /learn: each learned skill; an existing name updates it.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Skill name (lowercase-dashed for /learn)." },
          content: { type: "string", description: "The complete Markdown workflow." },
        },
        required: ["name", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a local text file (UTF-8, UTF-16 with BOM, or legacy ANSI, reported as encoding) with its original line endings and a SHA-256 revision of the complete file. Use it instead of asking the user to paste a file. Long files are paged: pass next_start as start_line.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "File path, absolute or relative to the workspace.",
          },
          start_line: {
            type: "integer",
            minimum: 1,
            description: "1-based first line to return.",
          },
          max_lines: {
            type: "integer",
            minimum: 1,
            description: "Maximum lines. Defaults to 2000, capped at 20000. A page also stops before 40000 characters.",
          },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List a local directory: each entry's name, type, size and modified time. Long listings are paged: pass next_start as start.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Directory path. Use . for the workspace.",
          },
          sort: { type: "string", enum: ["name", "modified", "size"], description: "name (default), modified (newest first) or size (largest first)." },
          start: { type: "integer", minimum: 1, description: "1-based first entry to return." },
          max_items: { type: "integer", minimum: 1, maximum: 500, description: "Maximum entries. Defaults to 200." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    // A whole-file overwrite shows the lines it removes and adds.
    approvalDetail: overwriteApprovalDetail,
    function: {
      name: "edit_file",
      description: "Change a local text file. old_str must match exactly once (include more surrounding text, or pass replace_all:true to change every match); empty old_str creates a new file only. Whole-file overwrite requires overwrite:true and the expected_revision from read_file. Pass expected_revision on exact edits too: without it only the matching text is checked. Files with one line-ending style keep it; mixed-ending files need exact text and use new_str verbatim. Writes keep mode, symlink targets and UTF-8/UTF-16 encoding with any byte order mark; multiply hardlinked and legacy ANSI files are refused.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path of the file to modify." },
          old_str: {
            type: "string",
            description: "Exact text to replace; empty creates only unless overwrite:true and expected_revision are supplied.",
          },
          new_str: {
            type: "string",
            description: "Replacement text, or complete file contents when old_str is empty.",
          },
          overwrite: { type: "boolean", description: "Allow whole-file replacement (empty old_str); requires expected_revision." },
          expected_revision: { type: "string", minLength: 64, maxLength: 64, description: "SHA-256 revision from read_file. Rejects stale contents; required for whole-file overwrite, recommended for exact edits." },
          replace_all: {
            type: "boolean",
            description: "Replace every match of old_str.",
          },
        },
        required: ["path", "old_str", "new_str"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description:
        "Search file contents for a regular expression (grep without an external program) and " +
        "return matching lines with paths and line numbers. Skips binary files, files over " +
        "4 MB and build, dependency and tool folders (.git, node_modules, dist, bin, ...); the " +
        "result lists what it skipped.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Regular expression, e.g. 'function main'.",
          },
          path: {
            type: "string",
            description: "File or directory to search. Defaults to the workspace.",
          },
          glob: {
            type: "string",
            description: "File name filter, e.g. '*.js' or '*.{md,txt}'.",
          },
          max_results: {
            type: "integer",
            minimum: 1,
            description: "Maximum matching lines. Defaults to 100, capped at 200.",
          },
          case_sensitive: {
            type: "boolean",
            description: "Match case exactly.",
          },
          include_skipped: { type: "boolean", description: "Also search the folders skipped by default." },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_files",
      description:
        "Find files by name with a wildcard pattern when you know part of a name but not its " +
        "location. Does not enter the folders search_files skips; the result lists them.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description:
              "Wildcard matched against the file name, e.g. '*.ps1', 'agent*' or " +
              "'*.{md,txt}'. A bare name such as 'main.js' matches exactly.",
          },
          path: {
            type: "string",
            description: "Directory to search. Defaults to the workspace.",
          },
          max_results: {
            type: "integer",
            minimum: 1,
            description: "Maximum paths. Defaults to 100, capped at 500.",
          },
          include_directories: {
            type: "boolean",
            description: "Also match directory names.",
          },
          include_skipped: { type: "boolean", description: "Also enter the folders skipped by default." },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "file_info",
      description:
        "Report metadata about a file or directory: whether it exists, its type, " +
        "size, timestamps, and, for text files, its line and character count. Use it to check " +
        "size before reading a large file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to inspect." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    // A recursive delete says how many files and how much data it removes.
    approvalDetail: deleteApprovalDetail,
    function: {
      name: "delete_path",
      description:
        "Delete a file or, when recursive is true, a directory tree. This cannot be undone. " +
        "When only some files are obsolete, delete those, not the directory.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File or directory to delete." },
          recursive: {
            type: "boolean",
            description: "Required for a non-empty directory.",
          },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "move_path",
      description:
        "Move or rename a file or directory. Fails instead of overwriting an existing destination.",
      parameters: {
        type: "object",
        properties: {
          source: { type: "string", description: "Existing path to move." },
          destination: { type: "string", description: "New path; its parent must exist." },
        },
        required: ["source", "destination"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "copy_path",
      description: "Copy a file or directory tree. Fails instead of overwriting an existing destination.",
      parameters: {
        type: "object",
        properties: {
          source: { type: "string", description: "Existing path to copy." },
          destination: { type: "string", description: "New path; its parent must exist." },
        },
        required: ["source", "destination"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "make_directory",
      description:
        "Create a directory, including missing parents. Succeeds if the " +
        "directory already exists.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory path to create." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  SHELL_TOOL_DEFINITION,
  ...webToolDefinitions(),
  ...MEMORY_TOOL_DEFINITIONS,
  ...AGENT_TOOL_DEFINITIONS,
  // A question to the user mid-task (src/agent/ask-user.js).
  ASK_USER_DEFINITION,
  // The model's sign that the chat's work is finished (src/agent/mark-done.js):
  // offered only to desktop chats.
  MARK_DONE_DEFINITION,
  // Adds on-demand tool groups (src/toolsets.js) to the conversation.
  LOAD_TOOLS_DEFINITION,
  // The desktop app's clipboard (src/clipboard.js): left out where there is none.
  ...CLIPBOARD_TOOL_DEFINITIONS,
  // Electron's or a Windows PowerShell 5.1 toast on Windows (src/notify.js),
  // notify-send on Linux, osascript on macOS.
  NOTIFY_TOOL_DEFINITION,
  ...FEATURE_TOOL_DEFINITIONS,
]).map((definition) => ({
  ...definition,
  // delegate_task computes its effect from the chosen subagent's access.
  effect: typeof definition.effect === "function" ? definition.effect
    : READ_ONLY_TOOLS.has(definition.function.name) ? "read-only" : "mutating",
}));
