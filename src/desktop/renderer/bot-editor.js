import { JOB_APPROVAL_MODES } from '../../approval-wording.js';
import { COLORS, SHAPES } from './bot-appearance.js';
import { scheduleFrom, whenFromSchedule } from './schedule-view.js';

const custom = { label: 'Custom', name: '', instructions: '', look: { shape: 6, color: 6 } };

export const BOT_STARTERS = [
  { label: 'Inbox', name: 'Inbox', look: { shape: 2, color: 2 },
    starter: { icon: 'check', label: 'Prioritize mail', text: 'Which recent messages need a reply today? List them by urgency, with a link to each. Leave my inbox unchanged.' },
    instructions: 'Review new mail, flag important messages and draft replies for me to check.' },
  { label: 'Writing', name: 'Writing', look: { shape: 7, color: 5 },
    starter: { icon: 'pencil', label: 'Polish a draft', text: 'Make this clearer while keeping my tone. Give me a draft to review.\n\n' },
    instructions: 'Turn rough notes into clear emails and reports. Keep my tone and ask before sharing.' },
  { label: 'Research', name: 'Research', look: { shape: 1, color: 1 },
    starter: { icon: 'search', label: 'Compare sources', text: 'Where do reliable sources agree or disagree on the following topic? Include links.\n\n' },
    instructions: 'Compare sources, summarize the evidence and link to what you found.' },
  { label: 'Briefing', name: 'Briefing', look: { shape: 9, color: 4 },
    starter: { icon: 'clock', label: 'Today’s brief', text: 'Give me today’s brief using my connected sources. Flag anything you couldn’t check. Leave my calendar and messages unchanged.' },
    instructions: 'Give me a short daily brief. Lead with today’s priorities, then meetings, deadlines and messages that need a reply. Link to the sources you used and flag anything you couldn’t check.' },
  custom,
];

export function briefingTask(form) {
  if (form.label !== 'Briefing' || form.daily === false) return null;
  return { name: 'Daily brief', schedule: scheduleFrom({ kind: 'daily', time: form.time }), approvalMode: 'ask',
    prompt: 'Prepare today’s brief using my instructions and connected sources. Read and summarize only. Do not send messages or make changes.' };
}

export const DEFAULT_MISSION = 'Help with requests I send here. Ask what I need before starting a task.';

// Duplicate only the profile. The new bot starts on demand, with its own
// conversation and notebook. It never inherits a schedule or permissions.
export function editorForm(entry, lookFor, duplicate = false) {
  const item = entry?.item;
  const base = { ...whenFromSchedule(null), learns: true, approvalMode: 'auto', computer: { ownFolder: true, ownBrowser: true } };
  if (!item) return { ...base, ...custom };
  const look = lookFor(item.id);
  if (duplicate) return { ...base, look, name: item.name.slice(0, 75) + ' copy', instructions: item.mission, approvalMode: 'ask' };
  const bot = entry.type === 'bot';
  return { ...whenFromSchedule(item.schedule), look, name: item.name, learns: bot,
    instructions: (bot ? item.mission : item.prompt) ?? '',
    approvalMode: JOB_APPROVAL_MODES.includes(item.approvalMode) ? item.approvalMode : base.approvalMode };
}

export function randomLook({ shape, color }) {
  const another = (current, length) => (current + 1 + Math.floor(Math.random() * (length - 1))) % length;
  const index = typeof color === 'string' ? COLORS.findIndex(([, hex]) => hex === color) : color;
  return { shape: another(shape.base ?? shape, SHAPES.length), color: index < 0 ? Math.floor(Math.random() * COLORS.length) : another(index, COLORS.length) };
}
