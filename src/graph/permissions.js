// Which delegated permission a Microsoft Graph request needs, for the areas
// Wingman knows, so a request the sign-in cannot make is answered here with the
// permission's name instead of by a 403 the model has to interpret.
//
// The table follows the "Permissions" section of each API's page in
// Microsoft's reference (learn.microsoft.com/graph/api): the first permission
// of a need is the least privileged one listed there, the rest are the other
// grants that page accepts and that the naming rules below do not derive.
// It only ever says "missing" when nothing granted satisfies the need; an
// area that is not listed is left for Microsoft Graph to judge.
//
// Nothing here grants anything: a permission is added only by the user, on
// Microsoft's consent page in their browser.

// "Wingman can ...", in the user's words. Shown in Settings and in results.
const DESCRIPTIONS = new Map(Object.entries({
  "User.Read": "see your name and profile",
  "User.ReadBasic.All": "look up people in your organization by name and address",
  "Mail.ReadBasic": "read your mail, except message bodies and attachments",
  "Mail.Read": "read your mail",
  "Mail.ReadWrite": "read and organize your mail and write drafts",
  "Mail.Send": "send mail as you",
  "Mail.Read.Shared": "read your mail and mailboxes shared with you",
  "Mail.ReadWrite.Shared": "read and organize your mail and mailboxes shared with you",
  "Mail.Send.Shared": "send mail as you or from a shared mailbox",
  "MailboxSettings.Read": "read your mailbox settings and inbox rules",
  "MailboxSettings.ReadWrite": "read and change your mailbox settings and inbox rules",
  "Calendars.ReadBasic": "see when you are busy, without event details",
  "Calendars.Read": "read your calendar",
  "Calendars.ReadWrite": "read and change your calendar",
  "Calendars.Read.Shared": "read your calendar and calendars shared with you, and find meeting times",
  "Calendars.ReadWrite.Shared": "read and change your calendar and calendars shared with you",
  "Contacts.Read": "read your contacts",
  "Contacts.ReadWrite": "read and change your contacts",
  "Contacts.Read.Shared": "read your contacts and contacts shared with you",
  "Contacts.ReadWrite.Shared": "read and change your contacts and contacts shared with you",
  "Tasks.Read": "read your To Do tasks",
  "Tasks.ReadWrite": "read and change your To Do tasks",
  "Files.Read": "read your OneDrive files",
  "Files.ReadWrite": "read and change your OneDrive files",
  "Files.Read.All": "read every file you can open, including shared and SharePoint files",
  "Files.ReadWrite.All": "read and change every file you can open, including shared and SharePoint files",
  "Sites.Read.All": "read the SharePoint sites and lists you can open",
  "Sites.ReadWrite.All": "read and change the SharePoint sites and lists you can open",
  "Notes.Create": "see the names of your OneNote notebooks and add pages",
  "Notes.Read": "read your OneNote notebooks",
  "Notes.ReadWrite": "read and change your OneNote notebooks",
  "People.Read": "see the people you work with most",
  "People.Read.All": "see the people your colleagues work with most",
  "Chat.ReadBasic": "see the names and members of your Teams chats",
  "Chat.Read": "read your Teams chats",
  "Chat.ReadWrite": "read your Teams chats and write in them",
  "ChatMessage.Send": "send Teams chat messages as you",
  "Team.ReadBasic.All": "see the teams you belong to",
  "ChannelMessage.Read.All": "read the messages in your teams' channels",
}).map(([name, description]) => [name.toLowerCase(), description]));

// What a permission lets Wingman do, in plain words, or "" for one not listed.
export function permissionDescription(name) {
  return DESCRIPTIONS.get(String(name ?? "").toLowerCase()) ?? "";
}

// Granted permissions as plain phrases for display. A permission this table
// does not know keeps its name.
export function describePermissions(names = []) {
  return names.filter((name) => typeof name === "string" && name).map((name) => permissionDescription(name) || name);
}

