// The embedded browser's backend, as the agent sees it. Orion's own browser
// lives in the desktop app (src/desktop/browser-view.js), which registers
// itself here at startup. A scheduled run registers one that asks the desktop
// app which started it (src/browser/run-channel.js); the terminal has none,
// and the browser tool then says so instead of failing.
//
// A host is { run(operation, args, { signal, chat, unattended, holdDeadline }) => result }
// (holdDeadline pauses the request clock while the user has taken over)
// and may have describe(operation, args, { chat, rememberDialog }) => text: the call in words
// for an approval prompt (the control behind a ref, the page it is on),
// pageSite(args, { chat }) => the host name of the page in args.tab, for the
// approval's Where line ("" when unknown), and endRun(runId): close the tabs a scheduled run opened
// (src/browser/run-channel.js). For a dialog, describe calls rememberDialog
// with its id (0 for none). The approved run receives that id as dialogId.
// chat: the desktop chat whose agent asks
// (its tabs are its own, #808), assigned by the desktop and never by the call.
let host = null;

export function setBrowserHost(next) {
  if (next !== null && typeof next?.run !== "function") throw new Error("A browser host needs a run function.");
  host = next;
}

export function browserHost() {
  return host;
}
