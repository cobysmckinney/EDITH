import { isHostRequestStart, FENCE_LINE } from "./host-requests.js";

// Preserve only SGR sequences emitted by createColorizer. Untrusted escape
// sequences must never reach the terminal unchanged.
export function terminalText(value) {
  return String(value)
    .replace(/\x1b\[[0-9;]*m|\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|.)|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,
      match => /^\x1b\[(?:0|1|2|31|32|33|36)m$/.test(match) ? match : "");
}

// Minimal hand-rolled ANSI helper: no dependency, gated on the actual output
// stream being a TTY (never process.stdout directly, so tests with fake
// streams and piped/redirected sessions both stay plain text) and on NO_COLOR.
export function createColorizer(stream) {
  const enabled = Boolean(stream?.isTTY) && !process.env.NO_COLOR;
  const wrap = (open) => (enabled ? (text) => `\x1b[${open}m${text}\x1b[0m` : String);
  return {
    enabled,
    bold: wrap(1),
    dim: wrap(2),
    red: wrap(31),
    green: wrap(32),
    yellow: wrap(33),
    cyan: wrap(36),
  };
}

const NOOP_COLOR = createColorizer(null);

const APPROVAL_DIFF_MAX_LINES = 200;

function capLines(lines) {
  if (lines.length <= APPROVAL_DIFF_MAX_LINES) return lines.join("\n");
  const shown = lines.slice(0, APPROVAL_DIFF_MAX_LINES);
  return `${shown.join("\n")}\n... (${lines.length - APPROVAL_DIFF_MAX_LINES} more lines, truncated for review)`;
}

function truncateValue(text, max = 300) {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}... (${text.length - max} more chars, truncated for review)`;
}

// The helpers below that are exported are shared with features that format
// their own tools' approvals (a definition's formatApproval).
export function formatArgValue(value) {
  if (typeof value === "string") return truncateValue(value);
  return truncateValue(JSON.stringify(value));
}

function colorDiffLines(text, color) {
  return text.split("\n").map((line) => (line.startsWith("- ") ? color.red(line) : line.startsWith("+ ") ? color.green(line)
    : line.startsWith("@@") ? color.dim(line) : line)).join("\n");
}

// edit_file's old_str/new_str are far more reviewable as a diff (real line
// breaks, +/- markers) than as one long JSON string with \n escapes, which is
// what a CONFIRM_TOOLS=1 approval most needs to get right.
function formatEditFileApproval(tool, color) {
  const args = tool?.args ?? {};
  const oldStr = typeof args.old_str === "string" ? args.old_str : "";
  const newLines = args.new_str.split(/\r?\n/).map((line) => color.green(`+ ${line}`));

  // A whole-file overwrite of an existing text file comes with the lines it
  // removes and adds (approvalDetail, src/file-change-preview.js).
  if (!oldStr && args.overwrite === true && typeof tool.approval_text === "string" && tool.approval_text) {
    return `${color.bold(`edit_file: ${args.path}`)}\n(whole-file overwrite)\n\n${colorDiffLines(tool.approval_text, color)}`;
  }
  if (!oldStr) {
    const kind = args.overwrite === true
      ? "whole-file overwrite; previous content not shown here"
      : "create file";
    return `${color.bold(`edit_file: ${args.path}`)}\n(${kind})\n\n${capLines(newLines)}`;
  }

  const oldLines = oldStr.split(/\r?\n/).map((line) => color.red(`- ${line}`));
  const replaceAll = args.replace_all === true ? " (replace_all)" : "";
  return `${color.bold(`edit_file: ${args.path}${replaceAll}`)}\n\n${capLines(oldLines)}\n${capLines(newLines)}`;
}

// tool.risk = { findings: [{ category, label, reason }] } is attached by the
// tool dispatcher when command-safety.js flags a run_shell command. The
// warning leads the approval text so every UI shows it without changes.
export function formatRiskLines(risk, color) {
  const findings = Array.isArray(risk?.findings) ? risk.findings : [];
  return findings.map((finding) => color.yellow(color.bold(`⚠ Risky command: ${finding.label}`)) +
    (finding.reason ? color.yellow(` — ${finding.reason}`) : ""));
}

function formatShellApproval(tool, color) {
  const args = tool?.args ?? {};
  const risk = formatRiskLines(tool?.risk, color);
  const lines = [...risk, ...(risk.length ? [""] : []), color.bold(`$ ${args.command ?? ""}`)];
  if (args.cwd) lines.push(color.dim(`  cwd: ${args.cwd}`));
  if (args.timeout_ms) lines.push(color.dim(`  timeout: ${args.timeout_ms}ms`));
  return lines.join("\n");
}

// The target hosts of a remote (or elevated) call, production marked, and
// why the prompt is forced. Empty when the call has no targets.
export function formatTargetLines(targets, color) {
  if (!targets || !Array.isArray(targets.hosts)) return [];
  const listed = targets.hosts.map((host) => `${host.name}${host.production ? " [PRODUCTION]" : ""}${host.read_only ? " [read-only]" : ""}`);
  const count = Number.isSafeInteger(targets.count) ? targets.count : listed.length;
  const more = count > listed.length ? ` +${count - listed.length} more` : "";
  return [color.bold(`Targets (${count} host${count === 1 ? "" : "s"}): ${listed.join(", ")}${more}`),
    ...(targets.reasons ?? []).map((reason) => color.yellow(`Always asks: ${reason}`))];
}

// Shared formatter for simple filesystem tools: a bolded headline built from
// the primary field(s), then any other truthy fields listed underneath.
function formatFieldApproval(primaryFields) {
  return (tool, color) => {
    const args = tool?.args ?? {};
    const headline = primaryFields.map((field) => args[field]).filter(Boolean).join(" -> ");
    const lines = [color.bold(`${tool?.name}: ${headline}`)];
    for (const [key, value] of Object.entries(args)) {
      if (primaryFields.includes(key) || !value) continue;
      lines.push(color.dim(`  ${key}: ${formatArgValue(value)}`));
    }
    return lines.join("\n");
  };
}

// Fallback for computer/clipboard/notify/future custom tools: pick a
// headline field by priority, then list the rest as key: value lines instead
// of a raw JSON dump.
export function formatGenericApproval(tool, color) {
  const args = tool?.args ?? {};
  const headlineField = ["path", "filename", "action", "command"].find((field) => args[field]);
  const headline = headlineField ? `: ${formatArgValue(args[headlineField])}` : "";
  const targets = formatTargetLines(tool?.targets, color);
  const lines = [...targets, ...(targets.length ? [""] : []), color.bold(`${tool?.name ?? "(unknown tool)"}${headline}`)];
  for (const [key, value] of Object.entries(args)) {
    if (key === headlineField || value === undefined) continue;
    lines.push(color.dim(`  ${key}: ${formatArgValue(value)}`));
  }
  return lines.join("\n");
}

const TOOL_APPROVAL_FORMATTERS = {
  run_shell: formatShellApproval,
  delete_path: formatFieldApproval(["path"]),
  move_path: formatFieldApproval(["source", "destination"]),
  copy_path: formatFieldApproval(["source", "destination"]),
  make_directory: formatFieldApproval(["path"]),
};

// Feature tools format their own approvals: src/features/index.js declares
// every feature definition here. A definition's formatApproval(request,
// color) gives the text; one with shellCommand: "local" reads like run_shell.
const declaredFormatters = new Map();

export function declareApprovalFormats(definitions = []) {
  for (const definition of definitions) {
    const name = definition?.function?.name;
    if (typeof name !== "string") continue;
    if (typeof definition.formatApproval === "function") declaredFormatters.set(name, definition.formatApproval);
    else if (definition.shellCommand === "local") declaredFormatters.set(name, formatShellApproval);
  }
}

export function formatToolApproval(tool, { color = NOOP_COLOR } = {}) {
  const text = formatToolApprovalBody(tool, color);
  // A subagent's request says which subagent is asking.
  if (typeof tool?.agent !== "string" || !tool.agent) return text;
  return `${color.bold(`Requested by the ${tool.agent.slice(0, 40)} subagent`)}\n${text}`;
}

function formatToolApprovalBody(tool, color) {
  const args = tool?.args ?? {};
  if (tool?.name === "edit_file" && typeof args.path === "string" && typeof args.new_str === "string") {
    return formatEditFileApproval(tool, color);
  }
  if (typeof tool?.approval_text === "string" && tool.approval_text) return formatDetailedApproval(tool, color);
  const formatter = TOOL_APPROVAL_FORMATTERS[tool?.name] ?? declaredFormatters.get(tool?.name) ?? formatGenericApproval;
  return formatter(tool, color);
}

// Tools whose definition supplies approvalDetail (see tool-dispatch.js) show
// that text, led by any risk findings.
function formatDetailedApproval(tool, color) {
  const risk = formatRiskLines(tool.risk, color).map((line) => line.replace("Risky command:", "Risk:"));
  const targets = formatTargetLines(tool.targets, color);
  return [...targets, ...risk, ...(risk.length || targets.length ? [""] : []), color.bold(tool.name), tool.approval_text].join("\n");
}

// Model reasoning (reasoning_content) streams into its own transcript entry so
// the user can inspect it on demand without it crowding the final answer.
export function createThinkingView(ui) {
  let entry = null;
  return {
    write(text) {
      if (!text) return;
      if (!entry) entry = ui.message("THINKING", "");
      ui.append(entry, text);
    },
    get started() {
      return entry !== null;
    },
  };
}

// A partial line that could still turn out to be a host request or a code
// fence; it is held until the line is complete.
function mayStartHostRequest(partial) {
  const start = partial.trimStart().toLowerCase();
  if (!start || start.startsWith("`")) return true;
  return ["wingman:", "edith:", "tool:"].some((prefix) => prefix.startsWith(start) || start.startsWith(prefix));
}

