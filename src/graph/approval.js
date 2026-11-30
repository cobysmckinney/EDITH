// What the user reads before approving a Microsoft 365 change: the request,
// why it asks, who it reaches and what it says. For an action on an existing
// message or event (send this draft, delete that meeting) the item itself is
// looked up, so the user approves real recipients and a real subject instead
// of an opaque id.
import { htmlToText } from "../web.js";
import { classifyGraphRequest, normalizeMethod, parseGraphPath, repeatsPropertyNames } from "./policy.js";

const MAX_BODY_PREVIEW = 1_200;
const MAX_JSON_PREVIEW = 1_500;
// Inside a $batch every request gets its own, shorter, description.
const BATCH_PREVIEW = { text: 400, json: 300 };
const FULL_PREVIEW = { text: MAX_BODY_PREVIEW, json: MAX_JSON_PREVIEW };
const MAX_ATTACHMENTS = 10;
const LOOKUP_TIMEOUT_MS = 8_000;
// A message is asked for with its text body and the names of its attachments,
// so a draft is approved for what it really says and carries.
const LOOKUPS = {
  messages: {
    select: "subject,from,toRecipients,ccRecipients,bccRecipients,body,bodyPreview,isDraft,hasAttachments",
    expand: "attachments($select=name,size)", headers: { Prefer: 'outlook.body-content-type="text"' }, describe: describeMessage,
  },
  events: { select: "subject,start,end,organizer,attendees,location", describe: describeEvent },
};

const flat = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const clip = (value, limit) => { const text = flat(value); return text.length > limit ? `${text.slice(0, limit)}…` : text; };

// A text line that says so when it shows only the beginning.
function textLine(label, value, limit) {
  const text = flat(value);
  if (text.length <= limit) return `${label}: ${text}`;
  return `${label} (the first ${limit.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} characters): ${text.slice(0, limit)}…`;
}

// Graph binds JSON property names without regard to case, as the policy
// reads them: "ToRecipients" is the same property as "toRecipients". `field`
// is the first value under a name; `fields` every one, for a body that names
// a property twice in different case.
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const fields = (object, name) => (isObject(object) ? Object.keys(object).filter((key) => key.toLowerCase() === name).map((key) => object[key]) : []);
const field = (object, name) => fields(object, name)[0];

// Who a message or meeting reaches, as written in a request or read from
// Graph. Every recipient is listed in full: a long list or a long address is
// never shortened, and an entry Wingman cannot read is shown as it was given.
const RECIPIENT_FIELDS = new Map([
  ["torecipients", "To"], ["ccrecipients", "Cc"], ["bccrecipients", "Bcc"], ["replyto", "Reply-To"], ["attendees", "Attendees"],
]);

function person(entry) {
  const mailbox = field(entry, "emailaddress");
  const address = field(mailbox, "address") ?? field(entry, "address");
  const name = field(mailbox, "name") ?? field(entry, "name");
  if (typeof address !== "string" || !flat(address)) return JSON.stringify(entry);
  return typeof name === "string" && flat(name) && flat(name) !== flat(address) ? `${flat(name)} <${flat(address)}>` : flat(address);
}

function people(label, list) {
  if (list === undefined || list === null || (Array.isArray(list) && !list.length)) return [];
  if (!Array.isArray(list)) return [`${label}: ${JSON.stringify(list)}`];
  return [`${label}: ${list.map(person).join(", ")}`];
}

// Every recipient field anywhere in a body, whatever the case of its name,
// so none is left out of the approval or cut off with a long preview.
function recipientLines(value) {
  if (Array.isArray(value)) return value.flatMap(recipientLines);
  if (!isObject(value)) return [];
  return Object.entries(value).flatMap(([key, inner]) => {
    const label = RECIPIENT_FIELDS.get(key.toLowerCase());
    return label ? people(label, inner) : recipientLines(inner);
  });
}

function bodyText(body) {
  if (typeof body === "string") return body;
  const content = field(body, "content");
  if (typeof content !== "string") return "";
  return String(field(body, "contenttype")).toLowerCase() === "html" ? htmlToText(content).text : content;
}

