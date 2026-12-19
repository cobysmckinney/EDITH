import test from "node:test";
import assert from "node:assert/strict";
import { botRosterHandles, botMentions, matchingBots, insertMention, removeMention, ORION_BOT, MAX_INVITES } from "../src/bot-mentions.js";
import { passes } from "../src/desktop/ipc/contract.js";

const bot = (num, name) => ({ id: String(num).padStart(8, "0"), name });
const inbox = bot(1, "Inbox"), research = bot(2, "Research"), desk = bot(3, "🌸 Jane’s Desk"), news = bot(4, "杭州快讯");
const peers = botRosterHandles([inbox, research, desk, news]).slice(1);
const ids = (text, members = peers) => botMentions(text, members).invited.map(member => member.id);

test("bot mentions use whole handles in first-mentioned order including non-Latin names", () => {
  assert.deepEqual(peers.map(bot => bot.handle), ["Inbox", "Research", "Jane-s-Desk", "杭州快讯"]);
  assert.deepEqual(ids("🫶 (@杭州快讯), @inbox: ask @research? Ask @Inbox again.\n@Jane-s-Desk!"),
    [news.id, inbox.id, research.id, desk.id]);
  assert.deepEqual(ids("Reach @Orion and @Inbox"), [inbox.id]);
  assert.deepEqual(ids("@Orion!", [ORION_BOT].map(member => ({ ...member, handle: member.name }))), ["main"]);
  assert.deepEqual(ids("@Inbox-2 @Inbox_2026 @Inbox.com @Inbox/name @Inbox@research @Inbox2 @Inbox~bad"), []);
});

test("commands, addresses, escapes, URLs, quotations and pasted code don't invite bots", () => {
  for (const text of ["    /learn @Inbox", "/continue Check @Inbox", "user@Inbox user@Inbox.gov https://test/@Inbox",
    "\\@Inbox and '@Inbox' >@Inbox", "> @Inbox\n  > ask @Research", "\x60do @Inbox\x60 @Research.test",
    "\x60\x60\x60js\n @Research\n\x60\x60\x60", "~~~\n@Research\n~~~", "![@Inbox](file)", "(@Research.gov/abc)"]) {
    assert.deepEqual(ids(text), [], text);
  }
  assert.deepEqual(ids("\x60\x60\x60txt\n@Inbox\n\x60\x60\x60\n@Research."), [research.id]);
});

test("duplicate, punctuation-only and reserved names get usable stable handles", () => {
  const copy = bot(5, "INBOX"), other = bot(6, "Orion"), blank = bot(7, "💫"), slug = bot(8, "Inbox~00000001");
  const bots = [inbox, copy, other, blank, slug];
  const roster = botRosterHandles(bots);
  assert.equal(new Set(roster.map(member => member.handle.toLowerCase())).size, roster.length);
  assert.deepEqual(ids("@Inbox", roster), []);
  assert.deepEqual(ids("@Orion @Inbox~00000001 @INBOX~00000005 @Orion~00000006 @bot @Inbox-00000001", roster),
    ["main", inbox.id, copy.id, other.id, blank.id, slug.id]);
  assert.deepEqual(botRosterHandles(bots.reverse()).slice(1).reverse(), roster.slice(1));
});

test("picker follows the caret, skips prior invitations and removes repeated mentions together", () => {
  const draft = "🌐 @Inbox and @re for @Inbox please";
  const selection = botMentions(draft, peers, draft.indexOf("@re") + 3);
  assert.equal(draft.slice(selection.active.start, selection.active.end), "@re");
  assert.deepEqual(matchingBots(peers, selection).map(bot => bot.id), [research.id]);
  assert.equal(removeMention(draft, selection.invited[0]).text, "🌐 and @re for please");
  assert.equal(botMentions(draft, peers, draft.length).active, null);
  assert.equal(matchingBots(peers, botMentions("@Inbox @", peers, 8)).length, peers.length - 1);
  assert.equal(matchingBots(peers, botMentions("@Inbox", peers, 6))[0].id, inbox.id);
  assert.equal(botMentions("/learn @", peers, 8).active, null);
  assert.equal(botMentions("me@", peers, 3).active, null);
});

test("typed prefixes come first and toolbar insertion preserves the suffix and caret", () => {
  const roster = botRosterHandles([bot(5, "Writing"), research]);
  assert.deepEqual(matchingBots(roster, botMentions("@r", roster, 2)).map(bot => bot.name), ["Research", "Orion", "Writing"]);
  const marker = insertMention("Check here.", { start: 6, end: 6 });
  assert.deepEqual(marker, { text: "Check @ here.", caret: 7 });
  const { active } = botMentions(marker.text, peers, marker.caret);
  assert.deepEqual(insertMention(marker.text, active, "Inbox"), { text: "Check @Inbox here.", caret: 13 });
  assert.deepEqual(insertMention("Ask @in, please", { start: 4, end: 7 }, "Inbox"), { text: "Ask @Inbox, please", caret: 10 });
  assert.deepEqual(insertMention("Hi", { start: 2, end: 2 }), { text: "Hi @", caret: 4 });
});

test("a toolbar invite leaves code and quoted examples intact", () => {
  for (const [text, offset] of [["> @Inbox says this", 0], ["\x60\x60\x60js\n@Inbox\n\x60\x60\x60", 6],
    ["Use \x60@Inbox\x60", 8], ["   ~~~\n@Inbox\n~~~", 1]]) {
    const marker = insertMention(text, { start: offset, end: offset });
    const { active, invited } = botMentions(marker.text, peers, marker.caret);
    assert.ok(active);
    assert.deepEqual(invited, [], "a quoted example must never become an invitation");
    const next = insertMention(marker.text, active, research.name);
    assert.equal(next.text, "@Research\n" + text);
    assert.deepEqual(ids(next.text), [research.id]);
  }
  const marker = insertMention("Discuss .pdf files", { start: 8, end: 8 });
  assert.equal(marker.text, "Discuss @ .pdf files");
  assert.ok(botMentions(marker.text, peers, marker.caret).active);
});

test("removing all of a bot's mentions maps both ends of a selection to the remaining text", () => {
  const text = "Hi @Inbox with @Research and @Inbox later";
  const target = botMentions(text, peers).invited[0];
  const kept = "Hi with @Research and later";
  for (const [from, to, start, end] of [[0, 0, 0, 0], [4, 7, 3, 3], [2, 12, 2, 5],
    [10, 14, 3, 7], [20, 33, 13, 22], [text.length, text.length, kept.length, kept.length]]) {
    assert.deepEqual(removeMention(text, target, from, to), { text: kept, start, end });
  }
  const long = "@Inbox ".repeat(12000) + "👋";
  const { invited } = botMentions(long, peers);
  assert.deepEqual(removeMention(long, invited[0], long.length), { text: "👋", start: 2, end: 2 });
});

test("only distinct, bounded bot ids cross the bridge", () => {
  const valid = ids => passes(["botInvites", MAX_INVITES], ids);
  assert.equal(valid(["main", inbox.id]), true);
  for (const list of [null, {}, "", ["@Inbox"], [inbox], [[], []], ["main", "main"], ["main", ...peers.map(bot => bot.id)]]) {
    assert.equal(valid(list), false);
  }
});
