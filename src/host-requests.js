// Recognizes bridge-mode host request lines ("wingman: NAME({JSON})"). Shared by
// the parser in protocol.js and the streaming response view, so what the view
// hides and what the parser runs never disagree.

// A request starts only where a call follows ("wingman: NAME(", or "edith:"
// and "tool:", which releases before 27.1 taught and saved conversations and
// models still use; src/legacy-names.js), since each word can open an
// ordinary line of prose ("Wingman: here is..."). A bare "edith: NAME" line is
// a request missing its arguments, reported as a correctable error rather than
// silently ignored. A bare "Wingman: word" line stays prose: the model calls
// itself Wingman.
const REQUEST_START = /^(?:(?:wingman|edith|tool):\s*[A-Za-z_][A-Za-z0-9_]*\s*\(|edith:\s*[A-Za-z_][A-Za-z0-9_]*\s*$)/i;
export const FENCE_LINE = /^```[A-Za-z0-9_+-]*$/;

// A request wrapped in inline code (`wingman: ...`) is still a request.
export function unwrapInlineCode(line) {
  const match = /^`([^`]+)`$/.exec(line);
  return match ? match[1].trim() : line;
}

export function isHostRequestStart(line) {
  return REQUEST_START.test(unwrapInlineCode(String(line).trim()));
}
