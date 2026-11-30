// Main-process boundary for in-flight follow-ups and side questions. Never
// log the text.
import { MAX_SIDE_QUESTION_CHARS } from '../agent/side-question.js';

const MAX_FOLLOW_UP_CHARS = 50000;

export function validateTaskCorrection(taskId, text, activeId, busy) {
  if (!busy || typeof taskId !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(taskId) || taskId !== activeId ||
      typeof text !== 'string' || !text.trim() || text.length > MAX_FOLLOW_UP_CHARS) {
    throw new Error('Invalid task update or no matching in-flight task.');
  }
  return text.trim();
}

// The agent keeps one unread follow-up per task: a newer one replaces it. So
// a follow-up sent while an earlier one is still unread carries that one's
// text too, and neither is lost. pending: the task's update on record.
export function combineFollowUps(pending, taskId, text) {
  if (pending?.status !== 'received' || pending.taskId !== taskId || typeof pending.text !== 'string' || !pending.text.trim()) return text;
  const combined = `${pending.text.trim()}\n\n${text}`;
  if (combined.length > MAX_FOLLOW_UP_CHARS) {
    throw new Error('Your unread follow-ups are too long to send together. Wait until Wingman has read the earlier one, then send this one.');
  }
  return combined;
}

// A side question (/btw): one line of bounded text.
export function validateSideQuestion(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('Type a question after /btw.');
  if (text.trim().length > MAX_SIDE_QUESTION_CHARS) throw new Error(`A side question can be at most ${MAX_SIDE_QUESTION_CHARS} characters.`);
  return text.trim();
}