// --- Which grants satisfy a need --------------------------------------------

const ACCESS_RANK = { readbasic: 1, read: 2, readwrite: 3, manage: 4, fullcontrol: 5 };
const REACH_RANK = { "": 0, shared: 1, all: 2 };

function parts(name) {
  const [resource = "", access = "", ...reach] = String(name).toLowerCase().split(".");
  return { resource, access, reach: reach.join(".") };
}

// Whether holding `held` is enough where `needed` is asked for: the same
// permission, or one for the same resource with at least its access
// (ReadWrite covers Read) and at least its reach (.All covers .Shared, which
// covers the user's own). Anything else (Send, Create, Selected) only by name.
export function covers(held, needed) {
  const have = parts(held);
  const need = parts(needed);
  if (have.resource !== need.resource) return false;
  if (have.access === need.access && have.reach === need.reach) return true;
  if (!(have.access in ACCESS_RANK) || !(need.access in ACCESS_RANK) || !(have.reach in REACH_RANK) || !(need.reach in REACH_RANK)) return false;
  return ACCESS_RANK[have.access] >= ACCESS_RANK[need.access] && REACH_RANK[have.reach] >= REACH_RANK[need.reach];
}

// --- The table --------------------------------------------------------------

// A need: the least privileged permission, then other grants that satisfy it.
const need = (permission, ...also) => ({ permission, also });

// Each area: what a read needs, what a change needs, and what the actions
// that send (send, reply, forward) need where that differs from a change.
const MAIL = { read: need("Mail.Read", "Mail.ReadBasic"), write: need("Mail.ReadWrite"), sending: need("Mail.Send") };
const SETTINGS = { read: need("MailboxSettings.Read"), write: need("MailboxSettings.ReadWrite") };
// Forwarding an event needs no more than reading it.
const CALENDAR = { read: need("Calendars.Read", "Calendars.ReadBasic"), write: need("Calendars.ReadWrite"), sending: need("Calendars.Read") };
const CONTACTS = { read: need("Contacts.Read"), write: need("Contacts.ReadWrite") };
// Legacy and narrower grants Microsoft also accepts for files.
const FILES = {
  read: need("Files.Read", "Sites.Read.All", "Group.Read.All", "Files.Read.Selected", "Files.ReadWrite.Selected", "Files.ReadWrite.AppFolder"),
  write: need("Files.ReadWrite", "Sites.ReadWrite.All", "Group.ReadWrite.All", "Files.ReadWrite.Selected", "Files.ReadWrite.AppFolder"),
};

// Below /me (or /users/{the signed-in user}).
const OWN_AREAS = new Map(Object.entries({
  messages: MAIL, mailfolders: MAIL, sendmail: { write: MAIL.sending },
  mailboxsettings: SETTINGS,
  events: CALENDAR, calendar: CALENDAR, calendars: CALENDAR, calendargroups: CALENDAR, calendarview: CALENDAR,
  findmeetingtimes: { read: need("Calendars.Read.Shared") },
  contacts: CONTACTS, contactfolders: CONTACTS,
  todo: { read: need("Tasks.Read"), write: need("Tasks.ReadWrite") },
  drive: FILES, drives: FILES,
  onenote: { read: need("Notes.Read", "Notes.Create"), write: need("Notes.ReadWrite", "Notes.Create") },
  people: { read: need("People.Read") },
  joinedteams: { read: need("Team.ReadBasic.All", "TeamSettings.Read.All", "User.Read.All", "Directory.Read.All") },
}));