function byteSize(bytes) {
  if (bytes < 1_000) return `${bytes} bytes`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function attachmentName(attachment) {
  const given = field(attachment, "name");
  const bytes = field(attachment, "contentbytes");
  const name = typeof given === "string" && given.trim() ? clip(given, 120) : "(unnamed)";
  const size = Number.isFinite(field(attachment, "size")) ? field(attachment, "size")
    : typeof bytes === "string" ? Math.floor(bytes.length * 3 / 4) : null;
  return size === null ? name : `${name} (${byteSize(size)})`;
}

// What a message carries besides its text. `hasAttachments` alone (the names
// could not be listed) still says that something is attached.
function attachmentLines(message) {
  const list = fields(message, "attachments").filter(Array.isArray).flat();
  if (!list.length) return field(message, "hasattachments") === true ? ["Attachments: yes (their names could not be listed)"] : [];
  const more = list.length > MAX_ATTACHMENTS ? ` +${list.length - MAX_ATTACHMENTS} more` : "";
  return [`Attachments: ${list.slice(0, MAX_ATTACHMENTS).map(attachmentName).join(", ")}${more}`];
}

// `recipients` replaces the message's own recipient lines when the caller
// has listed them already.
function describeMessage(message = {}, limits = FULL_PREVIEW, recipients = recipientLines(message)) {
  const text = bodyText(field(message, "body")) || field(message, "bodypreview") || "";
  const from = field(message, "from");
  const subject = field(message, "subject");
  return [
    ...(from ? people("From", [from]) : []),
    ...recipients,
    ...(typeof subject === "string" ? [`Subject: ${clip(subject, 200)}`] : []),
    ...attachmentLines(message),
    ...(flat(text) ? [textLine("Text", text, limits.text)] : []),
  ];
}

const when = (moment) => {
  const dateTime = field(moment, "datetime");
  const timeZone = field(moment, "timezone");
  return dateTime ? `${clip(dateTime, 40)}${timeZone ? ` ${clip(timeZone, 60)}` : ""}` : "";
};

function describeEvent(event = {}, limits = FULL_PREVIEW, recipients = recipientLines(event)) {
  const start = when(field(event, "start"));
  const end = when(field(event, "end"));
  const subject = field(event, "subject");
  const where = field(field(event, "location"), "displayname");
  const organizer = field(event, "organizer");
  const text = bodyText(field(event, "body"));
  return [
    ...(typeof subject === "string" ? [`Subject: ${clip(subject, 200)}`] : []),
    ...(start || end ? [`When: ${start || "?"} to ${end || "?"}`] : []),
    ...(where ? [`Where: ${clip(where, 120)}`] : []),
    ...(organizer ? people("Organizer", [organizer]) : []),
    ...recipients,
    ...(flat(text) ? [textLine("Text", text, limits.text)] : []),
  ];
}

const hasField = (body, names) => Object.keys(body).some((key) => names.includes(key.toLowerCase()));
const looksLikeMessage = (body) => hasField(body, ["torecipients", "ccrecipients", "bccrecipients", "replyto"]);
const looksLikeEvent = (body) => hasField(body, ["start", "end", "attendees"]);
const commentLine = (body, limits) => {
  const comment = field(body, "comment");
  return typeof comment === "string" && flat(comment) ? [textLine("Comment", comment, limits.text)] : [];
};

// body_text that is a JSON object is what Graph reads, so it is described
// like `body`. Other text that names recipients is shown in full: a long
// preview must not cut them off.
function describeBodyText(text, limits) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { /* plain text */ }
  if (isObject(parsed) && !repeatsPropertyNames(text)) return describeObject(parsed, limits);
  if (/recipients|replyto|attendees/i.test(text)) return [`Text (shown in full: it names recipients): ${flat(text)}`];
  return [textLine("Text", text, limits.text)];
}

function describeObject(body, limits) {
  // Every recipient in the body comes first and in full, wherever it is.
  const recipients = recipientLines(body);
  // Reply and forward carry a comment beside (or instead of) the message.
  const message = fields(body, "message").find(isObject);
  if (message) return [...describeMessage(message, limits, recipients), ...commentLine(body, limits)];
  if (looksLikeMessage(body)) return [...describeMessage(body, limits, recipients), ...commentLine(body, limits)];
  if (looksLikeEvent(body)) return describeEvent(body, limits, recipients);
  if (Object.keys(body).length === 1 && commentLine(body, limits).length) return commentLine(body, limits);
  return [...recipients, clip(JSON.stringify(body, null, 1), limits.json)];
}

// Lines describing what the request itself carries.
function describeBody(args, limits = FULL_PREVIEW) {
  if (typeof args.body_file === "string") return [`Uploads the local file: ${clip(args.body_file, 300)}`];
  if (typeof args.attachment_file === "string") return [`Attaches the local file: ${clip(args.attachment_file, 300)}`];
  if (typeof args.body_text === "string") return describeBodyText(args.body_text, limits);
  const body = args.body;
  if (!body || typeof body !== "object") return [];
  if (Array.isArray(body)) return [...recipientLines(body), clip(JSON.stringify(body, null, 1), limits.json)];
  return describeObject(body, limits);
}

