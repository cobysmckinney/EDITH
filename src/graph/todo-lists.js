// Whether a routine To Do write reaches other people (#920).
//
// Lists shared with the user sit under /me/todo/lists beside their own, so
// the path alone cannot tell them apart (src/graph/policy.js judges paths
// only). A write to a list someone else owns, or to one that is shared, is
// seen by other people, so it always asks, the same rule as the calendar
// one for a calendar other than the default. Before such a write, Graph is
// asked about each list it changes: only a list the user owns that is not
// shared stays routine. A list that cannot be checked counts as shared.
import { batchRequests, normalizeMethod, parseGraphPath, segmentName } from "./policy.js";

export const SHARED_LIST = "writes to a To Do list that is shared with other people or owned by someone else";
export const UNCHECKED_LIST = "writes to a To Do list that Wingman could not confirm is yours alone, which may be shared with other people";
const LOOKUP_TIMEOUT_MS = 8_000;

// The key written in parentheses, lists('AAMk…') or lists(AAMk…), or null
// when it is written in any other way.
function keyIn(segment) {
  const open = segment.indexOf("(");
  const key = segment.slice(open + 1, -1).trim();
  const quoted = /^'([^']*)'$/.exec(key);
  if (quoted) return quoted[1] || null;
  return /^[^'=,()]+$/.test(key) ? key : null;
}

// The lists one request changes: the id after /me/todo/lists, null for one
// Wingman cannot read. A new list (POST /me/todo/lists) is the user's own.
function listsChangedBy(method, path, nested, version) {
  if (normalizeMethod(method) === "GET") return [];
  const { segments } = parseGraphPath(path, { relativeOnly: nested, version });
  const names = segments.map(segmentName);
  if (names[0] !== "me" || names[1] !== "todo" || names[2] !== "lists") return [];
  if (segments[2].endsWith(")") && segments[2].includes("(")) return [keyIn(segments[2])];
  return segments.length > 3 ? [segments[3]] : [];
}

// The To Do lists a request writes to, for the request and every request of
// a $batch, each once. null stands for a list named in a way Wingman cannot
// read. Throws, as the policy does, on a request that is not valid.
export function todoListsWritten(args = {}) {
  const { segments } = parseGraphPath(args.path, { version: args.version });
  const lists = segments.length === 1 && segments[0].toLowerCase() === "$batch"
    ? batchRequests(args.body).flatMap((request) => listsChangedBy(request.method, request.url, true))
    : listsChangedBy(args.method ?? "GET", args.path, false, args.version);
  return [...new Set(lists)];
}

// Whether Graph says the list is the user's own and not shared.
const isPrivateList = (data) => data?.isOwner === true && data?.isShared === false;

// Why a write to these lists always asks, or null when every list is the
// user's own and not shared. lookup(args, signal) reads from Graph and
// resolves a tool result ({ status, data } or { error }).
export async function todoListReason(args, { lookup, signal } = {}) {
  let lists;
  try { lists = todoListsWritten(args); } catch { return null; }
  if (!lists.length) return null;
  if (typeof lookup !== "function") return UNCHECKED_LIST;
  for (const id of lists) {
    if (id === null) return UNCHECKED_LIST;
    let found;
    try {
      const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
      found = await lookup({ method: "GET", path: `/me/todo/lists/${encodeURIComponent(id)}`, query: { $select: "isOwner,isShared" } },
        signal ? AbortSignal.any([signal, timeout]) : timeout);
    } catch (error) {
      if (signal?.aborted) throw error;
      return UNCHECKED_LIST;
    }
    if (isPrivateList(found?.data)) continue;
    const data = found?.data;
    return data && (data.isOwner === false || data.isShared === true) ? SHARED_LIST : UNCHECKED_LIST;
  }
  return null;
}
