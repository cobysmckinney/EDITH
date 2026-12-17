// The fixture each eval run works in: a new temporary folder with its own
// home (and Wingman data folder in it) and a workspace copied from
// eval/fixtures/<task>/, its data folder starting with the task's personal
// skills (eval/skills/<name>.md). Like test/helpers/fixture-home.js, but for a child
// process: the run's process gets this home in its environment, so the
// user's own data folder and files are never read or changed.
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir as resolveDataDir } from "../../src/data-dir.js";
import { removeTreeSync } from "../../src/core/remove-tree.js";
import { isInside } from "./paths.js";

export const SKILLS_DIR = fileURLToPath(new URL("../skills/", import.meta.url));
const CLEANUP_RETRIES = Object.freeze({ maxRetries: 10, retryDelay: 200 });

// Settings a fixture's config may hold. Never a key or other secret: those
// reach the run's process only through its environment (eval/lib/provider.js).
const FIXTURE_SETTINGS = new Set(["RECOVERY_ENABLED", "LEARNING", "CONTEXT_TOKENS", "CONFIRM_TOOLS", "MAX_CONTEXT_CHARS", "KEEP_RECENT_MESSAGES", "COMPACTION"]);

// fixturesDir: eval/fixtures. settings: the provider's, then the task's
// own (null leaves a setting out). skills: personal skill names. Returns { root, home, dataDir, workspace, remove() }.
export function createFixture(taskId, fixturesDir, options = {}) {
  const temporary = realpathSync.native(tmpdir());
  const root = realpathSync.native(mkdtempSync(join(temporary, `wingman-eval-${taskId}-`)));
  if (!isInside(temporary, root)) throw new Error("The eval fixture must be in the temporary folder.");
  const remove = () => removeTreeSync(root, CLEANUP_RETRIES);
  try {
    return { root, ...populate(root, taskId, fixturesDir, options), remove };
  } catch (error) {
    try { remove(); } catch { /* report the setup failure */ }
    throw error;
  }
}

function populate(root, taskId, fixturesDir, { settings = {}, skills = [], skillsDir = SKILLS_DIR }) {
  const home = join(root, "home");
  // The folder Wingman would use in this home, as src/data-dir.js decides it.
  const dataDir = resolveDataDir({ home, env: {} });
  const workspace = join(root, "workspace");
  mkdirSync(dataDir, { recursive: true });
  // PowerShell keeps its module analysis cache under the profile's
  // AppData\Local; without it, it writes the cache into the working folder.
  if (process.platform === "win32") mkdirSync(join(home, "AppData", "Local"), { recursive: true });
  mkdirSync(workspace);
  const source = join(fixturesDir, taskId);
  if (existsSync(source)) cpSync(source, workspace, { recursive: true });
  if (skills.length) mkdirSync(join(dataDir, "skills"));
  for (const name of skills) cpSync(join(skillsDir, `${name}.md`), join(dataDir, "skills", `${name}.md`));
  const lines = [];
  for (const [key, value] of Object.entries({ RECOVERY_ENABLED: "0", LEARNING: "off", ...settings })) {
    if (!FIXTURE_SETTINGS.has(key)) throw new Error(`The eval fixture's config does not take ${key}.`);
    if (value !== undefined && value !== null) lines.push(`${key}=${value}`);
  }
  writeFileSync(join(dataDir, "config"), `${lines.join("\n")}\n`);
  return { home, dataDir, workspace };
}
