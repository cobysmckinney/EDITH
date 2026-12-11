// Desktop notifications: notify-send on Linux, osascript on macOS, and on
// Windows the way that process can show one (windowsNotifier):
//
// - Electron's main process (the desktop app, and chats finishing in it after
//   the window closed, src/desktop/background.js) uses Electron's
//   Notification, under Wingman's own AppUserModelID (EDITH.Desktop, set in
//   src/desktop/main.js), when Wingman uses PowerShell 7.
// - With Windows PowerShell 5.1 (a machine without PowerShell 7) a
//   powershell.exe script raises the toast through the WinRT
//   ToastNotificationManager, under the AppUserModelID Windows registers for
//   powershell.exe itself, as before: it shows from any process.
// - With PowerShell 7, outside Electron (the terminal, a scheduled run's own
//   process, the Microsoft 365 refresh there) there is no way: pwsh cannot
//   load WinRT types, and Wingman never starts powershell.exe where
//   PowerShell 7 is installed (it may be blocked by policy). The result says
//   notifications are unavailable; nothing is started.

import { execFile } from "node:child_process";
import { runPowerShellScript } from "./powershell-run.js";
import { psEmbeddedText } from "./powershell-quote.js";
import { POWERSHELL_HOST } from "./constants.js";

export const NOTIFY_TOOL_NAME = "notify";

const MAX_FIELD_CHARS = 500;
const APP_ID = String.raw`{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe`;
const POWERSHELL_TIMEOUT_MS = 20_000;
// How long Electron is given to say the notification was shown or failed.
const ELECTRON_CONFIRM_MS = 5_000;

export const NOTIFICATIONS_UNAVAILABLE = "Windows notifications are unavailable in this Wingman process: they need the desktop app " +
  "or Windows PowerShell 5.1, and Wingman does not start Windows PowerShell where PowerShell 7 is installed. Nothing was shown.";

function runQuietly(file, args, signal) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 10_000, signal, windowsHide: true }, (error) => resolve(error ? { error: error.code === "ENOENT" ? `${file} is not installed.` : error.message } : { ok: true }));
  });
}

// Linux uses notify-send (libnotify), macOS uses osascript; the text is
// passed as arguments, never interpolated into a script.
async function notifyUnix(title, message, signal) {
  if (process.platform === "darwin") {
    return runQuietly("osascript", ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", title, message], signal);
  }
  return runQuietly("notify-send", ["--app-name=Wingman", "--", title, message], signal);
}

// How this Windows process shows a notification: "powershell" (Windows
// PowerShell 5.1 is Wingman's PowerShell), "electron" (PowerShell 7, in
// Electron's main process) or null (PowerShell 7 anywhere else).
export function windowsNotifier({ host = POWERSHELL_HOST, processType = process.type } = {}) {
  if (host.edition !== "core") return "powershell";
  return processType === "browser" ? "electron" : null;
}

export function toastScript(title, message) {
  return [
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime] | Out-Null",
    `$title = ${psEmbeddedText(title)}`,
    `$message = ${psEmbeddedText(message)}`,
    "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
    "$toastXml = '<toast><visual><binding template=\"ToastGeneric\"><text></text><text></text></binding></visual></toast>'",
    "$xml.LoadXml($toastXml)",
    "$textNodes = $xml.GetElementsByTagName('text')",
    "$textNodes.Item(0).AppendChild($xml.CreateTextNode($title)) | Out-Null",
    "$textNodes.Item(1).AppendChild($xml.CreateTextNode($message)) | Out-Null",
    "$toast = New-Object Windows.UI.Notifications.ToastNotification $xml",
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("${APP_ID}").Show($toast)`,
    "Write-Output ok",
  ].join("\n");
}

async function notifyWithPowerShell(title, message, signal, runScript) {
  const result = await runScript(toastScript(title, message), POWERSHELL_TIMEOUT_MS, signal);
  if (result.error) return { error: result.error };
  if (!result.stdout.includes("ok")) return { error: "Toast notification did not confirm delivery." };
  return { ok: true };
}

// Kept referenced until shown or failed, so the notification is not collected first.
const pending = new Set();

async function notifyWithElectron(title, message, loadElectron) {
  const { Notification } = await loadElectron();
  if (!Notification?.isSupported?.()) return { error: "This system cannot show notifications." };
  const notice = new Notification({ title, body: message });
  pending.add(notice);
  return new Promise((resolve) => {
    const done = (result) => { clearTimeout(timer); pending.delete(notice); resolve(result); };
    const timer = setTimeout(() => done({ ok: true, unconfirmed: true }), ELECTRON_CONFIRM_MS);
    timer.unref?.();
    notice.once("show", () => done({ ok: true }));
    notice.once("failed", (_event, error) => done({ error: `Windows did not show the notification${error ? `: ${String(error).slice(0, 200)}` : "."}` }));
    notice.show();
  });
}

// dependencies (tests): platform, notifier ("powershell" | "electron" | null),
// runScript, loadElectron.
export async function notifyExecute(args = {}, context = {}, dependencies = {}) {
  const title = typeof args.title === "string" ? args.title : "Wingman";
  const message = typeof args.message === "string" ? args.message.trim() : "";
  if (!message) return { error: "notify needs a nonempty message." };
  if (title.length > MAX_FIELD_CHARS || message.length > MAX_FIELD_CHARS) {
    return { error: `notify title/message must each be ${MAX_FIELD_CHARS} characters or fewer.` };
  }

  const platform = dependencies.platform ?? process.platform;
  if (platform !== "win32") {
    const result = await notifyUnix(title, message, context.signal);
    return result.error ? { error: result.error } : { ok: true, title, message };
  }

  const notifier = "notifier" in dependencies ? dependencies.notifier : windowsNotifier();
  let result;
  if (notifier === "powershell") result = await notifyWithPowerShell(title, message, context.signal, dependencies.runScript ?? runPowerShellScript);
  else if (notifier === "electron") {
    try { result = await notifyWithElectron(title, message, dependencies.loadElectron ?? (() => import("electron"))); }
    catch (error) { result = { error: `The notification could not be shown: ${error.message}` }; }
  } else return { error: NOTIFICATIONS_UNAVAILABLE, unavailable: true, not_executed: true };
  if (result.error) return { error: result.error };
  return result.unconfirmed
    ? { ok: true, title, message, note: "Windows did not confirm that the notification was shown." }
    : { ok: true, title, message };
}

export const NOTIFY_TOOL_DEFINITION = {
  type: "function",
  function: {
    name: NOTIFY_TOOL_NAME,
    description:
      "Show a desktop notification to get the user's attention, for example when a long " +
      "task finishes while they are away or a scheduled task has something to report. " +
      `Title and message are each limited to ${MAX_FIELD_CHARS} characters.`,
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Notification title. Defaults to \"Wingman\"." },
        message: { type: "string", description: "Notification body text." },
      },
      required: ["message"],
      additionalProperties: false,
    },
  },
};
