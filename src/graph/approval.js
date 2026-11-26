// What the user reads before approving a Microsoft 365 change: the request,
// why it asks, who it reaches and what it says. For an action on an existing
// message or event (send this draft, delete that meeting) the item itself is
// looked up, so the user approves real recipients and a real subject instead
// of an opaque id.
import { htmlToText } from "../web.js";
import { classifyGraphRequest, normalizeMethod, parseGraphPath } from "./policy.js";

const MAX_BODY_PREVIEW = 1_200;
const MAX_JSON_PREVIEW = 1_500;
const MAX_PEOPLE = 20;
const LOOKUP_TIMEOUT_MS = 8_000;
const LOOKUPS = {
  messages: { select: "subject,from,toRecipients,ccRecipients,bccRecipients,bodyPreview,isDraft", describe: describeMessage },
  events: { select: "subject,start,end,organizer,attendees,location", describe: describeEvent },
};

const clip = (value, limit) => { const text = String(value ?? "").replace(/\s+/g, " ").trim(); return text.length > limit ? `${text.slice(0, limit)}…` : text; };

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

function describeMessage(message = {}) {
  const text = bodyText(message.body) || message.bodyPreview || "";
  return [
    ...(message.from ? people("From", [message.from]) : []),
    ...people("To", message.toRecipients), ...people("Cc", message.ccRecipients), ...people("Bcc", message.bccRecipients),
    ...(typeof message.subject === "string" ? [`Subject: ${clip(message.subject, 200)}`] : []),
    ...(Array.isArray(message.attachments) && message.attachments.length ? [`Attachments: ${message.attachments.length}`] : []),
    ...(text ? [`Text: ${clip(text, MAX_BODY_PREVIEW)}`] : []),
  ];
}

const when = (moment) => moment?.dateTime ? `${clip(moment.dateTime, 40)}${moment.timeZone ? ` ${clip(moment.timeZone, 60)}` : ""}` : "";

function describeEvent(event = {}) {
  const start = when(event.start);
  const end = when(event.end);
  return [
    ...(typeof event.subject === "string" ? [`Subject: ${clip(event.subject, 200)}`] : []),
    ...(start || end ? [`When: ${start || "?"} to ${end || "?"}`] : []),
    ...(event.location?.displayName ? [`Where: ${clip(event.location.displayName, 120)}`] : []),
    ...(event.organizer ? people("Organizer", [event.organizer]) : []),
    ...people("Attendees", event.attendees),
    ...(bodyText(event.body) ? [`Text: ${clip(bodyText(event.body), MAX_BODY_PREVIEW)}`] : []),
  ];
}

const looksLikeMessage = (body) => ["toRecipients", "ccRecipients", "bccRecipients"].some((field) => field in body);
const looksLikeEvent = (body) => ["start", "end", "attendees"].some((field) => field in body);

// Lines describing what the request itself carries.
function describeBody(args) {
  if (typeof args.body_file === "string") return [`Uploads the local file: ${clip(args.body_file, 300)}`];
  if (typeof args.attachment_file === "string") return [`Attaches the local file: ${clip(args.attachment_file, 300)}`];
  if (typeof args.body_text === "string") return [`Text: ${clip(args.body_text, MAX_BODY_PREVIEW)}`];
  const body = args.body;
  if (!body || typeof body !== "object") return [];
  if (body.message && typeof body.message === "object") return describeMessage(body.message);
  if (looksLikeMessage(body)) return [...describeMessage(body), ...(typeof body.comment === "string" ? [`Comment: ${clip(body.comment, MAX_BODY_PREVIEW)}`] : [])];
  if (looksLikeEvent(body)) return describeEvent(body);
  if (typeof body.comment === "string" && Object.keys(body).length === 1) return [`Comment: ${clip(body.comment, MAX_BODY_PREVIEW)}`];
  return [clip(JSON.stringify(body, null, 1), MAX_JSON_PREVIEW)];
}

// The message or event a path acts on: { kind, path }, or null.
function actedOnItem(segments) {
  for (const kind of Object.keys(LOOKUPS)) {
    const at = segments.findLastIndex((segment) => segment.toLowerCase() === kind);
    if (at >= 0 && segments.length > at + 1) return { kind, path: `/${segments.slice(0, at + 2).map(encodeURIComponent).join("/")}` };
  }
  return null;
}

async function describeTarget(segments, lookup) {
  const item = actedOnItem(segments);
  if (!item || typeof lookup !== "function") return [];
  const { select, describe } = LOOKUPS[item.kind];
  try {
    const found = await lookup({ method: "GET", path: item.path, query: { $select: select } }, AbortSignal.timeout(LOOKUP_TIMEOUT_MS));
    if (!found?.data) return [`(The ${item.kind === "events" ? "event" : "message"} could not be loaded to show it here${found?.error ? `: ${clip(found.error, 160)}` : "."})`];
    const draft = found.data.isDraft === true ? " (a draft)" : "";
    return [`Acts on this ${item.kind === "events" ? "event" : `message${draft}`}:`, ...describe(found.data).map((line) => `  ${line}`)];
  } catch { return ["(The item could not be loaded to show it here.)"]; }
}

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
  const body = describeBody(args);
  const target = effect === "outward" ? await describeTarget(segments, lookup) : [];
  if (body.length || target.length) lines.push("", ...body, ...target);
  return { approval_text: lines.join("\n") };
}
