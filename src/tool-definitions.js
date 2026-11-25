// Built-in tool declarations and their host-side effect metadata. Kept apart
// from constants.js so plain configuration values do not pull in the computer,
// clipboard and notification modules (the search worker imports constants).
import { SHELL_TOOL_NAME, SHELL_DESCRIPTION } from "./constants.js";
import { computerDefinition } from "./computer.js";
import { computerOperationEffect } from "./computer/operations.js";
import { CLIPBOARD_TOOL_DEFINITIONS, READ_CLIPBOARD_TOOL_NAME } from "./clipboard.js";
import { NOTIFY_TOOL_DEFINITION } from "./notify.js";
import { WEB_TOOL_DEFINITIONS } from "./web.js";
import { MEMORY_TOOL_DEFINITIONS } from "./memory.js";
import { AGENT_TOOL_DEFINITIONS } from "./agent-tools.js";
import { SCHEDULE_TOOL_DEFINITIONS } from "./schedule.js";
import { FEATURE_TOOL_DEFINITIONS, FEATURE_READ_ONLY_TOOLS } from "./features/index.js";
import { LOAD_TOOLS_DEFINITION, LOAD_TOOLS_NAME } from "./toolsets.js";

// A tool batch only runs concurrently when every call is read-only. Anything
// that can change the filesystem or the machine stays serial and ordered.
// This set is the single source of built-in tool effects: definitions do not
// declare their own, and every other built-in is "mutating".
export const READ_ONLY_TOOLS = new Set([
  "read_file",
  "extract_document",
  "read_document_excerpt",
  "batch_begin", "batch_interpret", "batch_report", "batch_read",
  "list_files",
  "search_files",
  "find_files",
  "file_info",
  READ_CLIPBOARD_TOOL_NAME,
  "web_search",
  "web_fetch",
  "memory_search",
  "update_plan",
  "use_skill",
  "view_image",
  "list_scheduled_tasks",
  LOAD_TOOLS_NAME,
  ...FEATURE_READ_ONLY_TOOLS,
]);

