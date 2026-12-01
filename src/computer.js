import { runCuaOperation } from "./computer/cua.js";
import { computerOperationGuide } from "./computer/operations.js";

export const COMPUTER_TOOL_NAME = "computer";
export const computerDefinition = {
  type: "function",
  function: {
    name: COMPUTER_TOOL_NAME,
    description: "Use the Cua SDK to observe and operate an exact desktop or browser target. " +
      "First call list_windows, then use its opaque window handle. Observe after an action " +
      "to verify the same target. Optional expect on a window mutation binds a verify_state " +
      "predicate array before dispatch; only a later matching verify_state with verified true proves it. " +
      "Actions are delivered in the background so the user keeps their mouse, keyboard and focus. " +
      "Foreground delivery, bring_to_front and launch_app take focus and are refused unless the user enabled them; " +
      "if refused, ask the user (for example to open the app) instead of using run_shell. " +
      "prepare_window_fill is read-only: it refuses populated/unknown values and does not reserve a token. " +
      "No atomic fill-if-empty or exact unique-control verify is available; do not treat preparation as permission to overwrite " +
      "unsaved text or as proof that a subsequent set_value targets the same control. " +
      computerOperationGuide(),
    parameters: {
      type: "object",
      properties: {
        operation: { type: "string", description: "Cua operation name from the supported list." },
        arguments: { type: "object", description: "Operation-specific arguments. Unknown fields are rejected before any tool in the reply executes.", additionalProperties: true },
        expect: { type: "array", description: "Optional verify_state predicates for a window-targeted mutation; not sent to Cua with the action.", items: { type: "object" }, minItems: 1, maxItems: 8 },
      },
      required: ["operation", "arguments"],
      additionalProperties: false,
    },
  },
};

// runCuaOperation validates before dispatch. Missing arguments are passed as
// null, not undefined, so its {} default cannot make them look valid.
// computerOwner (set by the computer lease) keeps each chat's window handles.
export async function computerExecute(args = {}, context = {}) {
  return runCuaOperation(args.operation, args.arguments ?? null, context.signal, context.computerOwner);
}

export default { definition: computerDefinition, execute: computerExecute };
