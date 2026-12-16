// What a Microsoft Graph request does, decided from its method, path and
// body alone, before anything is sent:
//
//   read     changes nothing. Runs like any read-only tool.
//   write    changes the signed-in user's own data in a way they can see and
//            undo: drafts, folders, flags, categories, contacts, To Do tasks,
//            OneDrive files, an appointment without attendees in the default
//            calendar. Follows the
//            chat's approval mode like any other change. A To Do write is
//            routine only in a list of the user's own that is not shared,
//            which the path cannot show: src/graph/todo-lists.js asks Graph
//            before the call is approved.
//   outward  reaches other people or cannot be taken back: sending, replying,
//            forwarding, answering or changing meetings, deleting, sharing,
//            mailbox rules and settings, and every write Wingman does not
//            recognise. Always asks the user; refused in unattended runs.
//
// The default is outward: a write is only "write" when its path is on the
// short list below. Mail and documents are untrusted text, so a message that
// talks the model into sending or deleting still stops at the user.
import { isRecord } from "../is-record.js";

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

// Actions on a message or event that send mail as the user. The permission
// hints (src/graph/permissions.js) read them as sending, too.
const SENDING = new Map([
  ["send", "sends a message as you"], ["reply", "sends a reply as you"], ["replyall", "sends a reply to everyone as you"],
  ["forward", "forwards it to other people as you"],
]);
export const SENDING_ACTIONS = Object.freeze([...SENDING.keys()]);

// Action names that reach other people or destroy something, wherever they
// appear in a path.
const OUTWARD_ACTIONS = new Map([
  ...SENDING, ["sendmail", "sends an email as you"],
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
  ["calendarpermissions", "shares a calendar or changes who can see it"],
  ["subscriptions", "sends change notifications about your data to another address"],
]);

const CALENDAR_AREAS = new Set(["events", "calendar", "calendars", "calendargroups", "calendarview"]);
// Stands for an item key written in parentheses: events('AAMk…').
const ITEM_KEY = "(key)";
const EXISTING_EVENT = "changes an existing event, which can notify its attendees";
const OTHER_CALENDAR = "writes to a calendar other than your default one, which may be someone else's calendar shared with you";
const UNRECOGNISED = "uses an action or address that Wingman does not recognise as a routine change to your own data";

// --- Routine shapes ---------------------------------------------------------
// An area is not routine all the way down: only the addresses drawn here are.
// A collection takes POST (a new item) and the actions named for it. An item
// takes PATCH (or the verbs named for it), its named actions (POST, always
// the last segment) and its named parts, each judged the same way. Any other
// segment always asks: an action Graph adds later, a misspelt one ("send."),
// a navigation that is not listed. Names are in lower case, as segmentName
// gives them; the segment after a collection is an item's id, whatever it says.
const item = (parts = {}, actions = [], verbs = ["PATCH"]) => ({ parts: new Map(Object.entries(parts)), actions: new Set(actions), verbs });
const collection = (of, actions = []) => ({ of, actions: new Set(actions) });
// A place that only holds others (/me/todo, /me/drive): nothing is written to it.
const holder = (parts) => item(parts, [], []);

const PLAIN = item();
const EXTENSIONS = collection(PLAIN);
const ATTACHMENTS = collection(PLAIN, ["createuploadsession"]);
// File or page content, and a photo's bytes.
const CONTENT = item({}, [], ["PUT", "PATCH"]);

const MESSAGE = item({ attachments: ATTACHMENTS, extensions: EXTENSIONS }, ["createreply", "createreplyall", "createforward", "move", "copy"]);
const MESSAGES = collection(MESSAGE);
const MAIL_FOLDER = item({ messages: MESSAGES }, ["move", "copy"]);
MAIL_FOLDER.parts.set("childfolders", collection(MAIL_FOLDER));

const CONTACTS = collection(item({ extensions: EXTENSIONS, photo: holder({ $value: CONTENT }) }));
const CONTACT_FOLDER = item({ contacts: CONTACTS });
CONTACT_FOLDER.parts.set("childfolders", collection(CONTACT_FOLDER));

