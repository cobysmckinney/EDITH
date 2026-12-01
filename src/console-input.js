// What the terminal interface reads keys from.
//
// On Windows the `edith` command runs the desktop runtime as Node
// (electron.exe with ELECTRON_RUN_AS_NODE, #565). electron.exe is a windowed
// program, and Node's stdin in it is not a TTY even at a console, so raw-mode
// input (the Ink interface, a yes/no prompt) would not work. The console's
// own input, \\.\CONIN$, is a TTY there and is used instead. Piped or
// redirected input is left as it is. Node built-ins only.
import { fstatSync, openSync } from "node:fs";
import tty from "node:tty";

let opened = null;

// stdin, or a TTY stream on the console's input where stdin should have been one.
export function terminalInput({ stdin = process.stdin, stdout = process.stdout, platform = process.platform,
  versions = process.versions, stat = () => fstatSync(0), open = () => openSync("\\\\.\\CONIN$", "r+"), ReadStream = tty.ReadStream } = {}) {
  if (stdin.isTTY || platform !== "win32" || !versions.electron || !stdout.isTTY) return stdin;
  if (opened) return opened;
  // At a console, Electron's stdin is a character device; a pipe or a file is not.
  try { if (!stat().isCharacterDevice()) return stdin; } catch { return stdin; }
  try {
    const stream = new ReadStream(open());
    if (!stream.isTTY) { stream.destroy(); return stdin; }
    opened = stream;
    return stream;
  } catch { return stdin; }
}

// Lets the process end: the console stream would otherwise keep it open.
export function releaseTerminalInput(stream) {
  if (stream === opened) { opened = null; stream.destroy(); return; }
  stream?.pause?.();
}
