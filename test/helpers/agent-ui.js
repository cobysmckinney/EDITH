// Keep this fixture independent of the agent. Tests set up their home before
// importing the modules that read it, and opt in to additional UI capabilities.
const methods = [
  "setMeta", "setState", "focusInput", "activity", "follow",
  "append", "cancelModal", "notice", "close", "showSplash",
];

export function recordingUi({ recordReset = false, also = [], ...initial } = {}) {
  const events = [];
  const ui = { events, viewMode: "splash", ...initial };
  for (const name of [...methods, ...also]) {
    ui[name] = (...args) => { events.push([name, ...args]); };
  }
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => {
    ui.viewMode = "splash";
    if (recordReset) events.push(["reset"]);
  };
  return ui;
}

export function approvingUi(options) {
  const ui = recordingUi(options);
  ui.confirmTool = async () => true;
  return ui;
}
