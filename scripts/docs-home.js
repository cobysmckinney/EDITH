// Loaded first by scripts/build-docs.js and test/docs.test.js: the generated
// docs name the data folder through DATA_DIR_LABEL (src/data-dir.js), which
// depends on the computer they are built on (~/.edith before the move,
// ~/.wingman after it, #765). So they are built for a home of their own whose
// data folder has moved, and say ~/.wingman on every computer.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { DATA_DIR_VARIABLES, DATA_FOLDER_MARKER, DATA_FOLDER_NAME, settleDataDir } from "../src/data-dir.js";

const home = mkdtempSync(join(tmpdir(), "wingman-docs-home-"));
mkdirSync(join(home, DATA_FOLDER_NAME));
writeFileSync(join(home, DATA_FOLDER_NAME, DATA_FOLDER_MARKER), "");
Object.assign(process.env, { HOME: home, USERPROFILE: home });
for (const name of DATA_DIR_VARIABLES) delete process.env[name];
// src/data-dir.js was loaded above, with the real home: resolved again here.
settleDataDir();
process.once("exit", () => { try { removeTreeSync(home); } catch { /* the temporary folder */ } });
