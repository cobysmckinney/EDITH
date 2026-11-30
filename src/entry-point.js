// Whether a module is the script Node.js was started with.
//
// Node.js gives the entry module its real path (import.meta.url) but leaves
// process.argv[1] as it was typed, so through a symbolic link or an NTFS
// junction the two differ. Comparing them as text made Wingman do nothing and
// exit with code 0 when its folder was reached through a link.
// Node built-ins only: the launcher (src/main.js) imports this.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function isEntryPoint(moduleUrl, script = process.argv[1]) {
  if (!script) return false;
  const modulePath = fileURLToPath(moduleUrl);
  if (resolve(script) === modulePath) return true;
  try { return realpathSync(script) === realpathSync(modulePath); }
  catch { return false; }
}
