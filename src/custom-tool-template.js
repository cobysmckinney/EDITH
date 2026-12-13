// `/tools new <name>`: writes a commented starting point for a custom tool in
// ~/.edith/tools. Only the user runs it (a slash command). The file tools
// refuse that folder, and a shell command that names it always asks first. An existing file is never overwritten.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { TOOLS_DIR, TOOL_NAME_PATTERN } from "./constants.js";
import { TOOL_DEFINITIONS } from "./tool-definitions.js";
import { ensureExtensionDirs } from "./config.js";

export function customToolTemplate(name) {
  return `// ${name}: a custom Wingman tool.
//
// Wingman loads every .js and .mjs file in this folder (~/.edith/tools) and
// reloads a file when you save it. A file that fails to load is left out of
// the model's tools and reported once in Activity, and in Settings, Tools and folders
// and updates, Custom tools (also by /tools status in the terminal).
//
//   name         what the model calls: letters, digits and _, not the name
//                of a built-in tool
//   description  what the tool does and when to use it; the model reads it
//                to decide (required)
//   parameters   a JSON Schema object describing the arguments
//   effect       "read-only": never changes anything, may run without asking;
//                "mutating" (the default): asks as your approval mode says
//   execute(args, context)  required; returns a JSON-serializable result.
//                context.signal     an AbortSignal: stop when it aborts (Stop)
//                context.workspace  the chat's working folder; use it instead
//                                   of process.cwd() for relative paths
//                context.onOutput   onOutput(text) shows live progress in the
//                                   step; it never reaches the model
//
// The tool runs inside Wingman with your permissions. Keep it small, and return
// { error: "..." } to report a problem.
export default {
  name: ${JSON.stringify(name)},
  description: "Describe what ${name} does and when Wingman should use it.",
  parameters: {
    type: "object",
    properties: {
      text: { type: "string", description: "What to work on." },
    },
    required: ["text"],
    additionalProperties: false,
  },
  effect: "read-only",
  async execute(args, { signal, workspace, onOutput }) {
    signal?.throwIfAborted();
    onOutput?.(\`Working on \${args.text}\\n\`);
    return { ok: true, text: args.text, workspace };
  },
};
`;
}

// { path } of the new file, or throws with a message for the user.
export function createCustomToolFile(name, { directory = TOOLS_DIR } = {}) {
  if (typeof name !== "string" || !TOOL_NAME_PATTERN.test(name)) {
    throw new Error("Usage: /tools new <name>  (1-64 letters, digits or _, starting with a letter or _)");
  }
  if (TOOL_DEFINITIONS.some((definition) => definition.function.name === name)) throw new Error(`${name} is a built-in tool; choose another name.`);
  if (directory === TOOLS_DIR) ensureExtensionDirs();
  const path = join(directory, `${name}.mjs`);
  try { writeFileSync(path, customToolTemplate(name), { flag: "wx" }); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error(`${path} already exists; it was left as it is.`);
    throw error;
  }
  return { path };
}
