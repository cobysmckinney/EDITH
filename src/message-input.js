// Shared by the agent and the desktop composer. Keep the message limit in
// step with the objective a saved task can hold.
export const MAX_TASK_TEXT_CHARS = 50_000;
export const TASK_BUSY = "Finish or stop the current task first.";

// Splits "/name rest" into a lower-cased command word and its argument.
export function parseInput(input) {
  const separator = input.search(/\s/);
  return {
    isCommand: input.startsWith("/"),
    command: (separator < 0 ? input : input.slice(0, separator)).toLowerCase(),
    argument: separator < 0 ? "" : input.slice(separator).trim(),
  };
}

// Typed /resume uses the same syntax in the terminal and desktop. The
// desktop decides which bot owns the result before loading any messages.
export function parseResume(argument) {
  const [sessionId, flag, extra] = argument.split(/\s+/);
  if (!sessionId || (flag && flag !== "--here") || extra) throw new Error("Usage: /resume <id> [--here]");
  return { sessionId, here: flag === "--here" };
}

// Control commands leave the files in the box for the next message.
// A command that can use files still has to accept the particular request.
export function acceptsAttachments(text) {
  const { isCommand, command, argument } = parseInput(text.trim());
  return !isCommand || ["/learn", "/continue", "/author-skill"].includes(command) ||
    (command === "/skills" && /^run(?:\s|$)/i.test(argument));
}
