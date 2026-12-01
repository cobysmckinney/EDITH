// The terminal interface's look: Ink components drawing a snapshot of
// src/tui/controller.js. Nothing here decides anything; keys and pastes go
// straight back to the controller. Plain React.createElement keeps this file
// runnable by Node without a build step.
import React, { useEffect, useSyncExternalStore } from "react";
import { Box, Static, Text, useAnimation, useApp, useInput, usePaste, useWindowSize } from "ink";
import { elapsedLabel } from "../repl-style.js";

const h = React.createElement;
const ACCENT = "cyan";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const MAX_COMPOSER_LINES = 8;

const ROLE_STYLES = {
  WINGMAN: { glyph: "◆", label: "Wingman", color: ACCENT, bold: true },
  THINKING: { glyph: "∴", label: "Thinking", dim: true },
  ERROR: { glyph: "✗", label: "Error", color: "red", bold: true },
  CANCELLED: { glyph: "■", label: "Cancelled", color: "red" },
  SYSTEM: { glyph: "•", label: "System", color: "yellow" },
  SETUP: { glyph: "•", label: "Setup", color: "yellow" },
  BTW: { glyph: "↳", label: "By the way", color: ACCENT },
  "WINGMAN ASKS": { glyph: "?", label: "Wingman asks", color: ACCENT, bold: true },
  TOOL: { glyph: "·", label: "Tool", dim: true },
  "TOOL HISTORY": { glyph: "·", label: "Tool history", dim: true },
};

const OUTCOME_STYLES = {
  good: { glyph: "✓", color: "green" },
  warn: { glyph: "◐", color: "yellow" },
  bad: { glyph: "✗", color: "red" },
  stopped: { glyph: "■", color: "gray" },
};

const PLAN_MARKS = {
  done: { glyph: "✓", color: "green", dim: true },
  in_progress: { glyph: "▸", color: ACCENT, bold: true },
  blocked: { glyph: "!", color: "yellow" },
  pending: { glyph: "○", dim: true },
};

// ---- committed items ----------------------------------------------------

function Banner({ item }) {
  const { columns } = useWindowSize();
  return h(Box, { flexDirection: "column", borderStyle: "round", borderColor: "gray", paddingX: 2, marginTop: 1, width: Math.min(columns, 76) },
    h(Text, null, h(Text, { color: ACCENT, bold: true }, "◆ "), h(Text, { bold: true }, "W I N G M A N")),
    h(Text, { dimColor: true, wrap: "truncate-end" }, `${item.model || "Choose a model in /settings"} · ${item.toolMode} tools`),
    h(Text, { dimColor: true, wrap: "truncate-middle" }, item.workspace),
    h(Text, null, " "),
    h(Text, null, "What would you like to get done?"),
    h(Text, { dimColor: true, wrap: "truncate-end" }, `/skills ${item.skillCount} workflows · /resume continue work · /help commands`));
}

function Rule({ label }) {
  const { columns } = useWindowSize();
  const text = ` ${label} `;
  const side = Math.max(2, Math.floor((columns - text.length) / 2));
  return h(Box, { marginTop: 1 }, h(Text, { dimColor: true }, `${"─".repeat(side)}${text}${"─".repeat(Math.max(2, columns - side - text.length))}`));
}

function RoleHeader({ role, text }) {
  const style = ROLE_STYLES[role] ?? { glyph: "•", label: role.charAt(0) + role.slice(1).toLowerCase() };
  return h(Box, { flexDirection: "column", marginTop: 1 },
    h(Text, { color: style.color, bold: style.bold, dimColor: style.dim }, `${style.glyph} ${style.label}`),
    text ? h(Box, { paddingLeft: 2 }, h(Text, { color: role === "ERROR" ? "red" : undefined }, text)) : null);
}

function Plan({ items, total = items.length, done = items.filter((item) => item.status === "done").length }) {
  return h(Box, { flexDirection: "column", paddingLeft: 2, marginTop: 1 },
    h(Text, { dimColor: true }, `Plan · ${done}/${total} done`),
    ...items.map((item, index) => {
      const mark = PLAN_MARKS[item.status] ?? PLAN_MARKS.pending;
      return h(Box, { key: index },
        h(Text, { color: mark.color, dimColor: mark.dim }, `${mark.glyph} `),
        h(Text, { dimColor: item.status === "done", bold: mark.bold, strikethrough: item.status === "done" }, item.text));
    }));
}

