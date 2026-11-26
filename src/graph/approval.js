// What the user reads before approving a Microsoft 365 change: the request,
// why it asks, who it reaches and what it says. For an action on an existing
// message or event (send this draft, delete that meeting) the item itself is
// looked up, so the user approves real recipients and a real subject instead
// of an opaque id.
import { htmlToText } from "../web.js";
import { classifyGraphRequest, normalizeMethod, parseGraphPath } from "./policy.js";

const MAX_BODY_PREVIEW = 1_200;
const MAX_JSON_PREVIEW = 1_500;
// Inside a $batch every request gets its own, shorter, description.
const BATCH_PREVIEW = { text: 400, json: 300 };
const FULL_PREVIEW = { text: MAX_BODY_PREVIEW, json: MAX_JSON_PREVIEW };
const MAX_PEOPLE = 20;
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

function person(entry) {
  const address = entry?.emailAddress?.address ?? entry?.address;
  const name = entry?.emailAddress?.name ?? entry?.name;
  if (typeof address !== "string" || !address) return typeof name === "string" ? clip(name, 80) : "";
  return typeof name === "string" && name && name !== address ? `${clip(name, 80)} <${clip(address, 120)}>` : clip(address, 120);
}

function people(label, list) {
  if (!Array.isArray(list) || !list.length) return [];
  const names = list.slice(0, MAX_PEOPLE).map(person).filter(Boolean);
  const more = list.length > MAX_PEOPLE ? ` +${list.length - MAX_PEOPLE} more` : "";
  return names.length ? [`${label}: ${names.join(", ")}${more}`] : [];
}

function bodyText(body) {
  if (typeof body === "string") return body;
  if (typeof body?.content !== "string") return "";
  return String(body.contentType).toLowerCase() === "html" ? htmlToText(body.content).text : body.content;
}

function byteSize(bytes) {
  if (bytes < 1_000) return `${bytes} bytes`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function attachmentName(attachment) {
  const name = typeof attachment?.name === "string" && attachment.name.trim() ? clip(attachment.name, 120) : "(unnamed)";
  const size = Number.isFinite(attachment?.size) ? attachment.size
    : typeof attachment?.contentBytes === "string" ? Math.floor(attachment.contentBytes.length * 3 / 4) : null;
  return size === null ? name : `${name} (${byteSize(size)})`;
}

// What a message carries besides its text. `hasAttachments` alone (the names
// could not be listed) still says that something is attached.
function attachmentLines(message) {
  const list = Array.isArray(message.attachments) ? message.attachments : [];
  if (!list.length) return message.hasAttachments === true ? ["Attachments: yes (their names could not be listed)"] : [];
  const more = list.length > MAX_ATTACHMENTS ? ` +${list.length - MAX_ATTACHMENTS} more` : "";
  return [`Attachments: ${list.slice(0, MAX_ATTACHMENTS).map(attachmentName).join(", ")}${more}`];
}

function describeMessage(message = {}, limits = FULL_PREVIEW) {
  const text = bodyText(message.body) || message.bodyPreview || "";
  return [
    ...(message.from ? people("From", [message.from]) : []),
    ...people("To", message.toRecipients), ...people("Cc", message.ccRecipients), ...people("Bcc", message.bccRecipients),
    ...(typeof message.subject === "string" ? [`Subject: ${clip(message.subject, 200)}`] : []),
    ...attachmentLines(message),
    ...(flat(text) ? [textLine("Text", text, limits.text)] : []),
  ];
}

const when = (moment) => moment?.dateTime ? `${clip(moment.dateTime, 40)}${moment.timeZone ? ` ${clip(moment.timeZone, 60)}` : ""}` : "";

function describeEvent(event = {}, limits = FULL_PREVIEW) {
  const start = when(event.start);
  const end = when(event.end);
  return [
    ...(typeof event.subject === "string" ? [`Subject: ${clip(event.subject, 200)}`] : []),
    ...(start || end ? [`When: ${start || "?"} to ${end || "?"}`] : []),
    ...(event.location?.displayName ? [`Where: ${clip(event.location.displayName, 120)}`] : []),
    ...(event.organizer ? people("Organizer", [event.organizer]) : []),
    ...people("Attendees", event.attendees),
    ...(flat(bodyText(event.body)) ? [textLine("Text", bodyText(event.body), limits.text)] : []),
  ];
}

const looksLikeMessage = (body) => ["toRecipients", "ccRecipients", "bccRecipients"].some((field) => field in body);
const looksLikeEvent = (body) => ["start", "end", "attendees"].some((field) => field in body);
const commentLine = (body, limits) => typeof body.comment === "string" && flat(body.comment) ? [textLine("Comment", body.comment, limits.text)] : [];

// Lines describing what the request itself carries.
function describeBody(args, limits = FULL_PREVIEW) {
  if (typeof args.body_file === "string") return [`Uploads the local file: ${clip(args.body_file, 300)}`];
  if (typeof args.attachment_file === "string") return [`Attaches the local file: ${clip(args.attachment_file, 300)}`];
  if (typeof args.body_text === "string") return [textLine("Text", args.body_text, limits.text)];
  const body = args.body;
  if (!body || typeof body !== "object") return [];
  // Reply and forward carry a comment beside (or instead of) the message.
  if (body.message && typeof body.message === "object") return [...describeMessage(body.message, limits), ...commentLine(body, limits)];
  if (looksLikeMessage(body)) return [...describeMessage(body, limits), ...commentLine(body, limits)];
  if (looksLikeEvent(body)) return describeEvent(body, limits);
  if (typeof body.comment === "string" && Object.keys(body).length === 1) return commentLine(body, limits);
  return [clip(JSON.stringify(body, null, 1), limits.json)];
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