// Host-only metadata. Unknown/custom tools are potentially mutating unless
// their trusted extension explicitly declares effect: "read-only". A host
// definition may compute its effect from the call's arguments (delegate_task:
// the chosen subagent's access); anything but "read-only" is mutating.
export function getToolEffect(name, definitions = TOOL_DEFINITIONS, args) {
  if (name === "computer" && args?.operation) {
    try { return computerOperationEffect(args.operation); } catch { return "mutating"; }
  }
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

export function providerToolDefinitions(definitions = TOOL_DEFINITIONS) {
  return definitions.map(({ type, function: fn }) => ({ type, function: fn }));
}

export const SHELL_TOOL_DEFINITION = {
  type: "function",
  function: {
    name: SHELL_TOOL_NAME,
    description:
      "Run a shell command directly on the user's computer through EDITH, the " +
      "specialized local file/code execution environment attached to this conversation. This is " +
      "the only way to execute programs, run builds and tests, inspect processes, query the " +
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
              ? 'For example, "Get-ChildItem -Force" or "npm test". Do not prefix with powershell -Command.'
              : 'For example, "ls -la" or "npm test". Do not prefix with bash -c.'),
        },
        cwd: {
          type: "string",
          description:
            "Optional working directory for the command. The path must already exist. " +
            (process.platform === "win32"
              ? "In the persistent session it sets the session's location, which later calls keep; " +
                "omitted, the command runs in the session's current location (initially the workspace)."
              : "Defaults to the EDITH workspace. Because every call is a new process, pass cwd " +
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

const batchFields = {
  path: { type: 'string', description: 'Exact local CSV source file; reread on every call.' },
  id_column: { type: 'string', description: 'Unique CSV header containing stable row IDs.' },
  method_version: { type: 'string', description: 'Stable bounded method identifier, e.g. classify-v1.' },
  parameters: { type: 'string', description: 'JSON object of bounded string-valued method parameters (up to 20 keys); no secrets.' },
};
const batchRevision = { revision: { type: 'string', description: 'Host input revision returned by batch_begin.' } };
export const TOOL_DEFINITIONS = [
  ...[
    { name: 'batch_begin', description: 'Start or revalidate one read-only CSV interpretation ledger for the active task; no external action.',
      properties: batchFields, required: Object.keys(batchFields) },
    { name: 'batch_report', description: 'Re-read the exact CSV and report host-derived counts and next IDs. Reject changed source/method/parameters.',
      properties: { ...batchFields, ...batchRevision }, required: [...Object.keys(batchFields), 'revision'] },
    { name: 'batch_read', description: 'Read up to 20 saved interpretation states from 1-based start after checking the exact source/revision/method/parameters. No external effects.',
      properties: { ...batchFields, ...batchRevision, start: { type: 'integer', minimum: 1, maximum: 101 } },
      required: [...Object.keys(batchFields), 'revision', 'start'] },
    { name: 'batch_interpret', description: 'Interpret exactly the next max_items untouched CSV IDs; one defer or propose with a short label per ID. No application or verification is performed.',
      properties: { ...batchFields, ...batchRevision,
        max_items: { type: 'integer', minimum: 1, maximum: 20 },
        results: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', properties: {
          id: { type: 'string' }, decision: { type: 'string', enum: ['defer', 'propose'] }, label: { type: 'string' },
        }, required: ['id', 'decision'], additionalProperties: false } } },
      required: [...Object.keys(batchFields), 'revision', 'max_items', 'results'] },
  ].map(({ name, description, properties, required }) => ({ type: 'function', function: {
    name, description, parameters: { type: 'object', properties, required, additionalProperties: false },
  } })),
  {
    type: "function",
    function: {
      name: "extract_document",
      description: "Extract bounded UTF-8 text lines, CSV/TSV rows, PDF text-layer pages, DOCX body paragraphs/table cells, XLSX cells or PPTX slide text/table cells/related notes from a local file or saved attachment. Returns source SHA-256, locations, warnings and an ephemeral excerpt handle. PDF image-only pages report OCR unavailable; plain text is not a positioned table. Encrypted/malformed PDFs are refused. XLSX formulas are not recalculated; cached results may be stale and numeric/date formatting is not interpreted. Unsafe/unsupported OOXML parts are refused; PPTX visual layout and graphics are not extracted.",
      parameters: { type: "object", properties: {
        path: { type: "string", description: "Local source path." },
        max_items: { type: "integer", minimum: 1, maximum: 20, description: "Initial rows, lines or paragraphs (default 10, maximum 20)." },
      }, required: ["path"], additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "read_document_excerpt",
      description: "Read bounded lines, CSV/TSV rows, DOCX paragraphs, XLSX cells or PPTX slide/notes text from an extract_document handle. Refuses changed source hash or expired handle; never mutates the source.",
      parameters: { type: "object", properties: {
        handle: { type: "string", description: "Ephemeral handle returned by extract_document." },
        start: { type: "integer", minimum: 1, description: "1-based text line or data-row index (header is separate)." },
        max_items: { type: "integer", minimum: 1, maximum: 20 },
      }, required: ["handle"], additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "save_skill",
      description: "Save the personal workflow currently being authored with /author-skill after the user has confirmed its steps. Only the active skill name is accepted; existing skills are never overwritten.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "The active /author-skill name." },
          content: { type: "string", description: "The complete reusable Markdown workflow." },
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
      description: "Read a text file (UTF-8, UTF-16 with BOM, or legacy ANSI, reported as encoding) with original line terminators, EOL style, and complete-file SHA-256 revision through EDITH, the specialized local file/code execution environment attached to this conversation. Use it whenever a local source file must be inspected instead of asking the user to paste the file. Long files are paged: continue with start_line from next_start_line.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "File path, relative to EDITH's working directory or absolute.",
          },
          filename: {
            type: "string",
            description: "Older name for path; pass path instead.",
          },
          start_line: {
            type: "integer",
            minimum: 1,
            description:
              "Optional 1-based first line to return. Use it to page through a large file " +
              "instead of reading all of it again.",
          },
          max_lines: {
            type: "integer",
            minimum: 1,
            description:
              "Optional maximum number of lines to return. Defaults to 2000 and is capped at 20000. " +
              "A page also stops before 40000 characters.",
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files and subdirectories through EDITH, the specialized local file/code execution environment attached to this conversation. Use it to discover workspace files before reading or editing them.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Directory path. Use . for the current working directory.",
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
      name: "edit_file",
      description: "Modify a local UTF-8 file through EDITH, the specialized local file/code execution environment attached to this conversation. Use it for user-requested code/file changes. Replaces the first exact old_str match; empty old_str creates a new file only. Whole-file overwrite requires overwrite:true and the expected_revision from read_file. Pass expected_revision for stale-read protection on exact edits too; legacy exact edits without it only guard matching text. Reads return the revision of the complete file even when paged. Uniform LF/CRLF files preserve their line-ending style. Mixed-ending files require exact UTF-8 text and use new_str verbatim, including whole overwrite. Writes preserve mode, symlink targets, and UTF-8/UTF-16 encoding with any byte order mark, and refuse multiply hardlinked files and legacy ANSI files.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path of the file to modify." },
          batch_link: { type: "string", description: "Optional JSON of batch_begin arguments plus revision and row_id; host revalidates the CSV output_path_column and exact destination before dispatch. Does not grant approval." },
          old_str: {
            type: "string",
            description: "Exact text to replace; empty creates only unless overwrite:true and expected_revision are supplied.",
          },
          new_str: {
            type: "string",
            description: "Replacement text, or complete file contents when old_str is empty.",
          },
          overwrite: { type: "boolean", description: "Explicitly allow whole-file replacement (empty old_str); requires expected_revision. Defaults to false." },
          expected_revision: { type: "string", minLength: 64, maxLength: 64, description: "SHA-256 revision from read_file. Rejects stale contents; required for whole-file overwrite, recommended for exact edits. No atomic compare-and-swap guarantee against external writers." },
          replace_all: {
            type: "boolean",
            description:
              "Replace every occurrence instead of requiring a unique match. Defaults to " +
              "false, which fails when old_str appears more than once.",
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
        "Search file contents through EDITH for a regular expression and return matching " +
        "lines with file paths and line numbers. This is EDITH's equivalent of grep and does " +
        "not need any external program. Use it to find where a symbol, string, or pattern " +
        "appears before editing. Skips .git, node_modules, and binary or oversized files.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Regular expression to search for, for example 'function main'.",
          },
          path: {
            type: "string",
            description: "File or directory to search. Defaults to the workspace root.",
          },
          glob: {
            type: "string",
            description:
              "Optional filename filter such as '*.js' or '*.{md,txt}'. Matched against the " +
              "file name only.",
          },
          max_results: {
            type: "integer",
            minimum: 1,
            description: "Maximum matching lines to return. Defaults to 100, capped at 200.",
          },
          case_sensitive: {
            type: "boolean",
            description: "Match case exactly. Defaults to false.",
          },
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
        "Find files by name through EDITH using a wildcard pattern, like dir /s or Get-ChildItem " +
        "-Recurse with -Filter. Use it when you know part of a filename but not its location.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description:
              "Wildcard (including brace alternatives) matched against the file name, for example " +
              "'*.ps1' or 'agent*'. A bare name such as 'main.js' matches exactly.",
          },
          path: {
            type: "string",
            description: "Directory to search. Defaults to the workspace root.",
          },
          max_results: {
            type: "integer",
            minimum: 1,
            description: "Maximum paths to return. Defaults to 100, capped at 500.",
          },
          include_directories: {
            type: "boolean",
            description: "Include matching directory names as well as files. Defaults to false.",
          },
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
        "Report metadata about a file or directory through EDITH: whether it exists, its type, " +
        "size, timestamps, and, for text files, its line and character count. Use it to check " +
        "size before reading a large file or to confirm an edit landed.",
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
    function: {
      name: "delete_path",
      description:
        "Delete a file or, when recursive is true, a directory tree through EDITH. This is " +
        "destructive and is not undoable. Delete files individually rather than deleting a " +
        "directory when only some files are obsolete.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File or directory to delete." },
          recursive: {
            type: "boolean",
            description:
              "Required to true for a non-empty directory. Empty directories delete without it.",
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
        "Move or rename a file or directory through EDITH. Fails instead of overwriting an " +
        "existing destination, so a mistyped target cannot destroy a file.",
      parameters: {
        type: "object",
        properties: {
          source: { type: "string", description: "Existing path to move." },
          destination: { type: "string", description: "New path. The parent directory must exist." },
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
        "Create a directory through EDITH, including missing parents. Succeeds if the " +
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
  ...WEB_TOOL_DEFINITIONS,
  ...MEMORY_TOOL_DEFINITIONS,
  ...AGENT_TOOL_DEFINITIONS,
  // Adds on-demand tool groups (src/toolsets.js) to the conversation.
  LOAD_TOOLS_DEFINITION,
  ...SCHEDULE_TOOL_DEFINITIONS,
  computerDefinition,
  ...CLIPBOARD_TOOL_DEFINITIONS,
  // Windows toast via powershell.exe, notify-send on Linux, osascript on macOS.
  NOTIFY_TOOL_DEFINITION,
  ...FEATURE_TOOL_DEFINITIONS,
].map((definition) => ({
  ...definition,
  // delegate_task computes its effect from the chosen subagent's access.
  effect: typeof definition.effect === "function" ? definition.effect
    : READ_ONLY_TOOLS.has(definition.function.name) ? "read-only" : "mutating",
}));