function Item({ item }) {
  switch (item.kind) {
    case "banner": return h(Banner, { item });
    case "rule": return h(Rule, { label: item.label });
    case "user":
      return h(Box, { marginTop: 1 },
        h(Text, { color: ACCENT, bold: true }, "› "),
        h(Box, { flexShrink: 1 }, h(Text, { bold: true }, item.text)));
    case "role": return h(RoleHeader, { role: item.role, text: item.text });
    case "stream": return h(Box, { paddingLeft: 2 }, h(Text, { dimColor: item.tone === "dim" }, item.text));
    case "answer":
      return h(Text, null, h(Text, { dimColor: true }, `  ${item.label}: `), h(Text, null, item.text));
    case "outcome": {
      const style = OUTCOME_STYLES[item.tone] ?? OUTCOME_STYLES.bad;
      return h(Box, { marginTop: 1 },
        h(Text, { color: style.color }, `  ${style.glyph} ${item.outcome}`),
        h(Text, { dimColor: true }, ` · ${item.details}`));
    }
    case "notice":
      return h(Box, { flexDirection: "column", borderStyle: "round", borderColor: "gray", paddingX: 1, marginTop: 1 },
        h(Text, { color: ACCENT, bold: true }, item.title),
        h(Text, null, item.text));
    case "plan": return h(Plan, { items: item.items });
    default: return h(Text, null, item.text ?? "");
  }
}

// ---- live area ----------------------------------------------------------

function Spinner({ color = ACCENT }) {
  const { frame } = useAnimation({ interval: 80 });
  return h(Text, { color }, SPINNER[frame % SPINNER.length]);
}

function Steps({ steps, earlier }) {
  if (!steps.length) return null;
  return h(Box, { flexDirection: "column", marginTop: 1 },
    earlier ? h(Text, { dimColor: true }, `  … ${earlier} earlier ${earlier === 1 ? "action" : "actions"}`) : null,
    ...steps.map((step) => h(Box, { key: step.id, flexDirection: "column", paddingLeft: step.agent ? 4 : 2 },
      h(Box, null,
        step.status === "running" ? h(Spinner) : h(Text, { color: step.status === "failed" ? "red" : "green" }, step.status === "failed" ? "✗" : "✓"),
        h(Text, { dimColor: step.status === "done", wrap: "truncate-end" },
          ` ${step.agent ? `${step.agent} › ` : ""}${step.label}`,
          step.summary ? h(Text, { dimColor: true }, ` · ${step.summary}`) : null)),
      step.progress ? h(Box, { paddingLeft: 2 }, h(Text, { dimColor: true, wrap: "truncate-end" },
        step.progress.split("\n").filter(Boolean).slice(-3).map((line) => `│ ${line}`).join("\n"))) : null)));
}

function Thinking({ thinking }) {
  if (!thinking) return null;
  return h(Box, { paddingLeft: 2, marginTop: 1 }, h(Spinner, { color: "gray" }), h(Text, { dimColor: true },
    ` Thinking${thinking.chars ? ` · ${thinking.chars.toLocaleString("en-US")} characters` : ""} · Ctrl+T shows reasoning`));
}

function Button({ label, active, color, disabled }) {
  return h(Text, { inverse: active, color: disabled ? "gray" : color, bold: active }, ` ${label} `);
}

function ApprovalCard({ card }) {
  // Redraws until the arm delay has passed, so the buttons light up.
  useAnimation({ interval: 150, isActive: !card.armed });
  const labels = { yes: "Yes", no: "No", always: "Always" };
  const color = card.tone === "warn" ? "yellow" : ACCENT;
  return h(Box, { flexDirection: "column", borderStyle: "round", borderColor: color, paddingX: 1, marginTop: 1 },
    h(Text, { color, bold: true }, card.heading),
    h(Text, null, card.body),
    h(Text, { dimColor: true }, card.privileges),
    card.note ? h(Text, { dimColor: true }, card.note) : null,
    h(Box, { marginTop: 1, gap: 1 },
      ...card.choices.map((choice, index) => h(Button, { key: choice, label: labels[choice], active: index === card.choice,
        color: choice === "no" ? undefined : color, disabled: !card.armed && choice !== "no" }))),
    h(Text, { dimColor: true }, `y approve · n decline${card.choices.includes("always") ? " · a always" : ""} · ←→ Enter · Esc declines`));
}