// The message or event a path acts on: { kind, path }, or null. The item is
// the segment after the collection, or a key in parentheses on it:
// messages/AAMk… and messages('AAMk…') are the same message.
function actedOnItem(segments) {
  for (const kind of Object.keys(LOOKUPS)) {
    const at = segments.findLastIndex((segment) => segment.toLowerCase().replace(/\(.*$/, "") === kind);
    if (at < 0) continue;
    const keyed = /\([^)]+\)$/.test(segments[at]);
    if (!keyed && segments.length <= at + 1) continue;
    return { kind, path: `/${segments.slice(0, at + (keyed ? 1 : 2)).map(encodeURIComponent).join("/")}` };
  }
  return null;
}

const lookupArgs = (path, { select, expand, headers }, withExpand) => ({
  method: "GET", path, query: { $select: select, ...(expand && withExpand ? { $expand: expand } : {}) }, ...(headers ? { headers } : {}),
});

// Reads the item. When Graph rejects the request for the attachment list
// (400, 501), the item is read again without it: the message still shows,
// with `hasAttachments`.
async function lookUpItem(item, lookup) {
  const fields = LOOKUPS[item.kind];
  const found = await lookup(lookupArgs(item.path, fields, true), AbortSignal.timeout(LOOKUP_TIMEOUT_MS));
  if (found?.data || !fields.expand || (found?.status !== 400 && found?.status !== 501)) return found;
  const plain = await lookup(lookupArgs(item.path, fields, false), AbortSignal.timeout(LOOKUP_TIMEOUT_MS));
  return plain?.data ? plain : found;
}

async function describeTarget(segments, lookup, limits = FULL_PREVIEW) {
  const item = actedOnItem(segments);
  if (!item || typeof lookup !== "function") return [];
  try {
    const found = await lookUpItem(item, lookup);
    if (!found?.data) return [`(The ${item.kind === "events" ? "event" : "message"} could not be loaded to show it here${found?.error ? `: ${clip(found.error, 160)}` : "."})`];
    const draft = found.data.isDraft === true ? " (a draft)" : "";
    return [`Acts on this ${item.kind === "events" ? "event" : `message${draft}`}:`, ...LOOKUPS[item.kind].describe(found.data, limits).map((line) => `  ${line}`)];
  } catch { return ["(The item could not be loaded to show it here.)"]; }
}

// One request of a $batch: its own line, and for a request that always asks,
// why, what it carries and the item it acts on.
async function describeBatchRequest(request, index, lookup) {
  const args = { method: request.method, path: request.url, body: request.body };
  const { effect, reasons } = classifyGraphRequest(args, { nested: true });
  const lines = [`Request ${index + 1}: ${normalizeMethod(request.method)} ${clip(request.url, 200)}`];
  if (effect !== "outward") return lines;
  const { segments } = parseGraphPath(request.url, { relativeOnly: true });
  const detail = [...describeBody(args, BATCH_PREVIEW), ...await describeTarget(segments, lookup, BATCH_PREVIEW)];
  return [...lines, ...reasons.map((reason) => `  Always asks: ${reason}`), ...detail.map((line) => `  ${line}`)];
}

const isBatch = (segments) => segments.length === 1 && segments[0].toLowerCase() === "$batch";

// { approval_text } for a graph_request call. `lookup(args, signal)` reads
// one item from Graph and resolves a tool result; it is only used for
// requests that always ask.
export async function graphApprovalDetail(args = {}, { lookup } = {}) {
  const method = normalizeMethod(args.method);
  const { segments, version } = parseGraphPath(args.path, { version: args.version });
  const { effect, reasons } = classifyGraphRequest(args);
  const lines = [`Microsoft 365: ${method} ${clip(args.path, 300)}${version === "beta" ? " (beta)" : ""}`];
  for (const reason of reasons) lines.push(`Always asks: ${reason}`);
  if (args.query && typeof args.query === "object" && Object.keys(args.query).length) lines.push(`Query: ${clip(JSON.stringify(args.query), 300)}`);
  if (isBatch(segments)) {
    const requests = await Promise.all(args.body.requests.map((request, index) => describeBatchRequest(request, index, lookup)));
    lines.push("", ...requests.flat());
    return { approval_text: lines.join("\n") };
  }
  const body = describeBody(args);
  const target = effect === "outward" ? await describeTarget(segments, lookup) : [];
  if (body.length || target.length) lines.push("", ...body, ...target);
  return { approval_text: lines.join("\n") };
}
