// What the Copy actions put on the clipboard: the source Markdown of a reply,
// and a whole conversation as Markdown (the user's messages and the answers,
// not the work steps, reasoning or notices). Pure; unit-tested in Node.
import { splitTurn } from './turns.js';
import { isReplyRole } from '../../ui-roles.js';

const joinTexts = entries => entries.map(entry => String(entry.text ?? '').trim()).filter(Boolean).join('\n\n');

// A reply's answer: the text after its last step or reasoning block.
export function replyMarkdown(entries) {
  return joinTexts(splitTurn(entries ?? []).answer.filter(entry => isReplyRole(entry.role)));
}

// Roles outside a run that are part of the conversation, and how they are headed.
const SPEAKERS = { YOU: 'You', HISTORY: 'You', 'RUN REPORT': 'Run report' };

// groups: the chat's turn groups (chat.groups). author: who replies.
export function conversationMarkdown(groups, { author = 'Wingman' } = {}) {
  const parts = [];
  for (const group of groups ?? []) {
    if (group.turnId) {
      const answer = replyMarkdown(group.entries);
      if (answer) parts.push(`### ${author}\n\n${answer}`);
      continue;
    }
    const entry = group.entry ?? {};
    const speaker = isReplyRole(entry.role) ? author : SPEAKERS[entry.role];
    const text = String(entry.text ?? '').trim();
    if (speaker && text) parts.push(`### ${speaker}\n\n${text}`);
  }
  return parts.join('\n\n');
}
