// Recognizes bridge-mode host request lines ("edith: NAME({JSON})"). Shared by
// the parser in protocol.js and the streaming response view, so what the view
// hides and what the parser runs never disagree.

// A request starts only where a call follows ("edith: NAME(" or "tool: NAME("),
// since either word can open an ordinary line of prose ("Edith: here is...").
// A bare "edith: NAME" line is a request missing its arguments, reported as a
// correctable error rather than silently ignored.
// "wingman:" is read the same way as "edith:" so that a reply written for a
// later release that teaches it still runs here; only "edith:" and "tool:"
// are taught today. A bare "Wingman: word" line is left as prose until the
// prefix is taught, since the model calls itself Wingman.
const REQUEST_START = /^(?:(?:wingman|edith|tool):\s*[A-Za-z_][A-Za-z0-9_]*\s*\(|edith:\s*[A-Za-z_][A-Za-z0-9_]*\s*$)/i;
export const FENCE_LINE = /^```[A-Za-z0-9_+-]*$/;

// A request wrapped in inline code (`edith: ...`) is still a request.
export function unwrapInlineCode(line) {
  const match = /^`([^`]+)`$/.exec(line);
  return match ? match[1].trim() : line;
}

export function isHostRequestStart(line) {
  return REQUEST_START.test(unwrapInlineCode(String(line).trim()));
}
