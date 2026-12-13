// `wingman data-folder [--revert | --move]`: where the data folder is, and
// the support commands that move it back to its old name or forward again
// (src/data-folder-move.js, #765).
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dataDirLabel } from "./data-dir.js";
import { dataFolderState, moveDataFolderNow, revertDataFolder } from "./data-folder-move.js";

const PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));

export const DATA_FOLDER_USAGE = [
  "Usage: wingman data-folder [--revert | --move]",
  "",
  "  (no option)  where your data is, and whether it has moved",
  "  --revert     move it back to its old name, for support; close Wingman first",
  "  --move       move it to its new name now (after --revert)",
].join("\n");

// The help docs/commands.md shows (scripts/build-docs.js).
export function dataFolderHelp({ home = homedir() } = {}) {
  const { legacy, moved } = dataFolderState({ home, env: {} });
  const labels = { legacy: dataDirLabel(legacy, { home }), moved: dataDirLabel(moved, { home }) };
  return [
    `Says where your data is. Wingman 27.1 moves it from ${labels.legacy} to ${labels.moved} at a start with no other Wingman running, and leaves ${labels.legacy} as a link to it, so earlier releases still find everything; see [Where Wingman keeps things](files.md#the-folder-before-wingman-271).`,
    `--revert, for support, with Wingman closed: moves the data back to ${labels.legacy} and leaves a link at ${labels.moved}. Wingman then leaves it there until --move, which moves it to ${labels.moved} now.`,
  ].join("\n\n");
}

// Why a move or revert did not happen, in plain words.
function reasonText(reason, labels) {
  if (/^(running_record|host_process|launch_record|background_chats|scheduler|scheduler_lease)/.test(reason ?? "")) {
    return "Wingman is still running (a window, the scheduler or chats finishing in the background). Close it and try again.";
  }
  const texts = {
    in_use: "a file in it is in use by another program. Close it and try again.",
    cloud_folder: "OneDrive syncs that folder, and a rename there would upload everything again.",
    other_volume: "it is on another drive than your home folder, and Wingman never copies your data to move it.",
    taken: `${labels.moved} already exists and is not Wingman's.`,
    both: `both ${labels.legacy} and ${labels.moved} hold data. Wingman uses ${labels.moved}; nothing was merged.`,
    linked: `${labels.legacy} is a link you or another program made.`,
    not_moved: `it has not moved: it is in ${labels.legacy}.`,
    chosen: "WINGMAN_HOME chooses the folder.",
  };
  return texts[reason] ?? `it could not be done (${String(reason ?? "unknown").replace(/[^\w-]/g, "")}).`;
}

// The lines `data-folder` prints about the state of home's folders.
export function statusLines(state, labels) {
  switch (state.state) {
    case "moved": return [`Your data is in ${labels.moved}. ${labels.legacy} leads there too, for releases before 27.1.`];
    case "unlinked": return [`Your data is in ${labels.moved}. The link at ${labels.legacy} is made again at the next start.`];
    case "legacy": return [`Your data is in ${labels.legacy}. It moves to ${labels.moved} at the next start of Wingman with nothing else running.`];
    case "pinned": return [`Your data is in ${labels.legacy}, moved back on request. It stays there until: wingman data-folder --move`];
    case "fresh": return [`There is no data yet. It will be kept in ${labels.moved}.`];
    case "chosen": return ["WINGMAN_HOME chooses where your data is; Wingman never moves it."];
    default: return [`Your data stays where it is: ${reasonText(state.state, labels)}`];
  }
}

// options (tests): home, env, platform, write, inUse, place.
export async function runDataFolder(args = [], options = {}) {
  const write = options.write ?? ((text) => process.stdout.write(`${text}\n`));
  const home = options.home ?? homedir();
  const common = { home, env: options.env ?? process.env, platform: options.platform ?? process.platform, packageRoot: options.packageRoot ?? PACKAGE_ROOT,
    ...(options.inUse ? { inUse: options.inUse } : {}) };
  const known = new Set(["--revert", "--move", "--help", "-h"]);
  const unknown = args.find((arg) => !known.has(arg));
  if (unknown || (args.includes("--revert") && args.includes("--move"))) { write(DATA_FOLDER_USAGE); return 2; }
  if (args.includes("--help") || args.includes("-h")) { write(DATA_FOLDER_USAGE); return 0; }
  const state = dataFolderState(common);
  const labels = { legacy: dataDirLabel(state.legacy, { home }), moved: dataDirLabel(state.moved, { home }) };
  if (args.includes("--revert")) {
    const result = await revertDataFolder(common);
    if (result.outcome === "reverted") {
      write(result.already ? `Your data is already in ${labels.legacy}.` : `Moved your data back to ${labels.legacy}. Wingman leaves it there until: wingman data-folder --move`);
      return 0;
    }
    write(`Your data was not moved back: ${reasonText(result.reason, labels)}`);
    return 1;
  }
  if (args.includes("--move")) {
    const result = await moveDataFolderNow({ ...common, ...(options.place ? { place: options.place } : {}) });
    const after = dataFolderState(common);
    if (after.state === "moved" || after.state === "unlinked") { write(statusLines(after, labels).join("\n")); return 0; }
    write(`Your data was not moved: ${reasonText(result.reason ?? after.state, labels)}`);
    return 1;
  }
  write(statusLines(state, labels).join("\n"));
  return 0;
}

export function runDataFolderCli(args) {
  return runDataFolder(args).then((code) => { process.exitCode = code; });
}
