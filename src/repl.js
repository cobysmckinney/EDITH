import { recordDiagnostic } from "./diagnostics.js";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { terminalText, formatToolApproval, createColorizer } from "./ui-helpers.js";
import { createTerminalScreen, restoreOnExit } from "./terminal-screen.js";
import { createMarkdownRenderer } from "./terminal-markdown.js";
import { createCommandPicker } from "./command-picker.js";
import { completeCommand, compactLine, describeTool, elapsedLabel, welcomeLines } from "./repl-style.js";
import { outcomeTone } from "./outcomes.js";
import {
  APPROVAL_ARM_DELAY_MS, TOO_SOON_TEXT, isWarningActivity, busyCommand, runViewCommand, runDetails, statusText,
  toolFinishedOutput, approvalText, optionAnswer, learnedText, continuationText, credentialPrompt, editGuidanceExternally,
} from "./terminal-ui-shared.js";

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
        discardTypedLine();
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

  // What was typed into a cancelled prompt is not the next line: a secret
  // would be drawn in clear at the next prompt and sent on Enter. Ctrl+U
  // only deletes up to the cursor, so the cursor goes to the end first.
  function discardTypedLine() {
    if (!interactive) return;
    rl.write(null, { ctrl: true, name: "e" });
    rl.write(null, { ctrl: true, name: "u" });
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
    const command = busy && !secretInput ? busyCommand(line) : null;
    if (command === "stop") {
      ui.onCancel(false, "/stop");
      return;
    }
    if (command === "steer") {
      // Do not feed steering (or a side question) into an approval prompt or the next task's input.
      ui.onSubmit(line);
      if (waiters.length && interactive) rl.prompt();
      return;
    }
    if (command) {
      runViewCommand(ui, command);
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
    if (waiter) { discardTypedLine(); waiter(null); }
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
      const details = ` · ${runDetails(run, Date.now() - run.started, usageText)}`;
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
      const { error, lines } = toolFinishedOutput(tool, result, nested, { activityVisible });
      if (error) {
        if (run) run.errors++;
        ui.message("ERROR", error);
      }
      for (const line of lines) out(color[line.tone](line.text));
    },

    showStatus() {
      out(statusText({ phase, run, elapsedMs: run ? Date.now() - run.started : 0, toolMode, guidanceEnabled }));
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
      else if (isWarningActivity(text)) out(color.yellow(`  ${compactLine(text, 160)}`));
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
      out(color.dim(`  ${learnedText(notice)}`));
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
      // Risky and elevated ([ADMIN], run_shell_elevated) requests stand out.
      const approval = approvalText(tool, { allowAlways, alwaysScope, alwaysUnavailable });
      const heading = approval.risky || approval.elevated ? color.yellow(color.bold(approval.heading)) : approval.heading;
      out(`\n${heading}\n${formatToolApproval(tool, { color })}\n\n${approval.privileges}`);
      if (approval.always) out(color.dim(`  a = always: ${approval.alwaysText}`));
      else if (approval.unavailableText) out(color.dim(`  ${approval.unavailableText}`));
      if (hasDraft() && !await settleDraft(signal)) return false;
      for (;;) {
        const shownAt = now();
        const answer = await readLine(allowAlways ? "  Approve? [y/N/a=always] › " : "  Approve? [y/N] › ", { signal, fresh: true });
        const choice = answer?.trim().toLowerCase();
        const approves = choice === "y" || (allowAlways && choice === "a");
        if (approves && typed && now() - shownAt < APPROVAL_ARM_DELAY_MS) {
          out(color.yellow(`  ${TOO_SOON_TEXT}`));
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
      return optionAnswer(answer, options);
    },

    // The unfinished task the next message continues: one line once the run ends.
    setContinuation(value) {
      const text = continuationText(value);
      if (text) out(color.dim(`  ${text}`));
    },

    // Secure credential prompt for a remote host: the password is read with
    // hidden input and never echoed or kept in history. Resolves
    // { username, password } or null (cancelled).
    async requestCredential({ host, address, signal } = {}) {
      if (signal?.aborted) return null;
      const prompt = credentialPrompt({ host, address });
      out(`\n${color.bold(prompt.title)}\n${prompt.note}`);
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

    // AGENTS.md is edited in $EDITOR while the screen is released.
    editGuidance(text, save) {
      return editGuidanceExternally(text, save, {
        out,
        suspend: async (callback) => { screen?.suspend(); try { return callback(); } finally { screen?.resume(); } },
      });
    },

    close() {
      if (teardown()) try { rl.close(); } catch {}
    },
  };

  return ui;
}