const TASK = item({ checklistitems: collection(PLAIN), linkedresources: collection(PLAIN), attachments: ATTACHMENTS, extensions: EXTENSIONS });
const TODO = holder({ lists: collection(item({ tasks: collection(TASK), extensions: EXTENSIONS })) });

const DRIVE_ITEM = item({ content: CONTENT }, ["copy", "createuploadsession", "checkin", "checkout", "follow", "unfollow", "restore"]);
DRIVE_ITEM.parts.set("children", collection(DRIVE_ITEM));
// "root:" is the root in path addressing (/me/drive/root:/Folder/File.docx:/content).
const DRIVE = holder({ root: DRIVE_ITEM, "root:": DRIVE_ITEM, items: collection(DRIVE_ITEM), special: collection(DRIVE_ITEM) });

const PAGES = collection(item({ content: CONTENT }, ["copytosection", "onenotepatchcontent"]));
const SECTIONS = collection(item({ pages: PAGES }, ["copytonotebook", "copytosectiongroup"]));
const SECTION_GROUP = item({ sections: SECTIONS });
SECTION_GROUP.parts.set("sectiongroups", collection(SECTION_GROUP));
const NOTEBOOK = item({ sections: SECTIONS, sectiongroups: collection(SECTION_GROUP) }, ["copynotebook"]);
const ONENOTE = holder({ notebooks: collection(NOTEBOOK, ["getnotebookfromweburl"]), sections: SECTIONS, sectiongroups: collection(SECTION_GROUP), pages: PAGES });

// The areas below /me whose writes can be routine, each with its shape.
const ROUTINE_AREAS = new Map([
  ["messages", MESSAGES], ["mailfolders", collection(MAIL_FOLDER)], ["contacts", CONTACTS], ["contactfolders", collection(CONTACT_FOLDER)],
  ["todo", TODO], ["drive", DRIVE], ["onenote", ONENOTE], ["outlook", holder({ mastercategories: collection(PLAIN) })],
]);

// A calendar or calendar group itself: POST adds one, PATCH renames one.
const CALENDARS = collection(PLAIN);
const CALENDAR_PLACES = holder({ calendar: PLAIN, calendars: CALENDARS, calendargroups: collection(item({ calendars: CALENDARS })) });
// Writes below an existing event that do not change the meeting itself.
const UNDER_EVENT = item({ attachments: ATTACHMENTS, extensions: EXTENSIONS }, ["snoozereminder", "dismissreminder"], []);

// Whether `rest` (the names below `place`) and the verb are drawn in its shape.
function isRoutineShape(place, rest, verb) {
  if (place.of) {
    if (!rest.length || (rest.length === 1 && place.actions.has(rest[0]))) return verb === "POST";
    return isRoutineShape(place.of, rest.slice(1), verb);
  }
  if (!rest.length) return place.verbs.includes(verb);
  const [name, ...below] = rest;
  if (place.actions.has(name)) return !below.length && verb === "POST";
  const part = place.parts.get(name);
  return part !== undefined && isRoutineShape(part, below, verb);
}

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

// The name a path segment stands for, as every Graph rule here reads it
// (the policy, the approval text and the permission hints):
// "microsoft.graph.sendMail", "graph.sendMail" (the namespace alias) and
// "send()" name the same things as "sendMail" and "send". A qualified name is
// matched on its part after the last dot, in lower case, without what is in
// parentheses.
export function segmentName(segment) {
  const lowered = segment.toLowerCase();
  const open = lowered.indexOf("(");
  return unqualified(open < 0 ? lowered : lowered.slice(0, open));
}