function QuestionCard({ card }) {
  return h(Box, { flexDirection: "column", borderStyle: "round", borderColor: ACCENT, paddingX: 1, marginTop: 1 },
    h(Text, null, h(Text, { color: ACCENT, bold: true }, "? "), h(Text, { bold: true }, card.question)),
    ...card.options.map((option, index) => h(Text, { key: index, color: index === card.selected ? ACCENT : undefined, bold: index === card.selected },
      `${index === card.selected ? "›" : " "} ${index + 1}. ${option}`)));
}

function PickCard({ card }) {
  return h(Box, { flexDirection: "column", borderStyle: "round", borderColor: ACCENT, paddingX: 1, marginTop: 1 },
    h(Box, { justifyContent: "space-between" },
      h(Text, { color: ACCENT, bold: true }, card.title),
      h(Text, { dimColor: !card.filter }, card.filter ? `filter: ${card.filter}` : "type to filter")),
    card.above ? h(Text, { dimColor: true }, `  ↑ ${card.above} more`) : null,
    ...card.items.map((item, index) => h(Text, { key: `${item.value}`, color: index === card.selected ? ACCENT : undefined, bold: index === card.selected, wrap: "truncate-end" },
      `${index === card.selected ? "›" : " "} ${item.label}${item.current ? "  (current)" : ""}`)),
    card.total ? null : h(Text, { dimColor: true }, "  Nothing matches."),
    card.below ? h(Text, { dimColor: true }, `  ↓ ${card.below} more`) : null,
    h(Text, { dimColor: true }, "↑↓ choose · Enter select · Esc cancel"));
}

function Card({ card, waiting }) {
  if (!card) return null;
  const body = card.kind === "approval" ? h(ApprovalCard, { card }) : card.kind === "question" ? h(QuestionCard, { card }) : h(PickCard, { card });
  return h(Box, { flexDirection: "column" }, body,
    waiting ? h(Text, { dimColor: true }, `  ${waiting} more ${waiting === 1 ? "request waits" : "requests wait"} after this one`) : null);
}

function CommandPicker({ picker }) {
  if (!picker) return null;
  return h(Box, { flexDirection: "column", borderStyle: "round", borderColor: "gray", paddingX: 1 },
    ...picker.items.map((item, index) => {
      const active = index === picker.selected;
      return h(Text, { key: item.command, wrap: "truncate-end", color: active ? ACCENT : undefined, dimColor: !active },
        `${active ? "›" : " "} ${item.command.padEnd(16)} ${item.description}`);
    }),
    h(Text, { dimColor: true, wrap: "truncate-end" },
      `${picker.index + 1}/${picker.total} · ${picker.usage || "↑↓ browse · Tab insert · Enter run · Esc close"}`));
}

// The draft with a block cursor; long drafts show the lines around the cursor.
function draftLines(text, cursor, secret) {
  const shown = secret ? "•".repeat(text.length) : text;
  const before = shown.slice(0, cursor);
  const at = shown[cursor];
  const after = shown.slice(cursor + 1);
  const atCursor = at === undefined || at === "\n" ? " " : at;
  const marked = `${before}\u0000${atCursor}\u0001${at === "\n" ? "\n" : ""}${after}`;
  let lines = marked.split("\n");
  const cursorLine = lines.findIndex((line) => line.includes("\u0000"));
  let hidden = 0;
  if (lines.length > MAX_COMPOSER_LINES) {
    const start = Math.max(0, Math.min(cursorLine - MAX_COMPOSER_LINES + 1, lines.length - MAX_COMPOSER_LINES));
    hidden = lines.length - MAX_COMPOSER_LINES;
    lines = lines.slice(start, start + MAX_COMPOSER_LINES);
  }
  return { lines, hidden };
}

function DraftLine({ line, active }) {
  const open = line.indexOf("\u0000");
  if (open === -1) return h(Text, null, line || " ");
  const close = line.indexOf("\u0001");
  return h(Text, null, line.slice(0, open), h(Text, { inverse: active }, line.slice(open + 1, close)), line.slice(close + 1));
}

