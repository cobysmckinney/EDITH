// Loaded first by scripts/build-docs.js and test/docs.test.js: the generated
// docs name the data folder through DATA_DIR_LABEL (src/data-dir.js), which
// depends on the computer they are built on (~/.edith before the move,
// ~/.wingman after it, #765). So they are built for a home of their own whose
// data folder has moved, and say ~/.wingman on every computer.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "wingman-docs-home-"));
mkdirSync(join(home, ".wingman"));
writeFileSync(join(home, ".wingman", ".wingman-data"), "");
Object.assign(process.env, { HOME: home, USERPROFILE: home });
delete process.env.WINGMAN_HOME;
process.once("exit", () => { try { rmSync(home, { recursive: true, force: true }); } catch { /* the temporary folder */ } });
