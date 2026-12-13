// Problems in the settings file (~/.edith/config) as the window is told
// about them (#756): plain, bounded text, at most MAX_CONFIG_WARNINGS of
// them. Settings lists them; the chat no longer shows them.
export const MAX_CONFIG_WARNINGS = 20;
const MAX_WARNING_CHARS = 500;

export function configWarningList(warnings) {
  if (!Array.isArray(warnings)) return [];
  return warnings.filter((warning) => typeof warning === "string" && warning.trim())
    .slice(0, MAX_CONFIG_WARNINGS).map((warning) => warning.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, MAX_WARNING_CHARS));
}
