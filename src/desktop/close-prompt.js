// What closing the window does while chats are working: ON_CLOSE in
// ~/.edith/config (Settings, General).
//   ask         ask each time (the default)
//   background  keep them working without a window; EDITH exits when they end
//   stop        stop them and quit
// "Restart to update" never asks: its chats always finish in the background.

export const ON_CLOSE_CHOICES = Object.freeze(["ask", "background", "stop"]);

export function onCloseSetting(saved = {}) {
  const value = String(saved.ON_CLOSE ?? "").trim().toLowerCase();
  return ON_CLOSE_CHOICES.includes(value) ? value : "ask";
}

const BUTTONS = ["Keep them working in the background", "Stop them and quit", "Cancel"];
const RESPONSES = ["background", "stop", null];
const MAX_NAMED = 5;

const named = (tasks) => {
  const names = tasks.slice(0, MAX_NAMED).map((task) => `  • ${task.title}`);
  if (tasks.length > MAX_NAMED) names.push(`  • and ${tasks.length - MAX_NAMED} more`);
  return names.join("\n");
};

// The native message box's options. tasks: the chat manager's runningTasks()
// ({ title, waiting }); only chat titles are shown, never conversation text.
export function closePromptOptions(tasks) {
  const count = tasks.length;
  const waiting = tasks.filter((task) => task.waiting);
  const detail = [
    "In the background they finish without a window, and EDITH closes when the last one ends. Opening EDITH again shows them.",
  ];
  if (waiting.length) {
    detail.push(`${waiting.length === 1 ? "This chat is" : "These chats are"} waiting for your approval or answer, so ${waiting.length === 1 ? "it stops" : "they stop"} instead of continuing:\n${named(waiting)}`);
  }
  return {
    type: "question", title: "EDITH",
    message: count === 1 ? "A chat is still working." : `${count} chats are still working.`,
    detail: detail.join("\n\n"),
    buttons: BUTTONS, defaultId: 0, cancelId: 2, noLink: true,
    checkboxLabel: "Don't ask again (Settings, General can change this)", checkboxChecked: false,
  };
}

// The message box's answer: { choice: "background" | "stop" | null (cancel),
// remember: the choice to save as ON_CLOSE, or null }.
export function closePromptAnswer({ response, checkboxChecked } = {}) {
  const choice = RESPONSES[response] ?? null;
  return { choice, remember: choice && checkboxChecked === true ? choice : null };
}
