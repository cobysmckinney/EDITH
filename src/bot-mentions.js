// Only an ordinary message from the composer can invite bots. Both sides
// of the desktop bridge resolve exactly the same words before sharing it.
export const ORION_BOT = Object.freeze({ id: "main", name: "Orion", enabled: true });
export const MAX_INVITES = 4;

const keyOf = text => text.normalize("NFKC").toLowerCase();
const handleOf = name => Array.from(name.normalize("NFKC").replace(/[^\p{L}\p{N}\p{M}_]+/gu, "-"))
  .slice(0, 40).join("").replace(/^-|-$/g, "") || "bot";

// A suggested display name should also leave its @handle free.
export const botNameKey = name => keyOf(handleOf(name));

// Reserve ~ for duplicate names, so a bot named "Inbox-1" can't take
// another's handle. Renaming or reordering a duplicate never swaps them.
export function botRosterHandles(bots) {
  const members = [ORION_BOT, ...(bots ?? [])].map(({ id, name }) => ({ id, name, handle: handleOf(name) }));
  const counts = new Map();
  for (const { handle } of members) {
    const key = keyOf(handle);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const member of members) {
    if (member.id !== ORION_BOT.id && counts.get(keyOf(member.handle)) > 1) member.handle += "~" + member.id;
  }
  return members;
}

// Keep original UTF-16 offsets for the textarea. Skip code and quoted
// lines. A handle is a whole word, never part of a URL or email address.
function* tokens(text) {
  let fence = "", offset = 0;
  for (const line of text.split("\n")) {
    const marker = /^\s*(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
    } else if (!fence && !/^\s*>/.test(line)) {
      let ticks = "";
      for (const match of line.matchAll(/(\x60+)|(?:^|[\s(,])@([\p{L}\p{M}\p{N}_~-]*)/gu)) {
        if (match[1]) {
          if (!ticks || ticks === match[1]) ticks = ticks ? "" : match[1];
          continue;
        }
        const end = match.index + match[0].length;
        if (ticks || (end < line.length && !/^[\s,;:!?)…。，、！？]|^\.(?![\p{L}\p{N}_-])/u.test(line.slice(end)))) continue;
        yield { start: offset + end - match[2].length - 1, end: offset + end, word: match[2] };
      }
    }
    offset += line.length + 1;
  }
}

export function botMentions(text, peers, caret = -1) {
  const invited = new Map();
  let active = null;
  if (peers.length && text.includes("@") && !text.trimStart().startsWith("/")) {
    const byHandle = new Map(peers.map(bot => [keyOf(bot.handle), bot]));
    for (const token of tokens(text)) {
      if (caret > token.start && caret <= token.end) active = token;
      const bot = byHandle.get(keyOf(token.word));
      if (!bot) continue;
      if (!invited.has(bot.id)) invited.set(bot.id, { ...bot, tokens: [] });
      invited.get(bot.id).tokens.push(token);
    }
  }
  return { invited: [...invited.values()], active };
}

export function matchingBots(peers, { active, invited }) {
  if (!active) return [];
  const query = keyOf(active.word);
  const exact = invited.find(member => member.tokens.includes(active));
  if (exact) return [exact];
  if (invited.length >= MAX_INVITES) return [];
  const matches = peers.filter(bot => !invited.some(other => other.id === bot.id) &&
    (keyOf(bot.handle).includes(query) || keyOf(bot.name).includes(query)));
  const starts = bot => Number(keyOf(bot.handle).startsWith(query));
  return matches.sort((a, b) => starts(b) - starts(a));
}

// Complete the whole token at the cursor. Keep the rest of the draft in
// place, including any punctuation or existing space after the handle.
export function insertMention(text, { start, end }, handle = "") {
  const before = text.slice(0, start), after = text.slice(end);
  const prefix = before && !/[\s(,]$/u.test(before) ? " @" : "@";
  const head = before + prefix + handle;
  const tail = (handle || after) && !/^[\s,;:!?)]|^\.(?![\p{L}\p{N}_-])/u.test(after) ? " " + after : after;
  const next = head + tail;
  if (!handle) {
    // The toolbar must not break a fence or unquote a line. If the picker
    // wouldn't open here, put the invitation above the original message.
    const line = text.slice(before.lastIndexOf("\n") + 1);
    if (!/^[^\S\n]*(?:>|\x60{3}|~{3})/.test(line)) {
      for (const token of tokens(next)) {
        if (token.end === head.length) return { text: next, caret: head.length };
        if (token.end > head.length) break;
      }
    }
    return { text: "@\n" + text, caret: 1 };
  }
  return { text: next, caret: head.length + Number(tail.startsWith(" ")) };
}

// One pass over the original offsets, even for a long pasted message.
// A selection endpoint inside a removed handle lands at that handle's start.
export function removeMention(text, { tokens }, from = 0, to = from) {
  const parts = [];
  let offset = 0, left = from, right = to;
  for (const { start, end } of tokens) {
    parts.push(text.slice(offset, start));
    offset = end + Number(text[end] === " ");
    left -= Math.max(0, Math.min(from, offset) - start);
    right -= Math.max(0, Math.min(to, offset) - start);
  }
  parts.push(text.slice(offset));
  return { text: parts.join(""), start: left, end: right };
}
