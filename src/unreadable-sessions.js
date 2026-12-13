// The one line that says how many saved conversations could not be read
// (#778): the store layer moved them to sessions/unreadable, and History and
// the terminal's /sessions both say so in these words. Pure: the renderer
// imports it too.

// '' when there are none. unreadable: src/sessions.js unreadableSessions(),
// { count, folder }.
export function unreadableSessionsText(unreadable) {
  const count = Number.isSafeInteger(unreadable?.count) && unreadable.count > 0 ? unreadable.count : 0;
  if (!count) return "";
  const folder = typeof unreadable.folder === "string" && unreadable.folder ? unreadable.folder : "sessions/unreadable";
  return `${count} ${count === 1 ? "conversation" : "conversations"} could not be read (kept in ${folder})`;
}
