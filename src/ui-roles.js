// The UI protocol's role for Wingman's own replies. This release sends
// "WINGMAN" (src/agent/history-view.js, src/ui-helpers.js); releases before
// 27.1 sent "EDITH", which the site demo's recordings may still hold. Every
// interface (the desktop renderer, the TUI, the REPL, the headless UI) reads
// both alike, so a reply from either shows as a reply (src/legacy-names.js).
// Pure, with no imports: the renderer bundles it too.
export const REPLY_ROLES = Object.freeze(["EDITH", "WINGMAN"]);

export function isReplyRole(role) {
  return REPLY_ROLES.includes(role);
}