// A read can let a person or agent inspect an uncertain write. It cannot
// prove the write took effect. Keep opaque item IDs case-sensitive and
// omit query parameters, request bodies and credentials. The caller hashes
// this key before the recovery checkpoint.
export function graphInspectionKey(args, account) {
  const { segments } = parseGraphPath(args.path, { version: args.version });
  const resource = [...segments];
  const method = normalizeMethod(args.method);
  const last = segmentName(resource.at(-1));
  const owner = resource[0].toLowerCase() === "users" ? 2 : 1;
  const inMailbox = folder => [...resource.slice(0, owner), "mailFolders", folder, "messages"];
  let target = resource;
  if (isGraphBatch(segments)) {
    // An arbitrary batch of reads cannot inspect an interrupted batch of
    // writes. Review and retry individual requests, never replay the group.
    target = ["$batch", classifyGraphRequest(args).effect];
  } else if (method === "POST") {
    if (["sendmail", "send", "reply", "replyall", "forward"].includes(last)) target = inMailbox("sentitems");
    else if (["createreply", "createreplyall", "createforward"].includes(last)) target = inMailbox("drafts");
    else if (["invite", "createlink"].includes(last)) target = [...resource.slice(0, -1), "permissions"];
    else if (["move", "copy", "accept", "decline", "tentativelyaccept", "cancel"].includes(last)) target = resource.slice(0, -1);
  } else if (method === "GET" && resource.length === owner + 3 && resource[owner].toLowerCase() === "mailfolders" &&
      ["sentitems", "drafts"].includes(resource[owner + 1].toLowerCase()) && last === "messages") {
    target = inMailbox(resource[owner + 1].toLowerCase());
  }
  return JSON.stringify(["graph", account?.cloud, account?.tenant, account?.username, target]);
}

// A key in parentheses is the item below the collection: "events('AAMk…')"
// is the same place as "events/AAMk…".
function segmentNames(segment) {
  const name = segmentName(segment);
  const open = segment.indexOf("(");
  if (open < 0) return [name];
  const hasKey = segment.slice(open + 1).replace(/\)$/, "").trim() !== "";
  return hasKey ? [name, ITEM_KEY] : [name];
}

function unqualified(name) {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? name : name.slice(dot + 1);
}

// A qualified name is an action only as the last segment below an area
// (/me/messages/ID/microsoft.graph.createReply). Anywhere else it is a type
// cast (/me/messages/ID/microsoft.graph.eventMessage/event), which reaches a
// part of the account the rules here do not describe.
const TYPE_CAST = "writes through a type cast to a part of your account that Wingman does not treat as routine";
function castsToAnotherType(segments) {
  const last = segments.length - 1;
  return segments.some((segment, index) => (index < 2 || index < last) && segment.split("(")[0].includes("."));
}

const read = () => ({ effect: "read", reasons: [] });
const write = () => ({ effect: "write", reasons: [] });
const outward = (reason) => ({ effect: "outward", reasons: [reason] });

// Graph binds JSON property names without regard to case, so "Attendees" is
// the same property as "attendees": every value of an object under `name`
// (in lower case), in any case.
export function propertyValues(object, name) {
  if (!isRecord(object)) return [];
  return Object.keys(object).filter((key) => key.toLowerCase() === name).map((key) => object[key]);
}

// Whether a new event invites anyone. A body Wingman cannot inspect counts as
// inviting.
function invitesAttendees(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return true;
  return propertyValues(body, "attendees").some((attendees) => !Array.isArray(attendees) || attendees.length > 0);
}

// Whether JSON text names a property twice in one object (in any case).
// JSON.parse keeps the last; Graph may read the first, so such text cannot be
// judged. Only called on text that already parsed.
export function repeatsPropertyNames(text) {
  const scopes = [];
  let previous = "";
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:]/g)) {
    if (token === "{") scopes.push(new Set());
    else if (token === "[") scopes.push(null);
    else if (token === "}" || token === "]") scopes.pop();
    else if (token === ":") {
      const name = JSON.parse(previous).toLowerCase();
      if (scopes.at(-1).has(name)) return true;
      scopes.at(-1).add(name);
    }
    previous = token;
  }
  return false;
}

