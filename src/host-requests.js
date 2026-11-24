// Recognizes bridge-mode host request lines ("edith: NAME({JSON})"). Shared by
// the parser in protocol.js and the streaming response view, so what the view
// hides and what the parser runs never disagree.

// "edith:" always opens a request; "tool:" only when a call follows, since the
// bare word is common at the start of a line of prose.
const REQUEST_START = /^(?:edith:|tool:\s*[A-Za-z_][A-Za-z0-9_]*\s*\()/i;
export const FENCE_LINE = /^```[A-Za-z0-9_+-]*$/;

// A request wrapped in inline code (`edith: ...`) is still a request.
export function unwrapInlineCode(line) {
  const match = /^`([^`]+)`$/.exec(line);
  return match ? match[1].trim() : line;
}

export function isHostRequestStart(line) {
  return REQUEST_START.test(unwrapInlineCode(String(line).trim()));
}
