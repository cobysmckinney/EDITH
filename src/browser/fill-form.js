// The browser tool's fill operation, apart from the page and Electron: what
// the page is asked about a form before any of it is entered, and the words
// for the approval prompt and for a fill that stopped part-way.
//
// One approval covers every field, so the prompt lists each field with the
// value that will be entered. A password is the exception: it is never shown.

const SHOWN_CHARS = 200;

// Which value a field carries: "text", "options" or "checked".
export const fillKind = (field) => (field.text !== undefined ? "text" : field.options !== undefined ? "options" : "checked");

// What the page agent's inspectFill is asked: each field's control and kind.
// The text to enter stays here; the page is only asked whether it would fit.
export function fillQuestion(fields, submitRef) {
  return {
    fields: fields.map((field) => {
      const kind = fillKind(field);
      return { ref: field.ref, kind, ...(kind === "options" ? { options: field.options } : kind === "checked" ? { checked: field.checked } : {}) };
    }),
    ...(submitRef === undefined ? {} : { submit: submitRef }),
  };
}

// Why the page would refuse a fill as it is now (`seen` is inspectFill's
// answer); null when every field can be entered.
export function fillRefusal(fields, seen) {
  const bad = seen.fields.findIndex((field) => field.refused);
  if (bad >= 0) return `fill field ${bad + 1} of ${fields.length} (${fields[bad].ref}): ${seen.fields[bad].refused}`;
  return seen.submit?.refused ? `fill submit_ref: ${seen.submit.refused}` : null;
}

const shown = (text) => (text.length > SHOWN_CHARS ? `${JSON.stringify(`${text.slice(0, SHOWN_CHARS - 1)}…`)} (${text.length} characters)` : JSON.stringify(text));
const gone = (ref) => `${ref} (not on the page now)`;

// The text of a field for the prompt. Not a password's, and not text for a
// control the page cannot show now: it could be a password field.
// Also type's prompt (src/desktop/browser-view.js describe).
export function typedText(text, seen) {
  if (seen?.target && !seen.password) return shown(text);
  return `${text.length} characters, not shown (${seen?.password ? "a password" : "the field cannot be checked"})`;
}
const shownText = (field, seen) => typedText(field.text, seen);

function fieldLine(field, seen) {
  const target = seen?.target ?? gone(field.ref);
  const kind = fillKind(field);
  if (kind === "options") return `Choose ${field.options.map(shown).join(", ")} in ${target}`;
  if (kind === "checked") return seen?.checked === field.checked ? `Leave ${target} as it is` : `${field.checked ? "Check" : "Uncheck"} ${target}`;
  if (field.replace === false) return `Add ${shownText(field, seen)} to ${target}`;
  return field.text ? `Set ${target} to ${shownText(field, seen)}` : `Clear ${target}`;
}

// The whole fill in words, one line per field. `seen` is inspectFill's
// answer, or null when the page could not be asked.
export function fillApprovalText({ fields, submit_ref: submitRef }, seen) {
  const lines = [`Fill in ${fields.length} field${fields.length === 1 ? "" : "s"}:`];
  fields.forEach((field, index) => lines.push(`${index + 1}. ${fieldLine(field, seen?.fields[index])}`));
  lines.push(submitRef === undefined ? "Nothing is submitted." : `Then click ${seen?.submit?.target ?? gone(submitRef)}`);
  const refusal = seen ? fillRefusal(fields, seen) : "the page cannot be checked.";
  if (refusal) lines.push(`As the page is now, this will be refused and change nothing: ${refusal}`);
  return lines.join("\n");
}

const span = (from, to) => (from === to ? `field ${from}` : `fields ${from}-${to}`);

// The error of a fill that stopped. `at` is the place (from 0) of the field
// it stopped at, or the number of fields when it stopped at the submit
// control; `uncertain` says the input for that one may have reached the page.
export function fillStopMessage({ fields, at, reason, uncertain, submitRef }) {
  const total = fields.length;
  const again = "Take a snapshot to see the form as it is now before going on.";
  if (at >= total) {
    return `fill entered all ${total} fields, but ${uncertain ? "it is not known whether the submit control was clicked" : "the submit control was not clicked"}: ${reason} ${again}`;
  }
  const parts = [`fill stopped at field ${at + 1} of ${total} (${fields[at].ref}): ${reason}`];
  parts.push(at ? `Entered: ${span(1, at)}.` : "No field was entered before it.");
  if (uncertain) parts.push(`It is not known whether field ${at + 1} was entered.`);
  const firstLeft = at + (uncertain ? 2 : 1);
  if (firstLeft <= total) parts.push(`Not entered: ${span(firstLeft, total)}.`);
  if (submitRef !== undefined) parts.push("The submit control was not clicked.");
  return [...parts, again].join(" ");
}