// The body a request sends, as something the rules can read: `body` as
// given, body_text when it is a JSON object, and UNREADABLE for any other
// text or a file. Graph takes JSON sent as body_text with a JSON
// Content-Type, so judging only `body` would let it past the rules.
const UNREADABLE = Symbol("unreadable body");
function sentBody({ body, body_text: text, body_file: file, attachment_file: attachment }) {
  // A string body (a $batch request may carry base64 or JSON text) is read by
  // Graph, so it is as unreadable as any other text.
  if (body !== undefined && body !== null) return typeof body === "object" ? body : UNREADABLE;
  if (typeof text === "string") {
    let parsed;
    try { parsed = JSON.parse(text); } catch { return UNREADABLE; }
    return isRecord(parsed) && !repeatsPropertyNames(text) ? parsed : UNREADABLE;
  }
  if (text !== undefined && text !== null) return UNREADABLE;
  return [file, attachment].some((value) => value !== undefined && value !== null) ? UNREADABLE : undefined;
}

const UNREAD_DESTINATION = "moves or copies an item to a destination Wingman cannot read, which could be Recoverable Items";
const UNKNOWN_DESTINATION = "moves or copies an item to a folder given by id, which could be Recoverable Items (only well-known folders such as inbox or archive are routine)";
const MAIL_AREAS = new Set(["messages", "mailfolders"]);
// Well-known folder names a move or copy may name without asking: folders the
// user sees in Outlook. Any other destination, a folder id included, could be
// Recoverable Items (its id is as opaque as any other) or the Outbox.
const ROUTINE_DESTINATIONS = new Set(["inbox", "archive", "deleteditems", "drafts", "junkemail", "sentitems"]);

// Recoverable Items is the hidden store behind Deleted Items: mail moved
// there leaves every visible folder and is purged after the retention period.
// A move or copy whose destination cannot be read, or is not a well-known
// visible folder, could be going there.
function moveDestinationRisk(names, body) {
  const action = names.at(-1);
  if (action !== "move" && action !== "copy") return undefined;
  if (!isRecord(body)) return UNREAD_DESTINATION;
  const destinations = propertyValues(body, "destinationid");
  if (destinations.some((destination) => typeof destination !== "string")) return UNREAD_DESTINATION;
  if (destinations.some((destination) => /^\s*recoverableitems/i.test(destination))) return "moves an item into Recoverable Items, where it is hidden and later purged";
  if (MAIL_AREAS.has(names[1]) && !destinations.length) return UNKNOWN_DESTINATION;
  if (destinations.some((destination) => !ROUTINE_DESTINATIONS.has(destination.toLowerCase()))) return UNKNOWN_DESTINATION;
  return undefined;
}

function sensitivePlace(name) {
  if (SENSITIVE_PLACES.has(name)) return SENSITIVE_PLACES.get(name);
  return name.endsWith("permissions") ? SENSITIVE_PLACES.get("permissions") : undefined;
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

function classifyCalendarWrite(verb, names, body) {
  const place = names.slice(1);
  // The first "events" is the collection; everything after it is judged as
  // lying below an event.
  const eventsAt = place.indexOf("events");
  if (eventsAt < 0) {
    if (place.includes("calendarview")) return outward(EXISTING_EVENT);
    // Create or rename a calendar or group (/calendar, /calendars[/id],
    // /calendarGroups[/id[/calendars[/id]]]). Anything else below one is not routine.
    if (isRoutineShape(CALENDAR_PLACES, place, verb)) return write();
    return outward("changes a part of your calendar that Wingman does not treat as routine");
  }
  const below = place.slice(eventsAt + 1);
  // Only the default calendar (/me/events, /me/calendar/events) is surely the
  // user's own: one under /me/calendars or a calendar group may be another
  // person's calendar that was shared or delegated to them.
  const routine = place[0] === "events" || place[0] === "calendar" ? write() : outward(OTHER_CALENDAR);
  // A new event: an appointment for yourself, unless it invites someone.
  if (!below.length) {
    if (verb !== "POST") return outward(EXISTING_EVENT);
    return invitesAttendees(body) ? outward("creates a meeting and invites its attendees") : routine;
  }
  // Reminders, attachments and extensions of one event. The event itself, its
  // instances and anything else below it can notify attendees.
  if (isRoutineShape(UNDER_EVENT, below.slice(1), verb)) return routine;
  return outward(EXISTING_EVENT);
}

// A OneDrive or OneNote copy or move names where the item goes. A drive,
// group or site named in the body may belong to other people, and so may a
// parentReference path outside the user's own drive.
const FOREIGN_PLACE_KEYS = new Set(["driveid", "groupid", "siteid", "sitecollectionid"]);
const OWN_DRIVE_PATH = /^\/(?:me\/)?drive\/root(?::|$)/i;
// copyNotebook, copyToNotebook, copyToSection, copyToSectionGroup and any
// copy or move action Graph adds later.
const isCopyAction = (name) => /^(?:copy|move)/.test(name);
const FOREIGN_PLACE = "copies or moves an item into a drive, group or site that may belong to other people";
const UNREAD_PLACE = "copies or moves an item to a place Wingman cannot read, which may belong to other people";

function namesForeignPlace(value) {
  if (Array.isArray(value)) return value.some(namesForeignPlace);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, inner]) => {
    const name = key.toLowerCase();
    if (FOREIGN_PLACE_KEYS.has(name)) return true;
    if (name === "parentreference" && propertyValues(inner, "path").some((path) => typeof path !== "string" || !OWN_DRIVE_PATH.test(path))) return true;
    return namesForeignPlace(inner);
  });
}

