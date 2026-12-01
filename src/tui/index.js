// The full-screen terminal interface (Ink). It speaks the same UI contract
// as the readline REPL (src/repl.js), which stays the interface for piped
// input, dumb terminals and WINGMAN_CLASSIC_CLI=1. src/cli.js picks one.
import React from "react";
import { render } from "ink";
import { createTuiController } from "./controller.js";
import { App } from "./view.js";
import { restoreOnExit } from "../terminal-screen.js";

// Whether the Ink interface can run here: a person at a real terminal.
export function tuiSupported({ stdin = process.stdin, stdout = process.stdout, env = process.env } = {}) {
  if (!stdin.isTTY || !stdout.isTTY || env.TERM === "dumb") return false;
  if (/^(?:1|true|yes)$/i.test(env.WINGMAN_CLASSIC_CLI ?? env.EDITH_CLASSIC_CLI ?? "")) return false;
  return (stdout.columns ?? 0) >= 40 && (stdout.rows ?? 0) >= 12;
}

export function createTuiUI({ stdin = process.stdin, stdout = process.stdout, host = process } = {}) {
  const controller = createTuiController({ columns: () => stdout.columns || 80 });
  const instance = render(React.createElement(App, { controller }), {
    stdin, stdout,
    // Ctrl+C is the controller's: it stops work before it quits.
    exitOnCtrlC: false,
    patchConsole: true,
    maxFps: 30,
    // tuiSupported already decided a person is at this terminal. Left to
    // itself Ink treats CI=1 as non-interactive and draws only the last
    // frame at unmount, so a prompt would never show.
    interactive: Boolean(stdout.isTTY),
  });
  // However the process ends (a crash, process.exit, a signal), the terminal
  // gets its cursor and cooked mode back.
  const unhookExit = restoreOnExit(() => {
    try { instance.unmount(); } catch {}
    stdin.setRawMode?.(false);
  }, host);
  controller.attach({
    close() {
      unhookExit();
      // Let the last frame reach the terminal before Ink lets go of it.
      setImmediate(() => {
        try { instance.unmount(); } catch {}
        stdin.pause?.();
      });
    },
  });
  return controller.ui;
}
