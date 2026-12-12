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
// trayPlace: where Wingman waits when the window closes ("the notification
// area", src/desktop/tray-host.js), or null where it has no tray.
export function closePromptOptions(tasks, { trayPlace = null } = {}) {
  const count = tasks.length;
  const waiting = tasks.filter((task) => task.waiting);
  const detail = [trayPlace
    ? `In the background they keep working while Wingman waits in ${trayPlace}. Opening Wingman again shows them.`
    : "In the background they finish without a window, and Wingman closes when the last one ends. Opening Wingman again shows them.",
  ];
  if (waiting.length) {
    const one = waiting.length === 1;
    // In the tray the window is only hidden: the question waits for the user.
    const outcome = trayPlace ? `${one ? "it waits" : "they wait"} until you open Wingman` : `so ${one ? "it stops" : "they stop"} instead of continuing`;
    detail.push(`${one ? "This chat is" : "These chats are"} waiting for your approval or answer, ${outcome}:\n${named(waiting)}`);
  }
  return {
    type: "question", title: "Wingman",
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
