// What a Microsoft Graph request does, decided from its method, path and
// body alone, before anything is sent:
//
//   read     changes nothing. Runs like any read-only tool.
//   write    changes the signed-in user's own data in a way they can see and
//            undo: drafts, folders, flags, categories, contacts, To Do tasks,
//            OneDrive files, an appointment without attendees. Follows the
//            chat's approval mode like any other change.
//   outward  reaches other people or cannot be taken back: sending, replying,
//            forwarding, answering or changing meetings, deleting, sharing,
//            mailbox rules and settings, and every write EDITH does not
//            recognise. Always asks the user; refused in unattended runs.
//
// The default is outward: a write is only "write" when its path is on the
// short list below. Mail and documents are untrusted text, so a message that
// talks the model into sending or deleting still stops at the user.
export const GRAPH_METHODS = Object.freeze(["GET", "POST", "PATCH", "PUT", "DELETE"]);
export const GRAPH_VERSIONS = Object.freeze(["v1.0", "beta"]);
const MAX_PATH_CHARS = 4_000;
const MAX_BATCH_REQUESTS = 20;
const RANK = { read: 0, write: 1, outward: 2 };

// POST requests that only compute an answer.
const READ_ONLY_POSTS = new Set([
  "/search/query", "/me/findmeetingtimes", "/me/getmailtips", "/me/translateexchangeids", "/me/calendar/getschedule",
  "/me/getmembergroups", "/me/getmemberobjects", "/me/checkmembergroups", "/me/checkmemberobjects",
]);

// Action names that reach other people or destroy something, wherever they
// appear in a path.
const OUTWARD_ACTIONS = new Map([
  ["send", "sends a message as you"], ["sendmail", "sends an email as you"],
  ["reply", "sends a reply as you"], ["replyall", "sends a reply to everyone as you"], ["forward", "forwards it to other people as you"],
  ["accept", "answers a meeting invitation as you"], ["decline", "answers a meeting invitation as you"],
  ["tentativelyaccept", "answers a meeting invitation as you"], ["cancel", "cancels a meeting and tells its attendees"],
  ["invite", "shares a file with other people"], ["createlink", "creates a sharing link"], ["grant", "gives other people access"],
  ["permanentdelete", "deletes an item permanently"], ["unsubscribe", "sends an unsubscribe request as you"],
  ["sendactivitynotification", "notifies other people"],
]);

// Places whose settings decide where mail goes or who can see things.
const SENSITIVE_PLACES = new Map([
  ["messagerules", "changes an inbox rule (rules can forward or delete mail automatically)"],
  ["mailboxsettings", "changes mailbox settings such as automatic replies"],
  ["inferenceclassification", "changes how incoming mail is sorted"],
  ["permissions", "changes who has access"],
  ["subscriptions", "sends change notifications about your data to another address"],
]);

const ROUTINE_AREAS = new Set(["messages", "mailfolders", "contacts", "contactfolders", "todo", "drive", "onenote"]);
const CALENDAR_AREAS = new Set(["events", "calendar", "calendars", "calendargroups", "calendarview"]);

export function normalizeMethod(value = "GET") {
  const method = String(value).trim().toUpperCase();
  if (!GRAPH_METHODS.includes(method)) throw new Error(`method must be one of: ${GRAPH_METHODS.join(", ")}.`);
  return method;
}

function decodeSegment(segment) {
  try { return decodeURIComponent(segment); } catch { throw new Error("path has a malformed % escape."); }
}

