// Opens an https page in the user's default browser. The URL is passed as an
// argument to the platform's own opener, never through a shell. On Windows
// the opener is System32's rundll32.exe by its full path, never one found in
// the working folder or on PATH.
import { execFile } from "node:child_process";
import { windowsSystemTool } from "../windows-system.js";

const OPENERS = {
  win32: (url, env) => [windowsSystemTool("rundll32.exe", env), ["url.dll,FileProtocolHandler", url]],
  darwin: (url) => ["open", [url]],
  linux: (url) => ["xdg-open", [url]],
};

// Resolves true when the opener started and reported success.
export function openInBrowser(url, { platform = process.platform, env = process.env, run = execFile } = {}) {
  let parsed;
  try { parsed = new URL(url); } catch { return Promise.resolve(false); }
  const opener = OPENERS[platform];
  if (parsed.protocol !== "https:" || !opener) return Promise.resolve(false);
  const [file, args] = opener(parsed.href, env);
  return new Promise((resolve) => {
    try { run(file, args, { timeout: 15_000, windowsHide: true }, (error) => resolve(!error)); }
    catch { resolve(false); }
  });
}
