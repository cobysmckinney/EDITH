// Windows toast notifications through the WinRT ToastNotificationManager APIs
// (no BurntToast module, no third-party dependency). Lets EDITH alert the
// user that a background/long-running task finished even when the terminal
// isn't focused.
//
// Raising a toast requires an AppUserModelID. EDITH has no installed app
// identity of its own (there is no packaged binary), so it borrows the
// well-known AUMID Windows registers for powershell.exe itself. This is the
// same approach many unpackaged PowerShell toast scripts use.

import { execFile } from "node:child_process";
import { runPowerShellScript } from "./powershell-run.js";

export const NOTIFY_TOOL_NAME = "notify";

const MAX_FIELD_CHARS = 500;
const APP_ID = String.raw`{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe`;

function toBase64(text) {
  return Buffer.from(text, "utf8").toString("base64");
}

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
  return runQuietly("notify-send", ["--app-name=EDITH", "--", title, message], signal);
}

export async function notifyExecute(args = {}, context = {}) {
  const title = typeof args.title === "string" ? args.title : "EDITH";
  const message = typeof args.message === "string" ? args.message.trim() : "";
  if (!message) return { error: "notify needs a nonempty message." };
  if (title.length > MAX_FIELD_CHARS || message.length > MAX_FIELD_CHARS) {
    return { error: `notify title/message must each be ${MAX_FIELD_CHARS} characters or fewer.` };
  }

  if (process.platform !== "win32") {
    const result = await notifyUnix(title, message, context.signal);
    return result.error ? { error: result.error } : { ok: true, title, message };
  }

  const script = [
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime] | Out-Null",
    `$title = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${toBase64(title)}"))`,
    `$message = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${toBase64(message)}"))`,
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

  const result = await runPowerShellScript(script, 10_000, context.signal);
  if (result.error) return { error: result.error };
  if (!result.stdout.includes("ok")) return { error: "Toast notification did not confirm delivery." };
  return { ok: true, title, message };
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
        title: { type: "string", description: "Notification title. Defaults to \"EDITH\"." },
        message: { type: "string", description: "Notification body text." },
      },
      required: ["message"],
      additionalProperties: false,
    },
  },
};
