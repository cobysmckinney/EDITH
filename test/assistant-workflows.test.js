import test from 'node:test';
import assert from 'node:assert/strict';
import { waitingNow } from '../src/desktop/renderer/waiting-now.js';
import { browserViewOf } from '../src/desktop/renderer/browser-panel-view.js';
import { createChat, applyChatEvent } from '../src/desktop/renderer/chat-store.js';
import { restoredRequest } from '../src/desktop/renderer/turns.js';
import { BOT_STARTERS, briefingTask, repeatDraft } from '../src/desktop/renderer/bot-editor.js';
import { BRIEF_REQUEST, briefParts, briefDraft } from '../src/desktop/renderer/briefing.js';

test('Waiting now tracks live prompt and tab identities independently of saved run outcomes', () => {
  const a = 'chat-aaaaaaaaaaaa', b = 'chat-bbbbbbbbbbbb', c = 'chat-cccccccccccc';
  const chats = [
    { id: a, title: 'Invoice', status: 'awaiting_approval', promptKind: 'confirm', promptSince: 20 },
    { id: b, botId: '12345678', status: 'awaiting_approval', promptKind: 'ask_user', promptSince: 10 },
    { id: c, status: 'working', browserWait: 'handoff' },
    { id: 'done', status: 'done' }, { id: 'failed', status: 'error' },
  ];
  const bots = [{ id: '12345678', name: 'Research' }];
  const tab = { chat: c, tab: 't1', kind: 'handoff', since: 15 };
  const { waitingTabs } = browserViewOf({ tabs: [], waitingTabs: [
    { ...tab, reason: 'private', url: 'https://private.invalid/' },
    { ...tab, kind: 'unknown' }, { ...tab, tab: '' }, { ...tab, chat: 'invalid' },
  ] });
  assert.deepEqual(waitingTabs, [tab]);
  const live = waitingNow(chats, bots, waitingTabs);
  assert.deepEqual(live.map(row => [row.bot, row.reason, row.since]), [
    ['Research', 'Needs your answer', 10], ['Orion', 'Needs you in its browser', 15], ['Orion', 'Needs approval', 20],
  ]);
  assert.equal(live[1].chatId, c);
  assert.equal(live[1].tab, 't1');
  chats[1].status = 'working';
  assert.deepEqual(waitingNow(chats, bots, waitingTabs), live.slice(1));
  assert.deepEqual(waitingNow(chats, bots, []), live.slice(2));
  const more = waitingNow(chats, bots, [tab, { ...tab, tab: 't2', kind: 'dialog' }]);
  assert.equal(new Set(more.map(row => row.key)).size, 3);
  chats[0].promptSince = 30;
  assert.notEqual(waitingNow(chats, bots, [])[0].key, live[2].key);
});

test('repeat takes the original user request only, leaving prior messages, answers, approvals and follow-ups behind', () => {
  const say = (role, text) => ({ type: 'message', entry: { role, text } });
  const events = [say('HISTORY', 'Old conversation'), { type: 'run-start', seq: 4 },
    say('YOU', 'Summarize my inbox'), say('YOU', 'An unrelated correction'), say('ORION', 'Here is private mail'),
    { type: 'finished', outcome: 'Finished' }];
  const chat = events.reduce((current, event) => applyChatEvent(current, event), createChat('a'));
  assert.deepEqual(repeatDraft(chat.turns['turn-4'].request), {
    instructions: 'Summarize my inbox', name: 'Summarize my inbox', needsContext: false, attached: false,
  });
  assert.equal(repeatDraft({ text: 'Do the same as before with this file.' }).needsContext, true);
  for (const text of ['Report\n\n📎 expense.csv', 'Report\r\n\r\nATTACHED FILES (copies saved by Orion)\r\nPrivate spreadsheet']) {
    const draft = repeatDraft({ text });
    assert.deepEqual(draft, { instructions: 'Report', name: 'Report', needsContext: true, attached: true });
  }
});

test('a restored multi-step answer can repeat the right request without crossing host notices', () => {
  const roles = ['HISTORY', 'ORION', 'TOOL HISTORY', 'ORION', 'HISTORY', 'ORION', 'RUN REPORT', 'ORION'];
  const chat = roles.reduce((current, role, id) => applyChatEvent(current, {
    type: 'message', entry: { id, role, text: String(id) },
  }), createChat('a'));
  const repeat = chat.groups.map((_, index) => restoredRequest(chat.groups, index)?.text ?? null);
  assert.deepEqual(repeat, [null, null, '0', null, '4', null, null]);
});

test('daily briefs keep source links, check times, updated meeting times and gaps with the right items', () => {
  const starter = BOT_STARTERS.find(item => item.label === 'Briefing');
  assert.equal(starter.starter.text, BRIEF_REQUEST);
  assert.equal(briefingTask({ ...starter, time: '08:00' }).prompt, BRIEF_REQUEST);
  assert.match(BRIEF_REQUEST, /sent replies.*latest time.*omit cancellations and resolved commitments/);
  const text = [
    'Run report · 08:09', '## Decide today', '- None', '## Meeting prep',
    '- Rescheduled to 14:30. [Agenda](https://example.org/meeting) · Checked 2026-12-01 08:02',
    '## Waiting on others', '- Overdue [quote](https://example.org/quote) · Checked 2026-12-01 08:04',
    '  Draft: Could you send the revised quote?', '## Could not check', '- Shared calendar unavailable.',
  ].join('\n');
  const parts = briefParts(text);
  const items = parts.filter(part => part.item);
  assert.equal(items.length, 2);
  assert.ok(items.every(part => part.source && part.checked));
  assert.match(items[0].item, /14:30/);
  assert.match(items[1].item, /Overdue.*example.org\/quote/);
  assert.match(items[1].draft, /revised quote/);
  assert.match(parts[0].text, /Run report/);
  assert.match(parts.at(-1).text, /calendar unavailable/);
  const draft = briefDraft(items[1].item, items[1].draft);
  assert.match(draft, /Do not create a mailbox draft, send anything/);
  assert.doesNotMatch(draft, /14:30|Agenda/);
});

test('briefs distinguish a dated check from a negative statement, ambiguous time or invalid date', () => {
  const checked = field => briefParts(`## Decide today\n- The inbox · ${field}\n## Meeting prep\nNone\n## Waiting on others\nNone`)[1].checked;
  assert.equal(checked('**Checked** 2028-02-29 23:59.'), true);
  for (const field of ['Not checked since 09:30', 'Not checked 2026-12-01 09:30', 'Checked 09:30',
    'Checked 2027-02-29 09:30', 'Checked 2027-01-01 24:01', 'Checked 2027-01-01 14:60',
    'Checked 2027-01-01 04:30 PM', 'Unverified meeting time 2027-01-01 14:30']) assert.equal(checked(field), false, field);
});

test('ordinary replies stay intact and missing coverage is visible', () => {
  const text = '## Decide today\n- An item\n## Meeting prep\nNone\n## Waiting on others\nNone';
  const parts = briefParts(text);
  assert.equal(parts[1].source, false);
  assert.equal(parts[1].checked, false);
  assert.match(parts.at(-1).text, /not reported/);
  for (const normal of ['Decide today', '## Waiting on others\n## Decide today', '```\n' + text + '\n```',
    'a'.repeat(50000) + text, text + '\n## Meeting prep']) assert.equal(briefParts(normal), null);
});