// Streams a reply line by line. In bridge mode a reply may open with a short
// note and end with host requests: the note streams as it arrives, and from
// the first request line on nothing more is shown. Blank and fence lines are
// held until prose follows, so a fence around the requests never shows.
export function createResponseView(ui, hideHostRequests = true) {
  let entry = null;
  let hiding = false;
  let line = "";
  let streaming = false;
  let held = "";
  function show(text) {
    if (!text) return;
    if (!entry) entry = ui.message("EDITH", "");
    ui.append(entry, text);
  }
  function showProse(text) {
    show(held + text);
    held = "";
  }
  function endLine() {
    const trimmed = line.trim();
    if (isHostRequestStart(trimmed)) hiding = true;
    else if (!trimmed || FENCE_LINE.test(trimmed)) held += `${line}\n`;
    else showProse(`${line}\n`);
    line = "";
  }
  return {
    write(text) {
      if (!hideHostRequests) return show(text);
      const parts = String(text ?? "").split("\n");
      for (const [index, part] of parts.entries()) {
        if (hiding) return;
        const complete = index < parts.length - 1;
        if (streaming) {
          show(complete ? `${part}\n` : part);
          streaming = !complete;
          continue;
        }
        line += part;
        if (complete) endLine();
        else if (!mayStartHostRequest(line)) {
          showProse(line);
          line = "";
          streaming = true;
        }
      }
    },
    finish(content, hasTools) {
      if (hasTools || hiding) return;
      if (!entry) return show(content);
      showProse(line);
      line = "";
    },
    discard() {
      if (entry) ui.append(entry, "\n[INCOMPLETE - not saved to model history]");
    },
  };
}