// Splits a Graph path or a full Graph URL (an @odata.nextLink) into its
// version, raw path and query. `origin`, when given, is the only host a full
// URL may name. Paths with . or .. segments, backslashes, control characters
// or a fragment are refused.
export function parseGraphPath(value, { origin, version, relativeOnly = false } = {}) {
  let text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new Error("path is required, for example /me/messages.");
  if (text.length > MAX_PATH_CHARS) throw new Error(`path is longer than ${MAX_PATH_CHARS} characters.`);
  if (/[\u0000-\u001f\u007f\\#]/.test(text)) throw new Error("path cannot contain control characters, backslashes or #. Percent-encode special characters in names.");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    if (relativeOnly) throw new Error("Requests inside $batch use relative paths such as /me/messages.");
    let url;
    try { url = new URL(text); } catch { throw new Error("path is not a valid Microsoft Graph address."); }
    if (url.protocol !== "https:" || url.username || url.password || (origin !== undefined && url.origin !== origin)) {
      throw new Error(`Only ${origin ?? "the signed-in cloud's Microsoft Graph"} addresses can be requested. Pass a path such as /me/messages, or an @odata.nextLink exactly as returned.`);
    }
    text = `${url.pathname}${url.search}`;
  }
  if (!text.startsWith("/")) text = `/${text}`;
  const queryStart = text.indexOf("?");
  let pathname = queryStart < 0 ? text : text.slice(0, queryStart);
  const search = queryStart < 0 ? "" : text.slice(queryStart + 1);
  const prefix = /^\/(v1\.0|beta)(?=\/|$)/i.exec(pathname);
  if (prefix) pathname = pathname.slice(prefix[0].length);
  // Escapes are decoded before splitting, so an encoded slash or dot segment
  // is judged the way the strictest reader of the path would see it.
  const segments = decodeSegment(pathname).split("/").filter(Boolean);
  if (!segments.length) throw new Error("path names no resource, for example /me/messages.");
  if (segments.some((segment) => segment === "." || segment === "..")) throw new Error("path cannot contain . or .. segments.");
  const chosen = prefix ? prefix[1].toLowerCase() : version ?? "v1.0";
  if (!GRAPH_VERSIONS.includes(chosen)) throw new Error(`version must be one of: ${GRAPH_VERSIONS.join(", ")}.`);
  return { version: chosen, pathname, search, segments };
}

// "microsoft.graph.sendMail" and "mailFolders('inbox')" name the same things
// as "sendMail" and "mailFolders".
function segmentName(segment) {
  return segment.toLowerCase().replace(/^microsoft\.graph\./, "").replace(/\(.*$/, "");
}

const read = () => ({ effect: "read", reasons: [] });
const write = () => ({ effect: "write", reasons: [] });
const outward = (reason) => ({ effect: "outward", reasons: [reason] });

// Whether a new event invites anyone. A body EDITH cannot inspect counts as
// inviting.
function invitesAttendees(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return true;
  if (!("attendees" in body)) return false;
  return !Array.isArray(body.attendees) || body.attendees.length > 0;
}

// In OneDrive path addressing (/me/drive/root:/Folder/File.docx:/content) the
// part between the colons is a file path, not Graph resource names: a folder
// called "Send" is not the send action. Works on the segments as written.
function withoutDriveFilePath(segments) {
  if (segments.length < 3 || segments[0].toLowerCase() !== "me" || segments[1].toLowerCase() !== "drive") return segments;
  const start = segments.findIndex((segment) => segment.endsWith(":"));
  if (start < 0) return segments;
  const end = segments.findIndex((segment, index) => index > start && segment.endsWith(":"));
  return [...segments.slice(0, start + 1), ...(end < 0 ? [] : segments.slice(end + 1))];
}

function classifyCalendarWrite(names, body) {
  const eventsAt = names.lastIndexOf("events");
  // A calendar or calendar group itself: create or rename.
  if (eventsAt < 0) return write();
  const below = names.length - eventsAt - 1;
  // A new event: an appointment for yourself, unless it invites someone. A
  // body EDITH cannot inspect counts as inviting.
  if (below === 0) return invitesAttendees(body) ? outward("creates a meeting and invites its attendees") : write();
  if (below === 1) return outward("changes an existing event, which can notify its attendees");
  // Reminders and attachments under an event.
  return write();
}

function classifyBatch(body) {
  const requests = body?.requests;
  if (!Array.isArray(requests) || !requests.length || requests.length > MAX_BATCH_REQUESTS) {
    throw new Error(`A $batch body needs "requests" with 1 to ${MAX_BATCH_REQUESTS} entries.`);
  }
  let effect = "read";
  const reasons = [];
  for (const request of requests) {
    if (!request || typeof request !== "object") throw new Error("Every $batch request must be an object with id, method and url.");
    const inner = classifyGraphRequest({ method: request.method, path: request.url, body: request.body }, { nested: true });
    if (RANK[inner.effect] > RANK[effect]) effect = inner.effect;
    for (const reason of inner.reasons) if (!reasons.includes(reason)) reasons.push(reason);
  }
  return { effect, reasons };
}

// { effect: "read" | "write" | "outward", reasons } for one request; throws
// when the method or path is not a valid Graph request.
export function classifyGraphRequest({ method, path, body } = {}, { nested = false } = {}) {
  const verb = normalizeMethod(method);
  const names = withoutDriveFilePath(parseGraphPath(path, { relativeOnly: nested }).segments).map(segmentName);
  const joined = `/${names.join("/")}`;
  if (joined === "/$batch") {
    if (nested || verb !== "POST") throw new Error("$batch is a top-level POST.");
    return classifyBatch(body);
  }
  if (verb === "GET") return read();
  if (verb === "POST" && READ_ONLY_POSTS.has(joined)) return read();
  if (verb === "DELETE") return outward("deletes an item");
  for (const name of names) {
    if (OUTWARD_ACTIONS.has(name)) return outward(OUTWARD_ACTIONS.get(name));
    if (SENSITIVE_PLACES.has(name)) return outward(SENSITIVE_PLACES.get(name));
  }
  if (names[0] !== "me") return outward("changes something outside your own mailbox, calendar, contacts, tasks and OneDrive");
  if (CALENDAR_AREAS.has(names[1])) return classifyCalendarWrite(names, body);
  if (ROUTINE_AREAS.has(names[1])) return write();
  if (names[1] === "outlook" && names[2] === "mastercategories") return write();
  return outward("changes a part of your account that EDITH does not treat as routine");
}
