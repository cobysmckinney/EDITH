// The terminal interface's state and its half of the agent's UI contract
// (the same methods as src/repl.js and src/headless-ui.js). It owns the
// transcript, the live run, prompts and the composer as plain values; the Ink
// view (src/tui/view.js) only draws a snapshot and forwards keys, so all of
// this is tested without a terminal (test/tui.test.js).
//
// The transcript has two parts. Committed items never change again and are
// printed once into the terminal's own scrollback (Ink's <Static>). The live
// part below them (the line being streamed, running steps, the plan, a
// prompt, the composer and the status bar) is redrawn in place.
import { stripVTControlCharacters } from "node:util";
import { recordDiagnostic } from "../diagnostics.js";
import { terminalText, formatToolApproval, createColorizer } from "../ui-helpers.js";
import { createMarkdownRenderer } from "../terminal-markdown.js";
import { commandSuggestions, compactLine, describeTool } from "../repl-style.js";
import { toolStepSummary } from "../tool-presentation.js";
import { isToolFailure } from "../tool-results.js";
import { outcomeTone } from "../outcomes.js";
import { isReplyRole } from "../ui-roles.js";
import { appendTail } from "../desktop/step-progress.js";
import {
  APPROVAL_ARM_DELAY_MS, TOO_SOON_TEXT, isWarningActivity, busyCommand, runViewCommand, runDetails, statusText,
  toolFinishedOutput, approvalText, optionAnswer, learnedText, continuationText, credentialPrompt, editGuidanceExternally, problemText,
} from "../terminal-ui-shared.js";
import * as editor from "./editor.js";

export { APPROVAL_ARM_DELAY_MS };

// Committed items are handed to <Static> in batches: once a batch is this
// long the next item starts a new one, so the array the view holds stays small.
const BATCH_LIMIT = 300;
const MAX_ENTRIES = 300;
const MAX_STEPS = 60;
const PICKER_ROWS = 6;
const PICK_ROWS = 10;
const MAX_CARD_LINES = 12;
const MAX_LIVE_PLAN = 8;

const plain = (value) => terminalText(stripVTControlCharacters(String(value ?? "")));
const roleName = (role) => terminalText(role).toUpperCase();