function Composer({ composer, busy }) {
  const { lines, hidden } = draftLines(composer.text, composer.cursor, composer.secret);
  const borderColor = !composer.active ? "gray" : composer.label ? "yellow" : busy ? "gray" : ACCENT;
  const prompt = composer.label ? `${composer.label}${composer.secret ? " (hidden)" : ""} › ` : "› ";
  return h(Box, { flexDirection: "column", borderStyle: "round", borderColor, paddingX: 1, marginTop: 1 },
    hidden ? h(Text, { dimColor: true }, `… ${hidden} more ${hidden === 1 ? "line" : "lines"}`) : null,
    h(Box, null,
      h(Text, { color: composer.label ? "yellow" : ACCENT, bold: true, dimColor: !composer.active }, prompt),
      h(Box, { flexDirection: "column", flexShrink: 1 },
        !composer.text && composer.active
          ? h(Text, null, h(Text, { inverse: true }, " "), h(Text, { dimColor: true }, ` ${composer.placeholder}`))
          : lines.map((line, index) => h(DraftLine, { key: index, line, active: composer.active })))));
}

function Ticker({ snapshot }) {
  const { busy, run, phase } = snapshot;
  useAnimation({ interval: 500, isActive: busy });
  if (!busy) return h(Text, null, h(Text, { color: "green" }, "●"), h(Text, { dimColor: true }, ` ${phase || "Ready"}`));
  const progress = run ? ` · ${elapsedLabel(Date.now() - run.started)} · ${run.steps} ${run.steps === 1 ? "action" : "actions"}` : "";
  return h(Text, { wrap: "truncate-end" }, h(Spinner), ` ${phase}`, h(Text, { dimColor: true }, progress));
}

function StatusBar({ snapshot }) {
  const { meta, busy, hint, queuedCount, usage } = snapshot;
  const keys = busy
    ? "Esc stop · Enter queues · /update steers · /btw side question"
    : "Enter send · Alt+Enter newline · / commands · Ctrl+O activity · Ctrl+T reasoning · Ctrl+C quit";
  const right = [meta.model || "no model", `${meta.toolMode} tools`, meta.guidanceEnabled ? "" : "guidance off",
    meta.activityVisible ? "activity on" : "", usage].filter(Boolean).join(" · ");
  return h(Box, { flexDirection: "column", paddingX: 1 },
    h(Box, { justifyContent: "space-between", gap: 2 },
      h(Box, { flexShrink: 1 }, h(Ticker, { snapshot })),
      h(Text, { dimColor: true, wrap: "truncate-start" }, right)),
    hint ? h(Text, { color: "yellow", wrap: "truncate-end" }, hint)
      : h(Text, { dimColor: true, wrap: "truncate-end" }, queuedCount ? `${queuedCount} queued for the next task · ${keys}` : keys));
}

function Queued({ queued, count }) {
  if (!count) return null;
  return h(Box, { flexDirection: "column", marginTop: 1 },
    count > queued.length ? h(Text, { dimColor: true }, `  … ${count - queued.length} more queued`) : null,
    ...queued.map((line, index) => h(Text, { key: index, dimColor: true, wrap: "truncate-end" }, `  ⏎ ${line.replace(/\s+/g, " ")}`)));
}

export function App({ controller }) {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const { suspendTerminal } = useApp();
  useEffect(() => controller.attach({ suspend: (callback) => suspendTerminal(callback) }), [controller, suspendTerminal]);
  useInput((input, key) => controller.handleKey(input, key));
  usePaste((text) => controller.handlePaste(text));
  const { committed } = snapshot;
  return h(Box, { flexDirection: "column" },
    h(Static, { key: committed.key, items: committed.items }, (item) => h(Item, { key: item.id, item })),
    snapshot.partial ? h(Box, { paddingLeft: 2 }, h(Text, null, snapshot.partial)) : null,
    h(Thinking, { thinking: snapshot.thinking }),
    h(Steps, { steps: snapshot.run ? snapshot.steps : [], earlier: snapshot.earlierSteps }),
    snapshot.run && snapshot.plan.total ? h(Plan, snapshot.plan) : null,
    h(Queued, { queued: snapshot.queued, count: snapshot.queuedCount }),
    h(Card, { card: snapshot.card, waiting: snapshot.waitingCards }),
    h(CommandPicker, { picker: snapshot.picker }),
    h(Composer, { composer: snapshot.composer, busy: snapshot.busy }),
    h(StatusBar, { snapshot }));
}
