// Whether a local file may leave this computer: sent to Microsoft 365 or
// given to a web page (an upload). Anything file tools may read may go,
// except Wingman's own configuration and session files. Attachments,
// downloads and saved outputs live under ~/.edith and stay shareable.
import { isAbsolute, relative } from "node:path";
import { ATTACHMENTS_DIR, DOWNLOADS_DIR } from "./constants.js";
import { OUTPUT_DIR } from "./output-files.js";
import { canonicalPath, isPrivateConfigFile, isProtectedPath, resolveAbsPath } from "./paths.js";

function isInside(root, target) {
  const path = relative(canonicalPath(root), target);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

export function isWingmanPrivateFile(path) {
  const full = resolveAbsPath(path);
  if (isPrivateConfigFile(full)) return true;
  if (!isProtectedPath(full)) return false;
  const canonical = canonicalPath(full);
  return ![ATTACHMENTS_DIR, DOWNLOADS_DIR, OUTPUT_DIR].some((root) => isInside(root, canonical));
}
