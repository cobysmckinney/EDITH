// An existing file a tool is about to replace with a file it built
// (write_document, create_artifact), checked as edit_file checks its target:
// the file a link leads to is the one replaced, never the link; a protected
// file, one of another kind, something that is not a regular file and a
// file with several hard links are never replaced. The write itself is
// atomicWriteFile's (src/file-writes.js), given `previous` from here.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { fileRevision } from "./file-writes.js";
import { canonicalPath } from "./paths.js";

// ownToolArgs gives an approval and its handler the same object. Remember
// the resolved destination and the revision shown at review time, including
// the absence of a file. An automatic name may still take a free suffix in
// the same folder. An unavailable review (null) cannot authorize a write.
const reviewed = new WeakMap();
function snapshot(target) {
  if (target.named) return { folder: canonicalPath(target.named.folder), name: target.named.name };
  return { path: canonicalPath(target.writePath), previous: target.previous };
}

export function rememberDestination(args, target) {
  reviewed.set(args, target && snapshot(target));
}

export function destinationRefusal(args, target) {
  if (!reviewed.has(args)) return "";
  if (isDeepStrictEqual(reviewed.get(args), snapshot(target))) return "";
  return "The destination changed or could not be checked during approval. Review the file again. Nothing was saved.";
}

// { writePath, previous } for an existing `path`, or throws through `refuse`.
// protectionOf(writePath): why it is protected, or "". isKind(writePath):
// whether the file is of the kind being written, named by `extension`.
export function replaceableFile(path, { protectionOf, isKind, extension, refuse }) {
  const writePath = realpathSync(path);
  const protection = protectionOf(writePath);
  if (protection) refuse(protection);
  if (!isKind(writePath)) refuse(`${path} leads to ${writePath}, which is not a ${extension} file; nothing was replaced.`);
  const stats = statSync(writePath);
  if (!stats.isFile()) refuse("The destination is not a regular file.");
  if (stats.nlink > 1) refuse("Refusing to replace a file with several hard links. Manage its links outside Wingman first.");
  return { writePath, previous: { mode: stats.mode, uid: stats.uid, gid: stats.gid, ino: stats.ino, dev: stats.dev,
    revision: fileRevision(readFileSync(writePath)) } };
}

// What to tell the model when writing a built file failed. `busy` is the
// message for a file that could not be replaced, perhaps because a program
// holds it open.
export function writeFailureMessage(error, { path, replacing, busy }) {
  if (error.code === "EEXIST") return `${path} appeared while the document was being saved; nothing was written.`;
  if (replacing && ["EBUSY", "EPERM", "EACCES"].includes(error.code)) return busy;
  return error.message;
}