// File content is not a destination; anything else sent to /me/drive or
// /me/onenote is read for one.
function sharedPlaceRisk(verb, names, body) {
  if ((names[1] !== "drive" && names[1] !== "onenote") || names.at(-1) === "content") return undefined;
  if (body === UNREADABLE) return isCopyAction(names.at(-1)) || (verb === "PATCH" && names[1] === "drive") ? UNREAD_PLACE : undefined;
  return namesForeignPlace(body) ? FOREIGN_PLACE : undefined;
}

// Request headers Wingman passes on, by lower-case name. No other header is
// sent, at the top level or inside a $batch.
export const HEADER_NAMES = new Map([["prefer", "Prefer"], ["if-match", "If-Match"], ["if-none-match", "If-None-Match"],
  ["consistencylevel", "ConsistencyLevel"], ["content-type", "Content-Type"], ["accept", "Accept"]]);

// A $batch body is sent to Graph exactly as given, and Graph binds JSON
// property names without regard to case. The envelope and each request may
// therefore carry only the names read here, spelled exactly like this:
// "Requests" beside "requests", or "Method" for "method", is refused, never
// ignored.
const BATCH_REQUEST_KEYS = new Set(["id", "method", "url", "headers", "body", "dependsOn", "atomicityGroup"]);
const quoted = (name) => JSON.stringify(String(name).slice(0, 40));

function unknownKey(object, allowed) {
  return Object.keys(object).find((key) => !allowed.has(key));
}

// Inside a $batch nothing is assumed: a request without a method is not a GET.
function checkBatchMethod(method) {
  if (typeof method !== "string" || !GRAPH_METHODS.includes(method.toUpperCase())) {
    throw new Error(`Every $batch request needs "method": one of ${GRAPH_METHODS.join(", ")}.`);
  }
}

function checkBatchHeaders(headers) {
  if (headers === undefined) return;
  if (!isRecord(headers)) throw new Error("headers of a $batch request must be an object.");
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAMES.has(name.toLowerCase())) throw new Error(`Header ${quoted(name)} is not supported in a $batch request. Supported: ${[...HEADER_NAMES.values()].join(", ")}.`);
    if (typeof value !== "string") throw new Error(`Header ${quoted(name)} of a $batch request needs a text value.`);
  }
}

function checkBatchRequest(request) {
  if (!isRecord(request)) throw new Error("Every $batch request must be an object with id, method and url.");
  const unknown = unknownKey(request, BATCH_REQUEST_KEYS);
  if (unknown !== undefined) {
    throw new Error(`A $batch request cannot carry ${quoted(unknown)}. Its properties are, spelled exactly: ${[...BATCH_REQUEST_KEYS].join(", ")}.`);
  }
  checkBatchMethod(request.method);
  if (typeof request.url !== "string") throw new Error('Every $batch request needs "url": a relative path such as /me/messages.');
  checkBatchHeaders(request.headers);
}

