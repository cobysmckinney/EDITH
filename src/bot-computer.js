// A local computer is a working folder plus a browser profile. Both run
// with the same OS permissions as Wingman. Neither is a sandbox for tools.
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { checkDirectory, normalizeDirectory } from "./workspace.js";

const KEY = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const LABEL = /^[\p{L}\p{N} _-]{1,48}$/u;

export function checkComputerSettings(value) {
  if (typeof value?.ownFolder !== "boolean" || typeof value.ownBrowser !== "boolean") {
    throw new Error("Choose a working folder and browser profile for this bot.");
  }
  return { ownFolder: value.ownFolder, ownBrowser: value.ownBrowser };
}

export function checkProfileKey(value) {
  if (typeof value !== "string" || !KEY.test(value)) throw new Error("Invalid browser profile.");
  return value;
}

// Never use a bot name, a path supplied by the renderer, or a reusable
// eight-character job id as a browser partition. Only a host-issued key.
function identity(bot) {
  const label = [...String(bot.name ?? "").replace(/[^\p{L}\p{N} _-]/gu, " ").replace(/\s+/g, " ").trim()].slice(0, 48).join("") || "Bot";
  return { key: randomUUID(), label, root: "Orion", original: bot.workspace };
}

function regularFolder(folder) {
  const stat = lstatSync(folder);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("The bot needs a regular folder here.");
}

// A user can replace an existing folder with a link while Wingman is
// running. Recheck the managed path before starting work or downloading.
const BOT_ROOTS = ["Orion", "Wingman"];
export const isManagedFolder = folder => BOT_ROOTS.some(name => dirname(folder) === join(homedir(), name, "Bots"));

// Only the host chooses a root. A saved computer without one predates
// Orion and must still find its files after switching back from shared.
function computerRoot(computer) {
  const root = computer.root ?? "Wingman";
  if (!BOT_ROOTS.includes(root)) throw new Error("Invalid working folder.");
  return root;
}

export function checkBotFolder(folder) {
  const parent = dirname(folder);
  if (isManagedFolder(folder)) {
    regularFolder(dirname(parent));
    regularFolder(parent);
  }
  regularFolder(folder);
  return folder;
}

// Inspect each new component rather than following a junction in it.
export function childDirectory(parent, ...names) {
  if (parent !== homedir()) checkBotFolder(parent);
  let folder = parent;
  for (const part of names) {
    if (!part || part === "." || part === ".." || /[\\/:\0]/.test(part)) throw new Error("Invalid folder name.");
    folder = join(folder, part);
    try { mkdirSync(folder, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    regularFolder(folder);
  }
  return folder;
}

function folderName(computer) {
  if (typeof computer.label !== "string" || !LABEL.test(computer.label)) throw new Error("Invalid working folder.");
  return `${computer.label} - ${checkProfileKey(computer.key).slice(0, 8)}`;
}

// Called under the schedule lock. Keep the same folder and sign-ins when
// a bot is renamed or comes back from using Wingman's shared computer.
export function withComputer(bot, options) {
  const computer = { ...(bot.computer ?? identity(bot)), ...checkComputerSettings(options) };
  const leaf = folderName(computer);
  const workspace = computer.ownFolder
    ? childDirectory(homedir(), computerRoot(computer), "Bots", leaf) : checkDirectory(computer.original);
  return { ...bot, computer, workspace };
}

// Existing installations have no computer field. Keep their normal
// sign-ins, working folders and scheduled jobs exactly as they were.
export function computerSettings(bot) {
  return bot?.computer === undefined ? { ownBrowser: false, ownFolder: false } : checkComputerSettings(bot.computer);
}

export function botComputer(bot) {
  if (!bot) throw new Error("This bot is no longer available.");
  const { ownFolder, ownBrowser } = computerSettings(bot);
  const profile = ownBrowser ? checkProfileKey(bot.computer.key) : null;
  const folder = ownFolder ? join(homedir(), computerRoot(bot.computer), "Bots", folderName(bot.computer)) : null;
  if (folder && normalizeDirectory(bot.workspace) !== folder) throw new Error("This bot's working folder has moved.");
  return { profile, folder };
}
