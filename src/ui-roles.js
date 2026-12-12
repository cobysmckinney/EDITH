// The UI protocol's role for Wingman's own replies. This release sends
// "EDITH" (src/agent/history-view.js, src/ui-helpers.js); a later release
// sends "WINGMAN". Every interface (the desktop renderer, the TUI, the REPL,
// the headless UI) reads both alike, so a reply from either shows as a reply.
// Pure, with no imports: the renderer bundles it too.
export const REPLY_ROLES = Object.freeze(["EDITH", "WINGMAN"]);

export function isReplyRole(role) {
  return REPLY_ROLES.includes(role);
}
