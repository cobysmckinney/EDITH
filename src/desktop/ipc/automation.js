// Scheduled tasks, task bots, and running them while Orion is closed
// (PROTOCOL.md, Bot chats). Ids, actions and fields are re-validated in main.
import { arg, method, v } from './declare.js';

const run = () => arg('id', v.string({ max: 160, nonBlank: true }));

export default [
  method('review.list', 'review-list'),
  method('review.detail', 'review-detail', { params: [run()], invalid: 'Invalid run.' }),
  method('review.mark', 'review-mark', { params: [run(), arg('done', v.boolean())], invalid: 'Invalid review.' }),
  method('schedule', 'schedule'),
  method('createScheduledTask', 'schedule-create', { params: [arg('fields')] }),
  // action payload: the task's fields for 'edit'; main re-validates them.
  method('scheduleAction', 'schedule-action', {
    params: [arg('id', v.string()), arg('action', v.string()), arg('payload', null, { default: null })],
    invalid: 'Invalid scheduled task action.',
  }),
  method('bots.view', 'bots'),
  method('bots.create', 'bot-create', { params: [arg('fields')] }),
  // Only the host knows the folder. Null refers to Orion's workspace.
  method('bots.openFolder', 'bot-folder', {
    params: [arg('id', v.nullOr(v.string({ pattern: 'BOT_ID' })))], invalid: 'Invalid bot.',
  }),
  method('bots.action', 'bot-action', {
    params: [arg('id', v.string()), arg('action', v.string()), arg('payload', null, { default: null })],
    invalid: 'Invalid bot action.',
  }),
  // The bot's notebook versions, newest first, with diffs.
  method('bots.notebookHistory', 'bot-notebook-history', {
    params: [arg('id', v.string({ pattern: 'BOT_ID' }))],
    invalid: 'Invalid bot.',
  }),
  // Shows the chat with a bot; resolves its ChatSummary.
  method('bots.chat', 'bot-chat', {
    params: [arg('id', v.string({ pattern: 'BOT_ID' }))],
    invalid: 'Invalid bot.',
  }),
];
