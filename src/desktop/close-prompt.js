// What closing the window does while chats are working: ON_CLOSE in
// ~/.edith/config (Settings, General).
//   ask         ask each time (the default)
//   background  keep them working without a window; Wingman exits when they end
//               (on Windows and macOS it waits in the tray instead, while it
//               has work: src/desktop/tray-host.js)
//   stop        stop them and quit
// "Restart to update" never asks: its chats always finish in the background.

import { readSetting } from "../settings-registry.js";

export function onCloseSetting(saved = {}) {
  return readSetting("ON_CLOSE", saved);
}

export const workInProgress = count => count === 1 ? "One task is still in progress." : `${count} tasks are still in progress.`;

const BUTTONS = ["Keep working in the background", "Stop work and quit", "Cancel"];
const RESPONSES = ["background", "stop", null];
const MAX_NAMED = 5;

const named = (tasks) => {
  const names = tasks.slice(0, MAX_NAMED).map((task) => `  • ${task.title}`);
  if (tasks.length > MAX_NAMED) names.push(`  • and ${tasks.length - MAX_NAMED} more`);
  return names.join("\n");
};

// The native message box's options. tasks: the chat manager's runningTasks()
// ({ title, waiting }); only chat titles are shown, never conversation text.
// trayPlace: where Wingman waits when the window closes ("the notification
// area", src/desktop/tray-host.js), or null where it has no tray.
export function closePromptOptions(tasks, { trayPlace = null } = {}) {
  const count = tasks.length;
  const waiting = tasks.filter((task) => task.waiting);
  const detail = [trayPlace
    ? `Wingman keeps working in ${trayPlace}. Reopen Wingman to check progress.`
    : "Wingman finishes running tasks in the background, then closes.",
  ];
  if (waiting.length) {
    // A hidden window can keep a question waiting. A closed window cannot.
    const outcome = trayPlace
      ? "Reopen Wingman to answer pending requests."
      : "Closing the window stops work that needs your approval or answer.";
    detail.push(`${outcome}\n${named(waiting)}`);
  }
  return {
    type: "question", title: "Wingman",
    message: workInProgress(count),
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
