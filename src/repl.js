import { recordDiagnostic } from "./diagnostics.js";
import { createInterface } from "node:readline";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { workspaceAgentsPath } from "./paths.js";
import { APPROVALS_PATH } from "./constants.js";
import { terminalText, formatToolApproval, createColorizer } from "./ui-helpers.js";
import { createTerminalScreen, restoreOnExit } from "./terminal-screen.js";
import { createMarkdownRenderer } from "./terminal-markdown.js";
import { createCommandPicker } from "./command-picker.js";
import { completeCommand, compactLine, describeTool, elapsedLabel, welcomeLines } from "./repl-style.js";
import { toolStepSummary } from "./tool-presentation.js";
import { isToolFailure } from "./tool-results.js";
import { outcomeTone } from "./outcomes.js";

const ROLE_COLORS = {
  YOU: "bold",
  Wingman: "cyan",
  ERROR: "red",
  CANCELLED: "red",
  SYSTEM: "yellow",
  SETUP: "yellow",
  TOOL: "dim",
  "TOOL HISTORY": "dim",
  THINKING: "dim",
};

// Resolves $EDITOR (then $VISUAL) into a program and its arguments, so values
// such as "code --wait" work. Words split on whitespace; double quotes keep a
// path with spaces together. No shell is involved.
export function editorCommand(env = process.env, platform = process.platform) {
  const value = (env.EDITOR || env.VISUAL || "").trim();
  const words = [...value.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]);
  if (!words.length) return { command: platform === "win32" ? "notepad" : "vi", args: [] };
  return { command: words[0], args: words.slice(1) };
}