// Below /users/{someone else}: a mailbox, calendar or contacts they shared
// with the signed-in user, or a shared mailbox.
const SHARED_MAIL = { read: need("Mail.Read.Shared"), write: need("Mail.ReadWrite.Shared"), sending: need("Mail.Send.Shared") };
const SHARED_CALENDAR = { read: need("Calendars.Read.Shared"), write: need("Calendars.ReadWrite.Shared"), sending: need("Calendars.Read.Shared") };
const SHARED_CONTACTS = { read: need("Contacts.Read.Shared"), write: need("Contacts.ReadWrite.Shared") };
const SHARED_AREAS = new Map(Object.entries({
  messages: SHARED_MAIL, mailfolders: SHARED_MAIL, sendmail: { write: SHARED_MAIL.sending },
  events: SHARED_CALENDAR, calendar: SHARED_CALENDAR, calendars: SHARED_CALENDAR, calendargroups: SHARED_CALENDAR, calendarview: SHARED_CALENDAR,
  contacts: SHARED_CONTACTS, contactfolders: SHARED_CONTACTS,
  people: { read: need("People.Read.All") },
}));

const SENDING = new Set(["send", "reply", "replyall", "forward"]);

// "microsoft.graph.sendMail" and "send()" name the same things as "sendMail" and "send".
const segmentName = (segment) => segment.toLowerCase().replace(/^microsoft\.graph\./, "").replace(/\(.*$/, "");

// Teams chats: listing them needs less than reading what was said.
function chatNeed(names, reading) {
  const messages = names.includes("messages");
  if (reading) return messages ? need("Chat.Read") : need("Chat.Read", "Chat.ReadBasic");
  return messages ? need("ChatMessage.Send", "Chat.ReadWrite", "Group.ReadWrite.All") : null;
}

function areaNeed(areas, names, reading) {
  const area = areas.get(names[0]);
  if (!area) return null;
  if (reading) return area.read ?? null;
  return (SENDING.has(names.at(-1)) ? area.sending : null) ?? area.write ?? null;
}

// The signed-in user's own data, as `names` below /me.
function ownNeed(names, reading) {
  if (names[0] === "chats") return chatNeed(names, reading);
  // Inbox rules live below a mail folder but are mailbox settings.
  if (names.includes("messagerules")) return reading ? SETTINGS.read : SETTINGS.write;
  return areaNeed(OWN_AREAS, names, reading);
}

// Whose data /users/{id} names: "own", "other", or "" when that cannot be told.
function userKind(id, account) {
  const known = [account?.username, account?.objectId].filter((value) => typeof value === "string" && value).map((value) => value.toLowerCase());
  if (!known.length || !id) return "";
  return known.includes(id.toLowerCase()) ? "own" : "other";
}

// The permission a request needs: { permission, also, shared } or null when
// its area is not in the table. `segments` is the request's decoded path,
// `effect` what src/graph/policy.js says it does, `account` the signed-in
// user's { username, objectId }.
export function requiredPermission({ segments = [], effect } = {}, account) {
  const names = segments.map(segmentName);
  const reading = effect === "read";
  const [root, ...rest] = names;
  if (root === "me") return ownNeed(rest, reading);
  if (root === "chats") return chatNeed(rest, reading);
  if (root === "sites") return reading ? need("Sites.Read.All", "Sites.Selected", "Files.Read.All") : need("Sites.ReadWrite.All", "Sites.Selected", "Files.ReadWrite.All");
  if (root === "teams") return reading && rest.includes("channels") && rest.includes("messages") ? need("ChannelMessage.Read.All", "Group.Read.All") : null;
  if (root !== "users" || rest.length < 2) return null;
  const kind = userKind(segments[1], account);
  if (kind === "own") return ownNeed(rest.slice(1), reading);
  if (kind !== "other") return null;
  const found = areaNeed(SHARED_AREAS, rest.slice(1), reading);
  return found ? { ...found, shared: true } : null;
}

// Whether a sign-in with `granted` cannot make a request with this need. An
// unknown grant (nothing recorded) is never "lacking": Graph decides.
export function lacksPermission(granted, required) {
  if (!required || !Array.isArray(granted) || !granted.length) return false;
  const accepted = [required.permission, ...required.also];
  return !granted.some((held) => accepted.some((name) => covers(held, name)));
}
