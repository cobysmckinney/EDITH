// Recognizes bridge-mode host request lines ("wingman: NAME({JSON})"). Shared by
// the parser in protocol.js and the streaming response view, so what the view
// hides and what the parser runs never disagree.

import { BEFORE_ORION, DUAL_READ } from "./legacy-names.js";

const prefixes = ["orion", BEFORE_ORION.bridgePrefix, DUAL_READ.bridgePrefix, "tool"].map(name => name + ":");

// The parser, approvals, streaming and completion checks must recognize
// the same saved requests. Only literal names from the list above are used.
export const hostLine = body => new RegExp(`^(?:${prefixes.join("|")})${body.source}`, "i");
export const hasHostPrefix = text => prefixes.some(prefix => text.startsWith(prefix));
const REQUEST_START = hostLine(/\s*[A-Za-z_][A-Za-z0-9_]*\s*\(/);
// The original bridge treated a bare name as a request missing arguments.
// A line like "Orion: done" is ordinary prose.
const LEGACY_BARE = /^edith:\s*[A-Za-z_][A-Za-z0-9_]*\s*$/i;
export const FENCE_LINE = /^```[A-Za-z0-9_+-]*$/;

// A request wrapped in inline code (`wingman: ...`) is still a request.
export function unwrapInlineCode(line) {
  const match = /^`([^`]+)`$/.exec(line);
  return match ? match[1].trim() : line;
}

// Hold a partial request or code fence until the line is complete.
export function mayStartHostRequest(partial) {
  const start = partial.trimStart().toLowerCase();
  return start.startsWith("`") || prefixes.some(prefix => prefix.startsWith(start) || start.startsWith(prefix));
}

export function isHostRequestStart(line) {
  const text = unwrapInlineCode(String(line).trim());
  return REQUEST_START.test(text) || LEGACY_BARE.test(text);
}
