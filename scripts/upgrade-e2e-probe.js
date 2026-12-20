// The 6.4 → 27.1 upgrade test's probe (#826; scripts/upgrade-e2e.js). It runs
// with the desktop runtime as Node and uses the modules of one installed copy
// of the app (the folder given), so what it writes and reads is what that
// release writes and reads. The data folder is the home the test gave it
// (USERPROFILE), never this computer's own.
//
//   node scripts/upgrade-e2e-probe.js seed <copy>       stand-in data, written by that copy:
//                                                       settings, two chats, a skill, a sign-in record
//   node scripts/upgrade-e2e-probe.js read <copy>       what that copy finds: chats, settings, skills
//   node scripts/upgrade-e2e-probe.js elevated <copy> <program> <update url> <argument>...
//                                                       runs program as an administrator through that
//                                                       copy's src/update/elevate.js, as its desktop's
//                                                       Settings, Updates does
//
// Prints one JSON line. Stand-in data only: no real key or token is ever
// written. Node.js built-ins only, besides the copy's own modules.
//
// It runs only for scripts/upgrade-e2e.js, which names the home it gave it
// in UPGRADE_E2E_HOME, so it never writes to a real data folder; elevated
// only on GitHub Actions in the per-machine job (ORION_E2E_MACHINE=1).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const STAND_IN = Object.freeze({
  config: { MODEL_RUNTIME: "api", API_URL: "http://127.0.0.1:9/v1", API_KEY: "upgrade-test-stand-in-not-a-key", MODEL: "upgrade-test-model" },
  chats: [
    { title: "Upgrade test chat one", user: "Plan the upgrade test, chat one.", assistant: "Chat one's answer." },
    { title: "Upgrade test chat two", user: "Check the data survives, chat two.", assistant: "Chat two's answer." },
  ],
  skill: { name: "upgrade-test-skill", description: "A stand-in skill for the upgrade test.", body: "# Upgrade test skill\n\n1. Read the chat.\n2. Answer it.\n" },
  // The Microsoft 365 sign-in record's place (src/graph/token-store.js):
  // token.bin is DPAPI-encrypted there; here it is stand-in bytes.
  signIn: { token: "graph/token.bin", account: "graph/account.json" },
});

async function load(copy, path) {
  const bundle = join(resolve(copy), "src", "orion.js");
  if (existsSync(bundle)) return (await import(pathToFileURL(bundle).href)).modules[path.slice(4)]();
  return import(pathToFileURL(join(resolve(copy), ...path.split("/"))).href);
}

async function seed(copy) {
  const { saveConfig } = await load(copy, "src/config.js");
  const { saveSession } = await load(copy, "src/sessions.js");
  const { saveSkillText } = await load(copy, "src/learning/skill-store.js");
  const { CONFIG_DIR } = await load(copy, "src/constants.js");
  saveConfig(STAND_IN.config);
  const chats = [];
  for (const chat of STAND_IN.chats) {
    const saved = await saveSession({ messages: [{ role: "user", content: chat.user }, { role: "assistant", content: chat.assistant }],
      title: chat.title, customTitle: true, model: STAND_IN.config.MODEL, workspace: CONFIG_DIR });
    chats.push(typeof saved === "string" ? saved : saved?.id ?? null);
  }
  const skill = saveSkillText({ ...STAND_IN.skill, mode: "create" });
  const graph = join(CONFIG_DIR, "graph");
  mkdirSync(graph, { recursive: true });
  writeFileSync(join(CONFIG_DIR, ...STAND_IN.signIn.token.split("/")), Buffer.from("upgrade-test stand-in sign-in record, not a token\n"));
  writeFileSync(join(CONFIG_DIR, ...STAND_IN.signIn.account.split("/")), `${JSON.stringify({ username: "upgrade-test@example.invalid", standIn: true })}\n`);
  return { dataDir: CONFIG_DIR, chats, skill: skill.name };
}

async function read(copy) {
  const { readSavedConfig } = await load(copy, "src/config.js");
  const { listSessions } = await load(copy, "src/sessions.js");
  const { readUserSkills } = await load(copy, "src/extensions.js");
  const { CONFIG_DIR } = await load(copy, "src/constants.js");
  const config = readSavedConfig();
  return {
    dataDir: CONFIG_DIR,
    chats: listSessions().map((session) => ({ id: session.id, title: session.title ?? null })),
    config: { MODEL: config.MODEL ?? null, API_URL: config.API_URL ?? null, MODEL_RUNTIME: config.MODEL_RUNTIME ?? null },
    skills: readUserSkills().map((skill) => skill.name),
  };
}

async function elevated(copy, program, updateUrl, args) {
  const { runElevated } = await load(copy, "src/update/elevate.js");
  const env = { ELECTRON_RUN_AS_NODE: "1", ...(updateUrl ? { EDITH_UPDATE_URL: updateUrl, WINGMAN_UPDATE_URL: updateUrl, ORION_UPDATE_URL: updateUrl } : {}) };
  return runElevated({ program, args, env });
}

// Why the probe may not run here, or null.
export function probeRefusal(action, env = process.env, home = homedir()) {
  if (!env.UPGRADE_E2E_HOME || resolve(env.UPGRADE_E2E_HOME).toLowerCase() !== resolve(home).toLowerCase()) {
    return "The probe runs only for scripts/upgrade-e2e.js, in the home it made (UPGRADE_E2E_HOME).";
  }
  if (action === "elevated" && (env.GITHUB_ACTIONS !== "true" || env.ORION_E2E_MACHINE !== "1")) {
    return "The probe asks for an administrator only in the upgrade test's per-machine job on GitHub Actions.";
  }
  return null;
}

async function main([action, copy, ...rest]) {
  if (!copy) throw new Error("Usage: upgrade-e2e-probe.js seed|read|elevated <copy> ...");
  const refused = probeRefusal(action);
  if (refused) throw new Error(refused);
  if (action === "seed") return seed(copy);
  if (action === "read") return read(copy);
  if (action === "elevated") return elevated(copy, rest[0], rest[1], rest.slice(2));
  throw new Error(`Unknown action: ${action}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((result) => {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    // A copy's modules may leave timers or handles open.
    process.exit(0);
  }, (error) => {
    process.stderr.write(`upgrade-e2e-probe: ${error.stack ?? error.message}\n`);
    process.exit(1);
  });
}