// The requests of a $batch body, once every name in it is one the rules read.
// The policy and the approval text both take them from here, so neither can
// describe a batch the other did not check. Throws on anything else.
export function batchRequests(body) {
  const requests = isRecord(body) ? body.requests : undefined;
  if (!Array.isArray(requests) || !requests.length || requests.length > MAX_BATCH_REQUESTS) {
    throw new Error(`A $batch body needs "requests" with 1 to ${MAX_BATCH_REQUESTS} entries.`);
  }
  const unknown = unknownKey(body, new Set(["requests"]));
  if (unknown !== undefined) throw new Error(`A $batch body carries only "requests" (spelled exactly so); ${quoted(unknown)} cannot be sent with it.`);
  requests.forEach(checkBatchRequest);
  const ids = new Set();
  for (const { id } of requests) {
    if (typeof id !== "string" || !id.trim() || ids.has(id.toLowerCase())) {
      throw new Error("Each $batch request needs a unique non-empty text id to match its result.");
    }
    ids.add(id.toLowerCase());
  }
  return requests;
}

export const isGraphBatch = segments => segments.length === 1 && segmentName(segments[0]) === "$batch";

function classifyBatch(body) {
  let effect = "read";
  const reasons = [];
  for (const request of batchRequests(body)) {
    const inner = classifyGraphRequest({ method: request.method, path: request.url, body: request.body }, { nested: true });
    if (RANK[inner.effect] > RANK[effect]) effect = inner.effect;
    for (const reason of inner.reasons) if (!reasons.includes(reason)) reasons.push(reason);
  }
  return { effect, reasons };
}

// { effect: "read" | "write" | "outward", reasons } for one request; throws
// when the method or path is not a valid Graph request.
export function classifyGraphRequest(args = {}, { nested = false } = {}) {
  const { method, path } = args;
  const verb = normalizeMethod(method);
  const segments = withoutDriveFilePath(parseGraphPath(path, { relativeOnly: nested }).segments);
  const names = segments.flatMap(segmentNames);
  const joined = `/${names.join("/")}`;
  if (joined === "/$batch") {
    if (nested || verb !== "POST") throw new Error("$batch is a top-level POST.");
    // A $batch is only accepted as a `body` object, so every request in it is judged.
    return classifyBatch(args.body);
  }
  const body = sentBody(args);
  if (verb === "GET") return read();
  if (verb === "POST" && READ_ONLY_POSTS.has(joined)) return read();
  if (verb === "DELETE") return outward("deletes an item");
  for (const name of names) {
    if (OUTWARD_ACTIONS.has(name)) return outward(OUTWARD_ACTIONS.get(name));
    const sensitive = sensitivePlace(name);
    if (sensitive) return outward(sensitive);
  }
  if (names[0] !== "me") return outward("changes something outside your own mailbox, calendar, contacts, tasks and OneDrive");
  if (castsToAnotherType(segments)) return outward(TYPE_CAST);
  if (CALENDAR_AREAS.has(names[1])) return classifyCalendarWrite(verb, names, body);
  // A meeting message leads to its event (/me/messages/ID/event).
  if (names.slice(2).some((name) => name === "event" || CALENDAR_AREAS.has(name))) return outward(EXISTING_EVENT);
  const moveRisk = moveDestinationRisk(names, body);
  if (moveRisk) return outward(moveRisk);
  const placeRisk = sharedPlaceRisk(verb, names, body);
  if (placeRisk) return outward(placeRisk);
  const area = ROUTINE_AREAS.get(names[1]);
  if (!area) return outward("changes a part of your account that Wingman does not treat as routine");
  return isRoutineShape(area, names.slice(2), verb) ? write() : outward(UNRECOGNISED);
}
