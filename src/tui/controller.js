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
import { spawnSync } from "node:child_process";
import { writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { recordDiagnostic } from "../diagnostics.js";
import { workspaceAgentsPath } from "../paths.js";
import { APPROVALS_PATH } from "../constants.js";
import { terminalText, formatToolApproval, createColorizer } from "../ui-helpers.js";
import { createMarkdownRenderer } from "../terminal-markdown.js";
import { commandSuggestions, compactLine, describeTool, elapsedLabel } from "../repl-style.js";
import { toolStepSummary } from "../tool-presentation.js";
import { isToolFailure } from "../tool-results.js";
import { outcomeTone } from "../outcomes.js";
import { appendTail } from "../desktop/step-progress.js";
import { editorCommand } from "../repl.js";
import * as editor from "./editor.js";

// How long a new approval refuses y, a and Enter, so a key already on its way
// down cannot approve what has not been read. The desktop app waits as long
// (ARM_DELAY_MS in src/desktop/renderer/focus-policy.js).
export const APPROVAL_ARM_DELAY_MS = 600;

// Committed items are handed to <Static> in batches: once a batch is this
// long the next item starts a new one, so the array the view holds stays small.
const BATCH_LIMIT = 300;
const MAX_ENTRIES = 300;
const MAX_STEPS = 60;
const PICKER_ROWS = 6;
const PICK_ROWS = 10;
const MAX_CARD_LINES = 12;
const MAX_LIVE_PLAN = 8;

// Activity lines that show even with the activity log off.
const WARNING_ACTIVITY = /^(?:Configuration warning|Guidance warning|Recovery .*failed|Retry |Bridge protocol error|MAX_TOOL_ROUNDS ignored)/i;

const plain = (value) => terminalText(stripVTControlCharacters(String(value ?? "")));
const roleName = (role) => terminalText(role).toUpperCase();

export function createTuiController({ now = Date.now, columns = () => 80 } = {}) {
  const color = createColorizer({ isTTY: true });
  const listeners = new Set();
  let snapshot = null;
  let closed = false;
  let resolveClose;
  const closedPromise = new Promise((resolve) => { resolveClose = resolve; });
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

  function startStream(entry, renderer, tone) {
    sealStream();
    stream = { entry, renderer, tone };
    entry.streamer = stream;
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
    const command = line.trim();
    const answering = waiters[0]?.label;
    if (busy && !answering && command === "/stop") { ui.onCancel(false, "/stop"); changed(); return; }
    if (busy && !answering && /^\/(?:update|task|btw)(?:\s|$)/i.test(command)) {
      echo(line);
      ui.onSubmit(line);
      changed();
      return;
    }
    if (busy && !answering && ["/activity", "/thinking", "/status"].includes(command)) {
      if (command === "/activity") ui.toggleActivity();
      else if (command === "/thinking") ui.toggleCollapsed();
      else ui.showStatus();
      return;
    }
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
      setHint("That came too soon after the request appeared to count. Answer again.");
      return;
    }
    card.resolve(choice === "yes" ? true : choice === "always" ? "always" : false);
  }

  function answerQuestion(card, text) {
    const value = text.trim();
    if (!value) { card.resolve(card.selected >= 0 ? card.options[card.selected] : null); return; }
    const index = /^\d+$/.test(value) ? Number(value) - 1 : -1;
    card.resolve(card.options[index] ?? value);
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
    get collapsed() { return collapsed; },
    get prompting() { return cards.length > 0 || waiters.some((waiter) => waiter.label); },

    waitForClose() { return closedPromise; },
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
      const details = [elapsedLabel(now() - run.started), `${run.steps} ${run.steps === 1 ? "action" : "actions"}`];
      if (run.errors) details.push(`${run.errors} tool ${run.errors === 1 ? "error" : "errors"}`);
      if (usageText) details.push(usageText);
      commit({ kind: "outcome", outcome: plain(outcome), tone: outcomeTone(outcome), details: details.join(" · ") });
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
      const label = nested ? `${nested.agent} › ${describeTool(tool)}` : describeTool(tool);
      const indent = nested ? "      " : "  ";
      if (failed) {
        if (run) run.errors++;
        ui.message("ERROR", `${label}\n${result.error || `Exit ${result.exit_code}: ${result.stderr || "command failed"}`}`);
      } else if (result?.action === "agent_report") {
        out(color.dim(`${indent}${result.status === "complete" ? "✓" : "•"} ${label} · ${result.status}`));
      } else if (activityVisible) {
        out(color.dim(`${indent}✓ ${label} · ${compactLine(toolStepSummary(tool, result), 80)}`));
      }
      for (const warning of result?.warnings || []) out(color.yellow(`  ${compactLine(warning, 200)}`));
      changed();
    },

    showStatus() {
      const progress = run ? ` · ${elapsedLabel(now() - run.started)} · ${run.steps} actions` : "";
      out(`  ${phase}${progress}\n  ${process.env.MODEL || "No model"} · ${meta.toolMode} tools · guidance ${meta.guidanceEnabled ? "on" : "off"}`);
    },

    enterConversation() { viewMode = "conversation"; changed(); },

    showSplash() {
      sealStream();
      commit({ kind: "banner", model: process.env.MODEL || "", workspace: process.cwd(), toolMode: meta.toolMode, skillCount: meta.skillCount });
      viewMode = "splash";
    },

    message(role, text) {
      const entry = { role: String(role), text: String(text) };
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
        commit({ kind: "role", role: "THINKING" });
        startStream(entry, createPlainStreamer(color.dim), "dim");
        if (entry.text) entry.streamer.renderer.write(entry.text);
        changed();
        return entry;
      }
      if (thinking) thinking = null;
      if (name === "TOOL" && !activityVisible) return entry;
      if (name === "EDITH") { // "EDITH" is the protocol's role id for Wingman's replies.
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
      if (name === "TOOL" && !activityVisible) return;
      if (name === "THINKING" && collapsed) return;
      // A message that is no longer the live one: its addition shows on its own.
      if (String(text).trim()) out(plain(text));
    },

    activity(text) {
      const value = plain(text);
      activityEntries.push(`${new Date(now()).toLocaleTimeString()}  ${value}`);
      if (activityEntries.length > 100) activityEntries.shift();
      if (activityVisible) out(color.dim(`  ${new Date(now()).toLocaleTimeString()}  ${value}`));
      else if (WARNING_ACTIVITY.test(value)) out(color.yellow(`  ${compactLine(value, 160)}`));
    },

    clearActivity() { activityEntries.length = 0; },
    hideActivity() { activityVisible = false; changed(); },

    toggleActivity() {
      activityVisible = !activityVisible;
      out(color.dim(`  Activity log ${activityVisible ? "on" : "off"}.`));
      if (activityVisible) for (const entry of activityEntries.slice(-12)) out(color.dim(`  ${entry}`));
    },

    toggleCollapsed() {
      collapsed = !collapsed;
      out(color.dim(`  Reasoning ${collapsed ? "hidden" : "shown"}.`));
      if (!collapsed) {
        for (const entry of entries) {
          if (roleName(entry.role) === "THINKING" && entry.text) out(color.dim(`  ∴ ${plain(entry.text)}`));
        }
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
      const undo = notice.kind === "skill" && notice.status === "applied" && notice.name ? ` (undo: /skills undo ${notice.name})` : "";
      out(color.dim(`  ✦ ${compactLine(plain(notice.text ?? ""), 200)}${undo}`));
    },

    adminSession({ active } = {}) {
      out(color.yellow(active ? "  [ADMIN] Elevated session started." : "  [ADMIN] Elevated session closed."));
    },

    // Resolves true (once), "always" (and remember a rule) or false.
    // alwaysScope says what "a" saves; alwaysUnavailable why it is not offered.
    async confirmTool(tool, { signal, allowAlways = false, alwaysScope, alwaysUnavailable } = {}) {
      if (signal?.aborted) return false;
      const risky = Boolean(tool?.risk?.findings?.length);
      const elevated = tool?.elevated === true;
      let heading = risky ? "Approve RISKY local operation?" : "Approve local operation?";
      if (elevated) heading = `[ADMIN] Approve ${risky ? "RISKY " : ""}command as Administrator?`;
      const always = allowAlways && typeof alwaysScope === "string" && alwaysScope;
      const note = always
        ? `Always skips this prompt from now on for ${alwaysScope}. Remove it in ${APPROVALS_PATH}.`
        : typeof alwaysUnavailable === "string" && alwaysUnavailable ? `Always allow is not offered: ${alwaysUnavailable}` : "";
      const label = describeTool(tool);
      // The live area must fit the screen: long details (a diff, a script)
      // go into the scrollback right above the card.
      let body = terminalText(formatToolApproval(tool, { color }));
      if (body.split("\n").length > MAX_CARD_LINES) {
        commit({ kind: "notice", title: `Details · ${label}`, text: body });
        body = color.dim(`Full details above (${body.split("\n").length} lines).`);
      }
      const card = {
        kind: "approval", heading, tone: risky || elevated ? "warn" : "normal",
        body,
        privileges: elevated ? "Runs as Administrator (elevated, UAC); not a sandbox." : "Runs with your privileges; not a sandbox.",
        note, allowAlways: Boolean(always), choice: 1, cancelValue: false,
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
      if (value?.objective) {
        out(color.dim(`  Your next message continues "${compactLine(plain(value.objective), 60)}" (${plain(value.outcome)}). /task new starts a new task instead.`));
      }
    },

    // A remote host's credential: the password is read hidden and never kept
    // in history. Resolves { username, password } or null (cancelled).
    async requestCredential({ host, address, signal } = {}) {
      if (signal?.aborted) return null;
      ui.notice(`Credential for ${plain(host ?? "")}${address ? ` (${plain(address)})` : ""}`,
        "Stored encrypted for your Windows account (DPAPI); the model only sees the credential name. Esc cancels.");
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

    // No in-terminal editor: AGENTS.md goes to $EDITOR (notepad on Windows)
    // in a temp file while the terminal is released, and what comes back is saved.
    async editGuidance(text, save) {
      const tmp = join(tmpdir(), `edith-agents-${process.pid}-${randomUUID()}.md`);
      try { writeFileSync(tmp, text, "utf8"); } catch (err) {
        out(`Could not stage AGENTS.md for editing: ${err.message}\nEdit ${workspaceAgentsPath()} directly instead.`);
        return null;
      }
      const { command, args } = editorCommand();
      out(color.dim(`  Opening ${workspaceAgentsPath()} in ${command}. Save and close the editor, or close without saving to discard.`));
      let edited = null;
      try {
        await suspendTerminal(() => {
          const result = spawnSync(command, [...args, tmp], { stdio: "inherit" });
          if (result.error) throw result.error;
          if (result.status !== 0) throw new Error(`Editor exited with status ${result.status}.`);
        });
        const value = readFileSync(tmp, "utf8");
        edited = value === text ? null : value;
      } catch (err) {
        out(`Could not launch editor: ${err.message}`);
      } finally { rmSync(tmp, { force: true }); }
      if (edited === null) return null;
      try { return save(edited); } catch (err) {
        out(`Save failed: ${err.message}`);
        return null;
      }
    },

    close() {
      if (closed) return;
      sealStream();
      closed = true;
      for (const waiter of [...waiters]) deliver(waiter, null);
      for (const card of [...cards]) cancelCard(card);
      changed();
      resolveClose();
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
    columns,
  };
}