// The program and arguments that start an editor. Windows cannot start a
// .cmd or .bat file (VS Code's `code` is code.cmd) without cmd.exe, so one is
// run through cmd.exe with every word quoted. Inside quotes cmd.exe treats
// & | < > ^ as text; only " and % stay special, so a word holding either is
// refused rather than escaped.
export function editorSpawn(command, args, platform = process.platform, env = process.env) {
  const script = platform === "win32" ? windowsBatchFile(command, env) : null;
  if (!script) return { file: command, args, options: {} };
  const words = [script, ...args];
  const unsafe = words.find((word) => /["%\r\n\0]/.test(word));
  if (unsafe !== undefined) throw new Error(`Cannot pass ${JSON.stringify(unsafe)} to a .cmd or .bat editor safely. Set EDITOR to an .exe instead.`);
  const line = words.map((word) => `"${word}"`).join(" ");
  return { file: env.ComSpec || env.COMSPEC || "cmd.exe", args: ["/d", "/v:off", "/s", "/c", `"${line}"`], options: { windowsVerbatimArguments: true } };
}

// Runs the editor `editorCommand` names on `path` and waits for it to close.
// Throws when it cannot start or exits with an error. Both terminal
// interfaces start the editor through this.
export function runEditor(path, { command, args } = editorCommand()) {
  const launch = editorSpawn(command, [...args, path]);
  const result = spawnSync(launch.file, launch.args, { stdio: "inherit", ...launch.options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Editor exited with status ${result.status}.`);
}

// The .cmd or .bat file that `command` names, looked up the way Windows
// does (PATH and PATHEXT), or null when it is not one.
function windowsBatchFile(command, env) {
  const named = extname(command);
  const extensions = named ? [""] : (env.PATHEXT || env.Pathext || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const folders = /[\\/]/.test(command) ? [""] : [process.cwd(), ...(env.PATH || env.Path || "").split(";").filter(Boolean)];
  for (const folder of folders) {
    for (const extension of extensions) {
      const candidate = folder ? join(folder, command + extension) : command + extension;
      if (!existsSync(candidate)) continue;
      return /^\.(?:cmd|bat)$/i.test(extname(candidate)) ? candidate : null;
    }
  }
  return null;
}

// How long a new approval prompt refuses y and a, so a key already on its way
// down cannot approve what has not been read. The desktop app waits as long
// (ARM_DELAY_MS in src/desktop/renderer/focus-policy.js).
const APPROVAL_ARM_DELAY_MS = 600;

// Outcomes that ended with something left or wrong stand out (src/outcomes.js).
const OUTCOME_TINTS = { warn: "yellow", bad: "red" };

// Plain readline replacement for the old Blessed TUI. One prompt, streaming
// stdout, slash commands, y/N confirms, and a transient command picker.
// now and host (the process whose end restores the terminal) are for tests.
export function createReplUI({ stdin = process.stdin, stdout = process.stdout, now = Date.now, host = process } = {}) {
  const interactive = Boolean(stdin.isTTY && stdout.isTTY && process.env.TERM !== "dumb");
  // A person at a keyboard, as opposed to piped input.
  const typed = Boolean(stdin.isTTY);
  const screen = interactive && stdout.rows >= 6 ? createTerminalScreen(stdout) : null;
  const writeDisplay = (text) => screen ? screen.write(text) : stdout.write(text);
  let responseRenderer = null;
  let secretInput = false;
  let rl;
  function refreshInput() {
    if (rl) screen?.setInput(rl.getPrompt() || "  › ", secretInput ? "" : rl.line, secretInput ? 0 : rl.cursor);
  }
  function flushResponse() { responseRenderer?.flush(); }
  let commandPicker;
  const inputOutput = new Writable({
    write(chunk, encoding, done) {
      if (screen) { refreshInput(); }
      else if (!secretInput) {
        commandPicker?.clear();
        clearStatusLine();
        stdout.write(chunk, encoding);
      }
      done();
    },
  });
  Object.defineProperty(inputOutput, "columns", { get: () => stdout.columns });
  rl = createInterface({
    input: stdin, output: inputOutput, terminal: interactive,
    completer: completeCommand, historySize: 100, removeHistoryDuplicates: true,
  });
  const color = createColorizer(stdout);

  const entries = [];
  const waiters = [];
  const lineBuffer = [];
  let closed = false;
  let collapsed = true;
  let activityVisible = false;
  let viewMode = "splash";
  let phase = "Ready";
  let guidanceEnabled = true;
  let toolMode = "bridge";
  let statusLineActive = false;
  let streaming = false;
  let busy = false;
  let run = null;
  let usageText = "";
  let statusTimer = null;
  let frame = 0;
  const activityEntries = [];
  let skillCount = 0;
  let lastInput = "";
  if (interactive) commandPicker = createCommandPicker({ rl, stdout, color, screen, onInput: refreshInput });
  const onResize = () => {
    commandPicker?.clear();
    inputOutput.emit("resize");
    commandPicker?.render();
    screen?.resize();
  };
  stdout.on("resize", onResize);
  let resolveClose;
  const closedPromise = new Promise((resolve) => { resolveClose = resolve; });

  // The pinned footer shows progress even while input is being edited. The
  // line-based TTY fallback only draws status while the prompt is idle.
  function statusDetail() {
    const progress = run ? ` · ${elapsedLabel(Date.now() - run.started)} · ${run.steps} actions` : "";
    return progress + (busy && phase === "Stopping" ? " · Ctrl+C again to quit" : "");
  }

  function renderStatus(text) {
    if (screen) {
      screen.setStatus(text + statusDetail());
      return;
    }
    if (!interactive || closed || streaming || waiters.length || rl.line?.length) return;
    const spinner = ["◐", "◓", "◑", "◒"][frame++ % 4];
    const detail = statusDetail();
    stdout.write(`\r\x1b[K  ${color.cyan(spinner)} ${color.dim(compactLine(text + detail, (stdout.columns || 80) - 5))}`);
    statusLineActive = true;
  }

  function clearStatusLine() {
    screen?.setStatus("");
    if (!statusLineActive) return;
    stdout.write("\r\x1b[K");
    statusLineActive = false;
  }

  // Display writes go straight to the output stream and never depend on
  // whether the input is still open, so piped or redirected sessions still
  // show everything. Only reads are gated on closed.
  function out(text) {
    flushResponse();
    commandPicker?.clear();
    clearStatusLine();
    if (streaming) { writeDisplay("\n"); streaming = false; }
    writeDisplay(`${terminalText(text)}\n`);
  }

  // fresh: only a line typed after the prompt appears may answer (approvals,
  // secrets). Lines a person entered earlier stay queued for the next task.
  // Piped input has no "earlier": it is always read in order.
  function readLine(promptText, { signal, secret = false, commands = promptText === undefined, fresh = false } = {}) {
    flushResponse();
    promptText ??= color.cyan("  › ");
    // Lines typed (or piped) before a prompt was shown are kept, not dropped,
    // and survive the input stream ending right after them.
    const buffered = fresh && typed ? undefined : lineBuffer.shift();
    if (buffered !== undefined) return Promise.resolve(buffered);
    if (closed) return Promise.resolve(null);
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      clearStatusLine();
      if (streaming) { writeDisplay("\n"); streaming = false; }
      commandPicker?.setEnabled(commands && !secret);
      const history = secret ? [...(rl.history || [])] : null;
      if (secret) secretInput = true;
      function finish(value) {
        commandPicker?.setEnabled(false);
        const index = waiters.indexOf(finish);
        if (index !== -1) waiters.splice(index, 1);
        signal?.removeEventListener("abort", cancelRead);
        if (secret) {
          secretInput = false;
          rl.history?.splice(0, rl.history.length, ...history);
          if (!screen) writeDisplay("\n");
        }
        else if (value !== null) lastInput = value;
        rl.setPrompt("");
        resolve(value);
      }
      function cancelRead() {
        if (interactive) rl.write(null, { ctrl: true, name: "u" });
        finish(null);
      }
      waiters.push(finish);
      signal?.addEventListener("abort", cancelRead, { once: true });
      if (!screen && (secret || !interactive)) stdout.write(promptText);
      rl.setPrompt(promptText);
      // true: the cursor stays at the end of a line typed before the prompt.
      if (interactive) rl.prompt(true);
    });
  }

  // A line still being typed when a fresh prompt opens is not its answer
  // either: Enter queues it like any line entered while Wingman works, and
  // only then does the prompt read. Resolves false when that wait is cancelled.
  const hasDraft = () => interactive && Boolean(rl.line || pastedLines.length);
  async function settleDraft(signal) {
    while (hasDraft()) {
      out(color.dim("  You were typing: Enter keeps that line for the next task. Then answer."));
      const draft = await readLine(undefined, { signal, fresh: true, commands: false });
      if (draft === null) return false;
      lineBuffer.push(draft);
    }
    return true;
  }

  // With no line in progress the prompt opens before this returns.
  function readFresh(promptText, options = {}) {
    const read = () => readLine(promptText, { ...options, fresh: true });
    if (!hasDraft()) return read();
    return settleDraft(options.signal).then((settled) => settled ? read() : null);
  }

  // Bracketed paste: a multi-line paste arrives between paste-start and
  // paste-end keys and becomes one submission rather than one per line.
  // Piped (non-TTY) input keeps one submission per line.
  let pasting = false;
  const pastedLines = [];
  if (interactive) {
    stdout.write("\x1b[?2004h");
    stdin.on("keypress", onPasteKey);
  }
  function onPasteKey(_text, key) {
    if (key?.name === "paste-start") pasting = true;
    else if (key?.name === "paste-end") {
      pasting = false;
      // A paste that ended with a newline is complete; otherwise the pasted
      // lines are sent with the line being edited when Enter is pressed.
      if (pastedLines.length && !rl.line) handleLine(pastedLines.splice(0).join("\n"));
      else if (pastedLines.length) screen?.setStatus(`${pastedLines.length} pasted ${pastedLines.length === 1 ? "line" : "lines"} will be sent with this one · Ctrl+C discards`);
    }
  }

  rl.on("line", (line) => {
    if (pasting) { pastedLines.push(line); return; }
    if (pastedLines.length) line = [...pastedLines.splice(0), line].join("\n");
    handleLine(line);
  });

  function handleLine(line) {
    if (busy && !secretInput && line.trim() === "/stop") {
      ui.onCancel(false, "/stop");
      return;
    }
    if (busy && !secretInput && /^\/(?:update|task|btw)(?:\s|$)/i.test(line.trim())) {
      // Do not feed steering (or a side question) into an approval prompt or the next task's input.
      ui.onSubmit(line);
      if (waiters.length && interactive) rl.prompt();
      return;
    }
    if (busy && !secretInput && ["/activity", "/thinking", "/status"].includes(line.trim())) {
      if (line.trim() === "/activity") ui.toggleActivity();
      else if (line.trim() === "/thinking") ui.toggleCollapsed();
      else ui.showStatus();
      if (waiters.length && interactive) rl.prompt();
      return;
    }
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else lineBuffer.push(line);
  }

  rl.on("SIGINT", () => {
    pastedLines.length = 0;
    // A second Ctrl+C while a stop is still in progress quits: cancellation
    // can hang in a tool or request that ignores it.
    if (busy && phase === "Stopping") {
      out(color.yellow("  Still stopping; quitting Wingman."));
      try { ui.onExit(); } catch {}
      return;
    }
    // Ctrl+C cancels the active request, or quits when idle. The pending read
    // resolves to null so no prompt is left dangling; the main loop re-prompts.
    const waiter = waiters.shift();
    if (waiter) waiter(null);
    try { ui.onCancel(true, "Ctrl+C"); } catch {}
  });

  // Gives the terminal back as the shell left it: bracketed paste off and the
  // alternate screen closed. Synchronous, so it also runs as the process ends.
  let restored = !interactive;
  function restoreTerminal() {
    if (restored) return;
    restored = true;
    stdout.write("\x1b[?2004l");
    screen?.close();
  }
  // However the process ends (a crash, process.exit, a signal), not only
  // through teardown. A signal skips Node's own reset of raw mode.
  const unhookExit = interactive
    ? restoreOnExit(() => { restoreTerminal(); stdin.setRawMode?.(false); }, host)
    : () => {};

  // One teardown for both the input closing and ui.close().
  function teardown() {
    if (closed) return false;
    closed = true;
    commandPicker?.dispose();
    flushResponse();
    if (interactive) stdin.removeListener("keypress", onPasteKey);
    unhookExit();
    restoreTerminal();
    stdout.removeListener("resize", onResize);
    clearInterval(statusTimer);
    clearStatusLine();
    for (const waiter of waiters.splice(0)) waiter(null);
    resolveClose();
    return true;
  }

  rl.on("close", teardown);

  let hasOutputEntry = false;

  function colorForRole(name) {
    const key = ROLE_COLORS[name];
    return key ? color[key] : String;
  }

  const ui = {
    onSubmit: () => {},
    onCancel: () => {},
    onExit: () => {},

    get closed() { return closed; },
    get viewMode() { return viewMode; },
    get collapsed() { return collapsed; },

    waitForClose() { return closedPromise; },

    readLine,

    // Lines already received but not yet consumed. The main loop drains these
    // even after the input stream ends, so piped sessions run every command.
    pendingInput() { return lineBuffer.length; },

    setMeta(meta = {}) {
      if (typeof meta.guidanceEnabled === "boolean") guidanceEnabled = meta.guidanceEnabled;
      if (meta.toolMode) toolMode = meta.toolMode;
      if (Number.isInteger(meta.skillCount)) skillCount = meta.skillCount;
    },

    setState(value, isBusy = false) {
      phase = value;
      busy = isBusy;
      if (busy) {
        if (!statusTimer && interactive) statusTimer = setInterval(() => renderStatus(phase), 250);
        statusTimer?.unref?.();
        renderStatus(value);
      } else {
        clearInterval(statusTimer);
        statusTimer = null;
        clearStatusLine();
      }
    },

    setPlan(plan = []) {
      if (!plan.length) return;
      const marks = { pending: "[ ]", in_progress: "[~]", done: "[x]", blocked: "[!]" };
      const done = plan.filter((item) => item.status === "done").length;
      out(color.dim(`  Plan · ${done}/${plan.length} done`));
      for (const item of plan) {
        const line = `  ${marks[item.status] ?? "[ ]"} ${compactLine(item.text, (stdout.columns || 80) - 8)}`;
        out(item.status === "in_progress" ? color.cyan(line) : item.status === "done" ? color.dim(line) : line);
      }
    },

    beginRun() {
      run = { started: Date.now(), steps: 0, errors: 0 };
      usageText = "";
    },

    setUsage(usage = {}) {
      usageText = usage.text || "";
    },

    endRun(outcome = "Finished") {
      if (!run) return;
      // The outcome word is coloured by its tone, as the desktop colours its badge.
      const tint = OUTCOME_TINTS[outcomeTone(outcome)];
      const details = ` · ${elapsedLabel(Date.now() - run.started)} · ${run.steps} actions${run.errors ? ` · ${run.errors} tool errors` : ""}${usageText ? ` · ${usageText}` : ""}`;
      out(`  ${tint ? color[tint](outcome) : color.dim(outcome)}${color.dim(details)}`);
      run = null;
    },

    // nested: { agent } for a subagent's call. Its lines are indented under
    // the delegation, which keeps the status line.
    toolStarted(tool, nested) {
      if (nested) return;
      phase = describeTool(tool);
      renderStatus(phase);
    },

    toolFinished(tool, result, nested) {
      if (run) run.steps++;
      const failed = isToolFailure(result);
      const label = nested ? `${nested.agent} › ${describeTool(tool)}` : describeTool(tool);
      const indent = nested ? "      " : "  ";
      if (failed) {
        if (run) run.errors++;
        ui.message("ERROR", `${label}\n${result.error || `Exit ${result.exit_code}: ${result.stderr || "command failed"}`}`);
      } else if (result?.action === "agent_report") {
        out(color.dim(`${indent}${result.status === "complete" ? "✓" : "•"} ${label} · ${result.status}`));
      } else if (activityVisible) out(color.dim(`${indent}✓ ${label} · ${compactLine(toolStepSummary(tool, result), 80)}`));
      for (const warning of result?.warnings || []) out(color.yellow(`  ${compactLine(warning, 200)}`));
    },

    showStatus() {
      out(`  ${phase}${run ? ` · ${elapsedLabel(Date.now() - run.started)} · ${run.steps} actions` : ""}\n  ${process.env.MODEL || "No model"} · ${toolMode} tools · guidance ${guidanceEnabled ? "on" : "off"}`);
    },

    enterConversation() {
      viewMode = "conversation";
    },

    showSplash() {
      const lines = welcomeLines({ model: process.env.MODEL, workspace: process.cwd(), toolMode, skillCount }, (stdout.columns || 80) - 4);
      out("");
      lines.forEach((line, index) => out(`  ${index === 0 ? color.cyan(color.bold(line)) : index === 6 ? line : color.dim(line)}`));
      out("");
      viewMode = "splash";
    },

    message(role, text) {
      const entry = { role: String(role), text: String(text) };
      if (/ERROR/i.test(entry.role)) recordDiagnostic("ui_error", { error: entry.text });
      entries.push(entry);
      if (entries.length > 300) entries.shift();
      const name = terminalText(entry.role).toUpperCase();
      if (interactive && !screen && name === "YOU" && text === lastInput) return entry;
      if (name === "THINKING" && collapsed) return entry;
      if (name === "TOOL" && !activityVisible) return entry;
      if (hasOutputEntry) out("");
      hasOutputEntry = true;
      out(`  ${colorForRole(name)(name === "EDITH" ? "WINGMAN" : name)}`); // "EDITH" is the protocol role id
      if (name === "EDITH") {
        responseRenderer = createMarkdownRenderer(color,
          (text) => { writeDisplay(text); streaming = !text.endsWith("\n"); },
          (text) => screen?.setPreview(text));
        entry.renderer = responseRenderer;
        if (entry.text) { responseRenderer.write(entry.text); responseRenderer.flush(); }
      } else if (entry.text) out(entry.text);
      return entry;
    },

    append(entry, text) {
      if (!entries.includes(entry)) return;
      entry.text += text;
      if (terminalText(entry.role).toUpperCase() === "THINKING" && collapsed) return;
      commandPicker?.clear();
      clearStatusLine();
      if (entry.renderer) entry.renderer.write(text);
      else { writeDisplay(terminalText(text)); streaming = !text.endsWith("\n"); }
    },

    activity(text) {
      activityEntries.push(`${new Date().toLocaleTimeString()}  ${text}`);
      if (activityEntries.length > 100) activityEntries.shift();
      if (activityVisible) out(`${color.dim(`[${new Date().toLocaleTimeString()}]`)} ${text}`);
      else if (/^(?:Configuration warning|Guidance warning|Recovery .*failed|Retry |Bridge protocol error|MAX_TOOL_ROUNDS ignored)/i.test(text)) out(color.yellow(`  ${compactLine(text, 160)}`));
    },

    clearActivity() { activityEntries.length = 0; },
    hideActivity() { activityVisible = false; },

    toggleActivity() {
      activityVisible = !activityVisible;
      out(`Activity log ${activityVisible ? "on" : "off"}.`);
      if (activityVisible) {
        for (const entry of activityEntries.slice(-12)) out(color.dim(`  ${entry}`));
      }
    },

    toggleCollapsed() {
      collapsed = !collapsed;
      out(`Reasoning ${collapsed ? "hidden" : "shown"}.`);
      if (!collapsed) {
        for (const entry of entries) {
          if (terminalText(entry.role).toUpperCase() === "THINKING" && entry.text) {
            out("--- THINKING ---");
            out(entry.text);
          }
        }
      }
    },

    follow() {},
    focusInput() {},
    cancelModal() { for (const waiter of waiters.splice(0)) waiter(null); },

    restoreInput(_text) {},

    reset() {
      entries.length = 0;
      collapsed = true;
      phase = "Ready";
      ui.setState("Ready");
      run = null;
      viewMode = "splash";
      hasOutputEntry = false;
      ui.showSplash();
    },

    notice(title, text) {
      out(`\n  ${color.cyan(terminalText(title))}\n\n${terminalText(text)}\n`);
      return Promise.resolve(false);
    },

    // One line from the background learning loop.
    learned(notice = {}) {
      const undo = notice.kind === "skill" && notice.status === "applied" && notice.name ? ` (undo: /skills undo ${notice.name})` : "";
      out(color.dim(`  ${compactLine(terminalText(notice.text ?? ""), 200)}${undo}`));
    },

    // This chat's elevated (Administrator) session started or ended.
    adminSession({ active } = {}) {
      out(color.dim(active ? "  [ADMIN] Elevated session started." : "  [ADMIN] Elevated session closed."));
    },

    // Resolves true (once), "always" (and remember a rule) or false.
    // alwaysScope says what "a" saves; alwaysUnavailable why it is not offered.
    async confirmTool(tool, { signal, allowAlways = false, alwaysScope, alwaysUnavailable } = {}) {
      // readLine is the single gatekeeper: piped input is honored even
      // after EOF, and null (closed, drained) denies. At a keyboard only
      // what is typed after the request is shown can answer it.
      if (signal?.aborted) return false;
      // Risky shell commands lead with their ⚠ findings (see formatToolApproval).
      const risky = tool?.risk?.findings?.length;
      let heading = risky ? color.yellow(color.bold("Approve RISKY local operation?")) : "Approve local operation?";
      // Elevated commands (run_shell_elevated) are marked [ADMIN].
      if (tool?.elevated === true) heading = color.yellow(color.bold(`[ADMIN] Approve ${risky ? "RISKY " : ""}command as Administrator?`));
      const privileges = tool?.elevated === true
        ? "Runs as Administrator (elevated, UAC); not a sandbox."
        : "Runs with your privileges; not a sandbox.";
      out(`\n${heading}\n${formatToolApproval(tool, { color })}\n\n${privileges}`);
      if (allowAlways && typeof alwaysScope === "string" && alwaysScope) {
        out(color.dim(`  a = always: skips this prompt from now on for ${alwaysScope}. Remove it in ${APPROVALS_PATH}.`));
      } else if (typeof alwaysUnavailable === "string" && alwaysUnavailable) {
        out(color.dim(`  Always allow is not offered: ${alwaysUnavailable}`));
      }
      if (hasDraft() && !await settleDraft(signal)) return false;
      for (;;) {
        const shownAt = now();
        const answer = await readLine(allowAlways ? "  Approve? [y/N/a=always] › " : "  Approve? [y/N] › ", { signal, fresh: true });
        const choice = answer?.trim().toLowerCase();
        const approves = choice === "y" || (allowAlways && choice === "a");
        if (approves && typed && now() - shownAt < APPROVAL_ARM_DELAY_MS) {
          out(color.yellow("  That came too soon after the request appeared to count. Answer again."));
          continue;
        }
        if (!approves) return false;
        return choice === "a" ? "always" : true;
      }
    },

    async ask(label, secret = false, options = {}) {
      const initial = !secret && typeof options.initial === "string" && options.initial
        ? ` [default: ${options.initial}]`
        : "";
      const promptText = `  ${terminalText(label)}${terminalText(initial)}: `;
      const answer = await (secret ? readFresh(promptText, { secret }) : readLine(promptText));
      if (answer === null) throw new Error(options.cancelMessage || "Cancelled.");
      return answer || (secret ? options.initial || "" : "");
    },

    // ask_user (src/agent/ask-user.js): the question, its numbered choices,
    // then one line: a number picks a choice, other text is the answer, and
    // an empty line leaves it unanswered. Resolves the answer or null.
    async askUser({ question, options = [], signal } = {}) {
      if (signal?.aborted) return null;
      out(`\n${color.bold("Wingman asks:")} ${terminalText(question)}`);
      options.forEach((option, index) => out(`  ${index + 1}. ${terminalText(option)}`));
      if (hasDraft() && !await settleDraft(signal)) return null;
      const answer = await readLine(options.length ? "  Answer (a number or your own words; Enter skips) › " : "  Answer (Enter skips) › ",
        { signal, fresh: true, commands: false });
      const text = answer?.trim();
      if (!text) return null;
      const index = /^\d+$/.test(text) ? Number(text) - 1 : -1;
      return options[index] ?? text;
    },

    // The unfinished task the next message continues: one line once the run ends.
    setContinuation(value) {
      if (value?.objective) out(color.dim(`  Your next message continues "${compactLine(terminalText(value.objective), 60)}" (${terminalText(value.outcome)}). /task new starts a new task instead.`));
    },

    // Secure credential prompt for a remote host: the password is read with
    // hidden input and never echoed or kept in history. Resolves
    // { username, password } or null (cancelled).
    async requestCredential({ host, address, signal } = {}) {
      if (signal?.aborted) return null;
      out(`\n${color.bold(`Credential for ${terminalText(host ?? "")}${address ? ` (${terminalText(address)})` : ""}`)}\n` +
        "Stored encrypted for your Windows account (DPAPI); the model only sees the credential name. Enter cancels.");
      const username = await readFresh("  User name (DOMAIN\\user): ", { signal, commands: false });
      if (username === null || !username.trim()) return null;
      const password = await readFresh("  Password: ", { signal, secret: true });
      if (password === null || !password) return null;
      return { username: username.trim(), password };
    },

    async pickModel(models, total) {
      if (!models?.length) return null;
      const shown = models.slice(0, 50);
      out(`\nModels (${shown.length}/${total}):`);
      shown.forEach((id, index) => {
        out(`  ${index + 1}. ${id}${id === process.env.MODEL ? "  [current]" : ""}`);
      });
      if (models.length > shown.length) out(`  ...and ${models.length - shown.length} more; refine with /models <filter>`);
      const answer = await readLine("Select number (Enter cancels): ");
      if (answer === null || !answer.trim()) return null;
      const index = Number(answer.trim()) - 1;
      return Number.isInteger(index) && models[index] ? models[index] : null;
    },

    async pickSetting(items) {
      if (!items?.length) return null;
      out("\nSettings:");
      items.forEach((item, index) => { out(`  ${index + 1}. ${item.label}`); });
      const answer = await readLine("Select number (Enter cancels): ");
      if (answer === null || !answer.trim()) return null;
      const index = Number(answer.trim()) - 1;
      return items[index]?.key ?? null;
    },

    async editGuidance(text, save) {
      // No in-terminal editor: hand a temp file to $EDITOR (notepad on
      // Windows) and save whatever comes back.
      const tmp = stageGuidanceTempFile(text);
      if (!tmp) return null;
      const launched = launchExternalEditor(tmp);
      if (!launched) return null;
      const edited = readEditedGuidance(tmp, text);
      if (edited === null) return null;
      try {
        return save(edited);
      } catch (err) {
        out(`Save failed: ${err.message}`);
        return null;
      }
    },

    close() {
      if (teardown()) try { rl.close(); } catch {}
    },
  };

  // Writes `text` to a throwaway temp file for editGuidance to hand to an
  // external editor. Returns the path, or null (and reports the error) on
  // failure.
  function stageGuidanceTempFile(text) {
    const tmp = join(tmpdir(), `edith-agents-${process.pid}-${randomUUID()}.md`);
    try {
      writeFileSync(tmp, text, "utf8");
      return tmp;
    } catch (err) {
      out(`Could not stage AGENTS.md for editing: ${err.message}\nEdit ${workspaceAgentsPath()} directly instead.`);
      return null;
    }
  }

  // Runs $EDITOR/$VISUAL (or the platform fallback) on the staged temp file,
  // blocking until it closes. Returns whether the editor launched successfully.
  function launchExternalEditor(tmpPath) {
    const editor = editorCommand();
    out(`Opening ${workspaceAgentsPath()} in ${editor.command}. Save and close the editor, or close without saving to discard.`);
    screen?.suspend();
    try {
      runEditor(tmpPath, editor);
      return true;
    } catch (err) {
      out(`Could not launch editor: ${err.message}`);
      rmSync(tmpPath, { force: true });
      return false;
    } finally { screen?.resume(); }
  }

  // Reads back the edited temp file and cleans it up. Returns null if it's
  // unreadable or unchanged from `original`, else the new text.
  function readEditedGuidance(tmpPath, original) {
    try {
      const edited = readFileSync(tmpPath, "utf8");
      return edited === original ? null : edited;
    } catch {
      return null;
    } finally {
      rmSync(tmpPath, { force: true });
    }
  }

  return ui;
}