export function createTuiController({ now = Date.now } = {}) {
  const color = createColorizer({ isTTY: true });
  const listeners = new Set();
  let snapshot = null;
  let closed = false;
  // Set by src/tui/index.js: releases the terminal while a callback runs
  // (an external editor), and ends the Ink app.
  let suspendTerminal = async (callback) => callback();
  let onClose = () => {};

  // ---- transcript -------------------------------------------------------
  let itemId = 0;
  let batch = { key: 0, items: [] };
  const entries = [];
  const activityEntries = [];
  let lastEchoed = null;

  function commit(item) {
    if (batch.items.length >= BATCH_LIMIT) batch = { key: batch.key + 1, items: [] };
    batch.items.push({ id: ++itemId, ...item });
    changed();
  }

  // A line or block of text, already coloured by our own colorizer.
  function out(text, tone) {
    sealStream();
    commit({ kind: "text", text: terminalText(text), tone });
  }

  // ---- streaming --------------------------------------------------------
  // The message being streamed: completed lines are committed as they arrive,
  // the unfinished last line is shown live (partial).
  let stream = null;
  let partial = "";
  let emitted = "";
  let emitScheduled = false;

  function flushEmitted() {
    emitScheduled = false;
    if (!emitted) return;
    const text = emitted.replace(/\n$/, "");
    emitted = "";
    commit({ kind: "stream", text: text || " ", tone: stream?.tone });
  }

  function emitLine(text) {
    emitted += text;
    if (!emitScheduled) { emitScheduled = true; queueMicrotask(flushEmitted); }
  }

  // A plain-text streamer for reasoning: whole lines out, the rest previewed.
  function createPlainStreamer(paint) {
    let pending = "";
    return {
      write(text) {
        pending += plain(text);
        let index;
        while ((index = pending.indexOf("\n")) !== -1) {
          emitLine(`${paint(pending.slice(0, index))}\n`);
          pending = pending.slice(index + 1);
        }
        partial = paint(pending);
      },
      flush() {
        partial = "";
        if (pending) { emitLine(paint(pending)); pending = ""; }
      },
    };
  }

  // The renderer stays on the entry, so a message sealed by a line printed
  // while it streams goes on rendering when its next addition arrives.
  function startStream(entry, renderer, tone) {
    sealStream();
    stream = { entry, renderer, tone };
    entry.streamer = stream;
    entry.renderer = renderer;
    entry.tone = tone;
  }

  // Prints a reasoning entry and leaves it streaming what is appended to it.
  function streamReasoning(entry) {
    commit({ kind: "role", role: "THINKING" });
    startStream(entry, createPlainStreamer(color.dim), "dim");
    if (entry.text) entry.streamer.renderer.write(entry.text);
  }

  // Ends the current stream's live line: what was previewed is committed.
  function sealStream() {
    if (!stream) return;
    const current = stream;
    current.renderer.flush();
    flushEmitted();
    stream = null;
    partial = "";
    current.entry.streamer = null;
  }

  // ---- run and status ---------------------------------------------------
  let phase = "Ready";
  let busy = false;
  let run = null;
  let usageText = "";
  let steps = [];
  let plan = [];
  let thinking = null;
  let collapsed = true;
  let activityVisible = false;
  let viewMode = "splash";
  const meta = { guidanceEnabled: true, toolMode: "bridge", skillCount: 0 };
  let hint = "";

  // ---- input ------------------------------------------------------------
  let draft = editor.emptyDraft();
  const history = editor.createHistory(100);
  const lineBuffer = [];
  const waiters = [];
  const cards = [];
  let picker = { query: null, selected: 0, dismissed: false };

  function changed() {
    snapshot = null;
    for (const listener of listeners) listener();
  }

  function setHint(text) { hint = text; changed(); }

  // ---- reading lines ----------------------------------------------------
  // A line answers the front waiter, or waits in lineBuffer for the next
  // readLine (typed ahead while Wingman works). label: the question shown in
  // the composer (setup questions, credentials); none for the main prompt.
  function deliver(waiter, line) {
    const index = waiters.indexOf(waiter);
    if (index !== -1) waiters.splice(index, 1);
    waiter.signal?.removeEventListener("abort", waiter.abort);
    if (waiter.stash) {
      draft = waiter.stash;
      waiter.stash = null;
    } else if (index === 0 && (waiter.label || waiter.secret)) {
      // What was typed into a cancelled question is its answer, never the
      // next message: a secret would be drawn in clear and sent on Enter.
      draft = editor.emptyDraft();
    }
    if (line !== null) echo(line, waiter);
    changed();
    waiter.resolve(line);
  }

  function echo(line, { label, secret } = {}) {
    if (label) {
      commit({ kind: "answer", label, text: secret ? "•".repeat(Math.min(line.length, 12)) : line });
    } else if (line.trim()) {
      sealStream();
      lastEchoed = line;
      commit({ kind: "user", text: plain(line) });
    }
  }

  function readLine(promptText, { signal, secret = false, commands = promptText === undefined, fresh = false } = {}) {
    // fresh: only a line typed after the question appears may answer it.
    // Lines typed earlier stay queued for the next task.
    if (!fresh && lineBuffer.length) {
      const line = lineBuffer.shift();
      echo(line);
      changed();
      return Promise.resolve(line);
    }
    if (closed || signal?.aborted) return Promise.resolve(null);
    sealStream();
    return new Promise((resolve) => {
      const label = promptText === undefined ? "" : compactLine(plain(promptText).replace(/\s*[›:]\s*$/, ""), 120, { preserveSpacing: true }).trim();
      const waiter = { label, secret, commands: commands && !secret, resolve, signal, stash: null };
      waiter.abort = () => deliver(waiter, null);
      signal?.addEventListener("abort", waiter.abort, { once: true });
      // A draft typed before a fresh question is kept aside, not taken as its answer.
      if (fresh && draft.text) { waiter.stash = draft; draft = editor.emptyDraft(); }
      waiters.push(waiter);
      changed();
    });
  }

  // Enter in the composer.
  function submitDraft() {
    const front = waiters[0];
    const line = draft.text;
    const question = cards[0]?.kind === "question" ? cards[0] : null;
    if (question) {
      draft = editor.emptyDraft();
      answerQuestion(question, line);
      return;
    }
    if (!front?.secret) history.add(line);
    draft = editor.emptyDraft();
    picker = { query: null, selected: 0, dismissed: false };
    handleLine(line);
  }

  // Commands that act at once while a task runs, as in the readline REPL.
  function handleLine(line) {
    const answering = waiters[0]?.label;
    const command = busy && !answering ? busyCommand(line) : null;
    if (command === "stop") { ui.onCancel(false, "/stop"); changed(); return; }
    if (command === "steer") {
      echo(line);
      ui.onSubmit(line);
      changed();
      return;
    }
    if (command) { runViewCommand(ui, command); return; }
    const waiter = waiters[0];
    if (waiter) deliver(waiter, line);
    else if (line.trim()) { lineBuffer.push(line); changed(); }
  }

  // ---- prompt cards -----------------------------------------------------
  // Approvals, questions and pickers. One is shown at a time; the rest wait.
  function openCard(card, signal) {
    if (signal?.aborted) return Promise.resolve(card.cancelValue);
    sealStream();
    return new Promise((resolve) => {
      card.resolve = (value) => {
        const index = cards.indexOf(card);
        if (index === -1) return;
        cards.splice(index, 1);
        signal?.removeEventListener("abort", card.abort);
        if (index === 0 && cards[0]) cards[0].shownAt = now();
        card.onResolve?.(value);
        changed();
        resolve(value);
      };
      card.abort = () => card.resolve(card.cancelValue);
      signal?.addEventListener("abort", card.abort, { once: true });
      if (!cards.length) card.shownAt = now();
      cards.push(card);
      changed();
    });
  }

  const cancelCard = (card) => card.resolve(card.cancelValue);

  function approvalChoices(card) {
    return card.allowAlways ? ["yes", "no", "always"] : ["yes", "no"];
  }

  function chooseApproval(card, choice) {
    if (choice !== "no" && now() - card.shownAt < APPROVAL_ARM_DELAY_MS) {
      setHint(TOO_SOON_TEXT);
      return;
    }
    card.resolve(choice === "yes" ? true : choice === "always" ? "always" : false);
  }

  function answerQuestion(card, text) {
    card.resolve(optionAnswer(text, card.options, card.selected >= 0 ? card.options[card.selected] : null));
  }

  function pickMatches(card) {
    const query = card.filter.toLowerCase();
    return query ? card.items.filter((item) => item.label.toLowerCase().includes(query)) : card.items;
  }

  function cardKey(card, input, key) {
    if (key.escape) { cancelCard(card); return; }
    if (card.kind === "approval") {
      const choices = approvalChoices(card);
      const letter = input?.toLowerCase();
      if (letter === "y") chooseApproval(card, "yes");
      else if (letter === "n") chooseApproval(card, "no");
      else if (letter === "a" && card.allowAlways) chooseApproval(card, "always");
      else if (key.leftArrow || key.rightArrow || key.tab) {
        card.choice = (card.choice + (key.leftArrow ? -1 : 1) + choices.length) % choices.length;
        changed();
      } else if (key.return) chooseApproval(card, choices[card.choice]);
      return;
    }
    if (card.kind === "pick") {
      const matches = pickMatches(card);
      if (key.return) { card.resolve(matches[card.selected]?.value ?? null); return; }
      if (key.upArrow || key.downArrow) {
        if (matches.length) card.selected = (card.selected + (key.upArrow ? -1 : 1) + matches.length) % matches.length;
      } else if (key.backspace || key.delete) { card.filter = card.filter.slice(0, -1); card.selected = 0; }
      else if (input && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(input)) { card.filter += input; card.selected = 0; }
      changed();
    }
  }

  // ---- command picker ---------------------------------------------------
  function commandsAllowed() {
    const front = waiters[0];
    return !cards.length && (!front || front.commands);
  }

  function pickerMatches() {
    if (!commandsAllowed() || !draft.text.startsWith("/") || /\s/.test(draft.text) || draft.cursor !== draft.text.length) return [];
    if (picker.query !== draft.text) picker = { query: draft.text, selected: 0, dismissed: false };
    if (picker.dismissed) return [];
    const matches = commandSuggestions(draft.text);
    if (matches.length === 1 && matches[0].command === draft.text) return [];
    return matches;
  }

  // Tab inserts the chosen command; Enter also runs one that takes nothing.
  function completeCommand(run) {
    const matches = pickerMatches();
    const item = matches[Math.min(picker.selected, matches.length - 1)];
    if (!item) return false;
    if (run && !item.usage) {
      draft = { text: item.command, cursor: item.command.length };
      submitDraft();
      return true;
    }
    const text = `${item.command} `;
    draft = { text, cursor: text.length };
    picker = { query: text, selected: 0, dismissed: true };
    changed();
    return true;
  }

  // ---- keys -------------------------------------------------------------
  function setDraft(next) {
    if (next === draft) return;
    draft = next;
    changed();
  }

  // Ctrl+C: clears an idle draft; otherwise cancels the prompt or the task.
  // A second Ctrl+C while a stop is still in progress quits: cancellation
  // can hang in a tool or request that ignores it.
  function interrupt() {
    if (!busy && !cards.length && !waiters.some((waiter) => waiter.label) && draft.text) {
      draft = editor.emptyDraft();
      setHint("Draft cleared · Ctrl+C again quits");
      return;
    }
    if (busy && phase === "Stopping") {
      out(color.yellow("  Still stopping; quitting Wingman."));
      try { ui.onExit(); } catch {}
      return;
    }
    if (cards[0]) cancelCard(cards[0]);
    const waiter = waiters[0];
    if (waiter) deliver(waiter, null);
    try { ui.onCancel(true, "Ctrl+C"); } catch {}
    changed();
  }

  function handleKey(input, key = {}) {
    if (closed) return;
    if (hint) hint = "";
    if (key.ctrl && input === "c") { interrupt(); return; }
    const card = cards[0];
    if (card && card.kind !== "question") { cardKey(card, input, key); return; }
    if (card && !draft.text && (key.upArrow || key.downArrow)) {
      const count = card.options.length;
      if (count) card.selected = card.selected < 0 ? (key.upArrow ? count - 1 : 0) : (card.selected + (key.upArrow ? -1 : 1) + count) % count;
      changed();
      return;
    }
    const matches = pickerMatches();
    if (key.escape) {
      if (matches.length) picker.dismissed = true;
      else if (card) cancelCard(card);
      else if (waiters[0]?.label) deliver(waiters[0], null);
      else if (busy) ui.onCancel(false, "Esc");
      changed();
      return;
    }
    if (key.ctrl && input === "d") {
      if (!draft.text && !busy) { ui.close(); return; }
      setDraft(editor.deleteForward(draft));
      return;
    }
    if (key.ctrl && input === "o") { ui.toggleActivity(); return; }
    if (key.ctrl && input === "t") { ui.toggleCollapsed(); return; }
    if (key.return) {
      if (key.meta || key.shift) setDraft(editor.insertText(draft, "\n"));
      else if (draft.text.endsWith("\\") && draft.cursor === draft.text.length) {
        setDraft({ text: `${draft.text.slice(0, -1)}\n`, cursor: draft.text.length });
      } else if (!(matches.length && completeCommand(true))) submitDraft();
      return;
    }
    if (key.tab) { if (matches.length) completeCommand(false); return; }
    if (key.upArrow || key.downArrow) {
      const up = key.upArrow;
      if (matches.length) {
        picker.selected = (picker.selected + (up ? -1 : 1) + matches.length) % matches.length;
        changed();
      } else if (up ? !editor.onFirstLine(draft) : !editor.onLastLine(draft)) {
        setDraft(editor.moveVertical(draft, up ? -1 : 1));
      } else if (!waiters[0]?.secret) {
        const next = up ? history.previous(draft) : history.next();
        if (next) setDraft(next);
      }
      return;
    }
    if (key.leftArrow) { setDraft(key.ctrl || key.meta ? editor.moveWordLeft(draft) : editor.moveLeft(draft)); return; }
    if (key.rightArrow) { setDraft(key.ctrl || key.meta ? editor.moveWordRight(draft) : editor.moveRight(draft)); return; }
    if (key.home || (key.ctrl && input === "a")) { setDraft(editor.moveLineStart(draft)); return; }
    if (key.end || (key.ctrl && input === "e")) { setDraft(editor.moveLineEnd(draft)); return; }
    if (key.backspace) { setDraft(key.meta || key.ctrl ? editor.deleteWordBackward(draft) : editor.deleteBackward(draft)); return; }
    if (key.delete) { setDraft(editor.deleteForward(draft)); return; }
    if (key.ctrl && input === "w") { setDraft(editor.deleteWordBackward(draft)); return; }
    if (key.ctrl && input === "u") { setDraft(editor.deleteToLineStart(draft)); return; }
    if (key.ctrl && input === "k") { setDraft(editor.deleteToLineEnd(draft)); return; }
    if (input && !key.ctrl && !key.meta) setDraft(editor.insertText(draft, input));
    else changed();
  }

  // A paste arrives whole: it is inserted, never submitted line by line.
  function handlePaste(text) {
    if (closed) return;
    const card = cards[0];
    if (card?.kind === "pick") { card.filter += plain(text).replace(/\s+/g, " "); card.selected = 0; changed(); return; }
    if (card && card.kind !== "question") return;
    setDraft(editor.insertText(draft, text));
  }

  // ---- snapshot for the view --------------------------------------------
  function cardView(card) {
    if (!card) return null;
    if (card.kind === "approval") {
      return { kind: card.kind, heading: card.heading, tone: card.tone, body: card.body, privileges: card.privileges, note: card.note,
        choices: approvalChoices(card), choice: card.choice, armed: now() - card.shownAt >= APPROVAL_ARM_DELAY_MS };
    }
    if (card.kind === "question") return { kind: card.kind, question: card.question, options: card.options, selected: card.selected };
    const matches = pickMatches(card);
    const start = Math.max(0, Math.min(card.selected - Math.floor(PICK_ROWS / 2), matches.length - PICK_ROWS));
    return { kind: card.kind, title: card.title, filter: card.filter, total: matches.length, selected: card.selected - start,
      items: matches.slice(start, start + PICK_ROWS), above: start, below: Math.max(0, matches.length - start - PICK_ROWS) };
  }

  function pickerView() {
    const matches = pickerMatches();
    if (!matches.length) return null;
    const selected = Math.min(picker.selected, matches.length - 1);
    const start = Math.max(0, selected - PICKER_ROWS + 1);
    return { items: matches.slice(start, start + PICKER_ROWS), selected: selected - start, total: matches.length, index: selected,
      usage: matches[selected].usage ? `${matches[selected].command} ${matches[selected].usage}` : "" };
  }

  // A long plan shows the items around the one in progress; the done count
  // in its heading still covers all of them (total, done).
  function livePlan() {
    const items = plan.map((item) => ({ ...item }));
    if (items.length <= MAX_LIVE_PLAN) return { items, total: items.length, done: items.filter((item) => item.status === "done").length };
    const current = Math.max(0, items.findIndex((item) => item.status !== "done"));
    const start = Math.max(0, Math.min(current - 2, items.length - MAX_LIVE_PLAN));
    return { items: items.slice(start, start + MAX_LIVE_PLAN), total: items.length, done: items.filter((item) => item.status === "done").length };
  }

  function buildSnapshot() {
    const front = waiters[0];
    const card = cards[0];
    const visibleSteps = steps.slice(-5);
    return {
      committed: { key: batch.key, items: batch.items.slice() },
      partial,
      thinking: thinking ? { chars: thinking.text.length } : null,
      busy, phase,
      run: run ? { started: run.started, steps: run.steps, errors: run.errors } : null,
      usage: usageText,
      steps: visibleSteps.map(({ id, label, agent, status, summary, progress }) => ({ id, label, agent, status, summary, progress })),
      earlierSteps: steps.length - visibleSteps.length,
      plan: livePlan(),
      queued: lineBuffer.slice(-3),
      queuedCount: lineBuffer.length,
      card: cardView(card),
      waitingCards: Math.max(0, cards.length - 1),
      composer: {
        text: draft.text, cursor: draft.cursor,
        label: front?.label || (card?.kind === "question" ? "Answer" : ""),
        secret: Boolean(front?.secret),
        active: !card || card.kind === "question",
        placeholder: card?.kind === "question"
          ? (card.options.length ? "a number, ↑↓ to choose, or your own words · Enter with nothing skips" : "your answer · Enter with nothing skips")
          : front?.label ? "" : busy ? "Type to queue a message · /update steers the task · Esc stops" : "Ask Wingman to do something · / for commands",
      },
      picker: pickerView(),
      hint,
      meta: { model: process.env.MODEL || "", toolMode: meta.toolMode, guidanceEnabled: meta.guidanceEnabled, skillCount: meta.skillCount,
        collapsed, activityVisible, workspace: process.cwd() },
      viewMode,
    };
  }

  // ---- the UI contract --------------------------------------------------
  const ui = {
    onSubmit: () => {},
    onCancel: () => {},
    onExit: () => {},

    get closed() { return closed; },
    get viewMode() { return viewMode; },
    get prompting() { return cards.length > 0 || waiters.some((waiter) => waiter.label); },

    readLine,
    pendingInput() { return lineBuffer.length; },

    setMeta(value = {}) {
      if (typeof value.guidanceEnabled === "boolean") meta.guidanceEnabled = value.guidanceEnabled;
      if (value.toolMode) meta.toolMode = value.toolMode;
      if (Number.isInteger(value.skillCount)) meta.skillCount = value.skillCount;
      changed();
    },

    setState(value, isBusy = false) {
      phase = String(value);
      busy = Boolean(isBusy);
      changed();
    },

    // The plan stays live while a run goes; its final state is kept at the end.
    setPlan(value = []) {
      if (!value.length) return;
      plan = value.map((item) => ({ text: plain(item.text), status: item.status }));
      if (!run) { commit({ kind: "plan", items: plan }); plan = []; }
      changed();
    },

    beginRun() {
      run = { started: now(), steps: 0, errors: 0 };
      usageText = "";
      steps = [];
      plan = [];
      changed();
    },

    setUsage(usage = {}) { usageText = usage.text || ""; changed(); },

    endRun(outcome = "Finished") {
      if (!run) return;
      sealStream();
      thinking = null;
      if (plan.length) commit({ kind: "plan", items: plan });
      commit({ kind: "outcome", outcome: plain(outcome), tone: outcomeTone(outcome), details: runDetails(run, now() - run.started, usageText) });
      run = null;
      steps = [];
      plan = [];
      changed();
    },

    // nested: { agent } for a subagent's call, shown under its delegation.
    toolStarted(tool, nested) {
      steps.push({ id: ++itemId, tool, label: describeTool(tool), agent: nested?.agent ? plain(nested.agent) : "", status: "running", progress: "" });
      if (steps.length > MAX_STEPS) steps.shift();
      if (!nested) phase = describeTool(tool);
      changed();
    },

    // Live output of a running step (run_shell and the like): its last lines.
    toolProgress(tool, text) {
      const step = [...steps].reverse().find((item) => item.tool === tool && item.status === "running");
      if (!step) return;
      step.progress = appendTail(step.progress, text, { maxChars: 600, maxLines: 3 });
      changed();
    },

    toolFinished(tool, result, nested) {
      if (run) run.steps++;
      const failed = isToolFailure(result);
      const step = [...steps].reverse().find((item) => item.tool === tool && item.status === "running")
        ?? [...steps].reverse().find((item) => item.tool?.name === tool?.name && item.status === "running");
      if (step) {
        step.status = failed ? "failed" : "done";
        step.progress = "";
        step.summary = compactLine(toolStepSummary(tool, result, failed), 100);
      }
      const { error, lines } = toolFinishedOutput(tool, result, nested, { activityVisible });
      if (error) {
        if (run) run.errors++;
        ui.message("ERROR", error);
      }
      for (const line of lines) out(color[line.tone](line.text));
      changed();
    },

    showStatus() {
      out(statusText({ phase, run, elapsedMs: run ? now() - run.started : 0, toolMode: meta.toolMode, guidanceEnabled: meta.guidanceEnabled }));
    },

    enterConversation() { viewMode = "conversation"; changed(); },

    showSplash() {
      sealStream();
      commit({ kind: "banner", model: process.env.MODEL || "", workspace: process.cwd(), toolMode: meta.toolMode, skillCount: meta.skillCount });
      viewMode = "splash";
    },

    message(role, text, options) {
      const entry = { role: String(role), text: problemText(String(text), options) };
      if (/ERROR/i.test(entry.role)) recordDiagnostic("ui_error", { error: entry.text });
      entries.push(entry);
      if (entries.length > MAX_ENTRIES) entries.shift();
      const name = roleName(entry.role);
      if (name === "YOU") {
        // Already echoed when it was submitted.
        if (entry.text === lastEchoed) { lastEchoed = null; return entry; }
        sealStream();
        commit({ kind: "user", text: plain(entry.text) });
        return entry;
      }
      if (name === "THINKING") {
        sealStream();
        if (collapsed) { thinking = entry; changed(); return entry; }
        streamReasoning(entry);
        changed();
        return entry;
      }
      if (thinking) thinking = null;
      if (isReplyRole(name)) { // The protocol's role id for Wingman's replies (src/ui-roles.js).
        sealStream();
        commit({ kind: "role", role: "WINGMAN" });
        startStream(entry, createMarkdownRenderer(color, emitLine, (text) => { partial = text; }));
        if (entry.text) entry.streamer.renderer.write(entry.text);
        changed();
        return entry;
      }
      sealStream();
      commit({ kind: "role", role: name, text: entry.text ? plain(entry.text) : "" });
      return entry;
    },

    append(entry, text) {
      if (!entries.includes(entry)) return;
      entry.text += text;
      if (entry === thinking) { changed(); return; }
      if (entry.streamer) { entry.streamer.renderer.write(String(text)); changed(); return; }
      const name = roleName(entry.role);
      if (name === "THINKING" && collapsed) return;
      // Sealed by a notice, a command or a prompt: the stream starts again.
      if (entry.renderer) {
        startStream(entry, entry.renderer, entry.tone);
        entry.renderer.write(String(text));
        changed();
        return;
      }
      // A message that was never streamed: its addition shows on its own.
      if (String(text).trim()) out(plain(text));
    },

    activity(text) {
      const value = plain(text);
      activityEntries.push(`${new Date(now()).toLocaleTimeString()}  ${value}`);
      if (activityEntries.length > 100) activityEntries.shift();
      if (activityVisible) out(color.dim(`  ${new Date(now()).toLocaleTimeString()}  ${value}`));
      else if (isWarningActivity(value)) out(color.yellow(`  ${compactLine(value, 160)}`));
    },

    toggleActivity() {
      activityVisible = !activityVisible;
      out(color.dim(`  Activity log ${activityVisible ? "on" : "off"}.`));
      if (activityVisible) for (const entry of activityEntries.slice(-12)) out(color.dim(`  ${entry}`));
    },

    toggleCollapsed() {
      collapsed = !collapsed;
      out(color.dim(`  Reasoning ${collapsed ? "hidden" : "shown"}.`));
      if (!collapsed) {
        // Reasoning still streaming is shown as a stream, so the rest follows.
        const live = thinking;
        thinking = null;
        for (const entry of entries) {
          if (entry !== live && roleName(entry.role) === "THINKING" && entry.text) out(color.dim(`  ∴ ${plain(entry.text)}`));
        }
        if (live) { streamReasoning(live); changed(); }
      }
    },

    follow() {},
    focusInput() {},

    cancelModal() {
      for (const waiter of [...waiters]) deliver(waiter, null);
      for (const card of [...cards]) cancelCard(card);
    },

    restoreInput(text) {
      if (typeof text !== "string" || !text) return;
      draft = { text, cursor: text.length };
      changed();
    },

    reset() {
      sealStream();
      entries.length = 0;
      collapsed = true;
      thinking = null;
      phase = "Ready";
      busy = false;
      run = null;
      steps = [];
      plan = [];
      commit({ kind: "rule", label: "New conversation" });
      ui.showSplash();
    },

    notice(title, text) {
      commit({ kind: "notice", title: plain(title), text: terminalText(text) });
      return Promise.resolve(false);
    },

    // One line from the background learning loop.
    learned(notice = {}) {
      out(color.dim(`  ✦ ${learnedText(notice, plain)}`));
    },

    adminSession({ active } = {}) {
      out(color.yellow(active ? "  [ADMIN] Elevated session started." : "  [ADMIN] Elevated session closed."));
    },

    // Resolves true (once), "always" (and remember a rule) or false.
    // alwaysScope says what "a" saves; alwaysUnavailable why it is not offered.
    async confirmTool(tool, { signal, allowAlways = false, alwaysScope, alwaysUnavailable } = {}) {
      if (signal?.aborted) return false;
      const { risky, elevated, heading, privileges, always, alwaysText, unavailableText, effect } = approvalText(tool, { allowAlways, alwaysScope, alwaysUnavailable });
      const note = always ? `Always ${alwaysText}` : unavailableText;
      const label = describeTool(tool);
      // The live area must fit the screen: long details (a diff, a script)
      // go into the scrollback right above the card.
      let body = terminalText(formatToolApproval(tool, { color }));
      if (body.split("\n").length > MAX_CARD_LINES) {
        commit({ kind: "notice", title: `Details · ${label}`, text: body });
        body = color.dim(`Full details above (${body.split("\n").length} lines).`);
      }
      // What, Where, Undo and Why stay on the card above the request.
      if (effect) body = `${plain(effect)}\n\n${body}`;
      const card = {
        kind: "approval", heading, tone: risky || elevated ? "warn" : "normal",
        body,
        privileges, note, allowAlways: always, choice: 1, cancelValue: false,
        onResolve: (value) => out(value
          ? color.dim(`  ${color.green("✓")} ${value === "always" ? "Always allowed" : "Approved"} · ${label}`)
          : color.dim(`  ${color.red("✗")} Declined · ${label}`)),
      };
      return openCard(card, signal);
    },

    async ask(label, secret = false, options = {}) {
      const initial = !secret && typeof options.initial === "string" && options.initial ? ` [default: ${options.initial}]` : "";
      const answer = await readLine(`${plain(label)}${plain(initial)}`, { secret, fresh: secret });
      if (answer === null) throw new Error(options.cancelMessage || "Cancelled.");
      return answer || (secret ? options.initial || "" : "");
    },

    // ask_user (src/agent/ask-user.js): a number or ↑↓ picks a choice, other
    // text is the answer, and an empty answer leaves it unanswered.
    async askUser({ question, options = [], signal } = {}) {
      if (signal?.aborted) return null;
      const card = {
        kind: "question", question: plain(question), options: options.map((option) => String(option)), selected: -1, cancelValue: null,
        onResolve: (value) => {
          commit({ kind: "role", role: "WINGMAN ASKS", text: plain(question) });
          out(color.dim(`  → ${value === null ? "(skipped)" : plain(value)}`));
        },
      };
      return openCard(card, signal);
    },

    setContinuation(value) {
      const text = continuationText(value, plain);
      if (text) out(color.dim(`  ${text}`));
    },

    // A remote host's credential: the password is read hidden and never kept
    // in history. Resolves { username, password } or null (cancelled).
    async requestCredential({ host, address, signal } = {}) {
      if (signal?.aborted) return null;
      const prompt = credentialPrompt({ host, address }, plain);
      ui.notice(prompt.title, prompt.note);
      const username = await readLine("User name (DOMAIN\\user)", { signal, fresh: true, commands: false });
      if (username === null || !username.trim()) return null;
      const password = await readLine("Password", { signal, secret: true, fresh: true });
      if (password === null || !password) return null;
      return { username: username.trim(), password };
    },

    async pickModel(models, total) {
      if (!models?.length) return null;
      const current = process.env.MODEL;
      const items = models.map((id) => ({ value: id, label: String(id), current: id === current }));
      const card = { kind: "pick", title: `Models · ${total ?? models.length}`, items, filter: "", selected: Math.max(0, models.indexOf(current)), cancelValue: null };
      return openCard(card);
    },

    async pickSetting(items) {
      if (!items?.length) return null;
      const card = { kind: "pick", title: "Settings", items: items.map((item) => ({ value: item.key, label: plain(item.label) })), filter: "", selected: 0, cancelValue: null };
      return openCard(card);
    },

    // AGENTS.md is edited in $EDITOR while the terminal is released.
    editGuidance(text, save) {
      return editGuidanceExternally(text, save, { out, info: (line) => out(color.dim(`  ${line}`)), suspend: suspendTerminal });
    },

    close() {
      if (closed) return;
      sealStream();
      closed = true;
      for (const waiter of [...waiters]) deliver(waiter, null);
      for (const card of [...cards]) cancelCard(card);
      changed();
      onClose();
    },
  };

  return {
    ui,
    handleKey,
    handlePaste,
    getSnapshot() { return snapshot ??= buildSnapshot(); },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    attach({ suspend, close } = {}) {
      if (suspend) suspendTerminal = suspend;
      if (close) onClose = close;
    },
  };
}
