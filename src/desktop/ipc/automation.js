// Scheduled tasks, task bots, and running them while Orion is closed
// (PROTOCOL.md, Bot chats). Ids, actions and fields are re-validated in main.
import { arg, method, v } from './declare.js';

const run = () => arg('id', v.string({ max: 160, nonBlank: true }));

export default [
  method('review.list', 'review-list'),
  method('review.detail', 'review-detail', { params: [run(), arg('page', v.integer({ min: 0 }), { default: 0 })], invalid: 'Invalid run.' }),
  method('review.mark', 'review-mark', { params: [run(), arg('done', v.boolean())], invalid: 'Invalid review.' }),
  method('schedule', 'schedule'),
  method('outlook.threads', 'outlook-threads', {
    params: [arg('subject', v.string({ max: 120 }))],
    invalid: 'Invalid Outlook subject.',
    notes: 'Read recent Outlook thread headers for selection. The returned choices expire and belong to this sign-in.',
  }),
  method('outlook.watch', 'outlook-watch', {
    params: [arg('choice', v.string({ nonBlank: true, max: 64 })), arg('botId', v.nullOr(v.string({ pattern: 'BOT_ID' }))),
      arg('mode', v.oneOf('reply', 'deadline')), arg('minutes', v.integer({ min: 5, max: 1440 })), arg('deadline', v.integer({ min: 1 }))],
    invalid: 'Invalid Outlook watch.',
    notes: 'Confirm a selected thread and create a bounded read-only watch. Returns the updated schedule.',
  }),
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
