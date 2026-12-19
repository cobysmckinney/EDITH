import { JOB_APPROVAL_MODES } from '../../approval-wording.js';
import { COLORS, SHAPES } from './bot-appearance.js';
import { whenFromSchedule } from './schedule-view.js';

export const BOT_STARTERS = [
  { label: 'Travel', name: 'Trip planner', look: { shape: 5, color: 3 },
    instructions: 'Compare flights and hotels for each trip. Flag tight connections and show total costs.' },
  { label: 'Writing', name: 'Writing partner', look: { shape: 7, color: 5 },
    instructions: 'Turn rough notes into clear emails and reports. Keep my tone and ask before sharing.' },
  { label: 'Research', name: 'Researcher', look: { shape: 1, color: 1 },
    instructions: 'Compare sources, summarize the evidence and link to what you found.' },
  { label: 'Inbox', name: 'Mail assistant', look: { shape: 2, color: 2 },
    instructions: 'Review new mail, flag important messages and draft replies for me to check.' },
  { label: 'Custom', name: '', instructions: '', look: { shape: 6, color: 6 } },
];

export const DEFAULT_MISSION = 'Help with requests I send here. Ask what I need before starting a task.';

// Duplicate only the profile. The new bot starts on demand, with its own
// conversation and notebook. It never inherits a schedule or permissions.
export function editorForm(entry, lookFor, duplicate = false) {
  const item = entry?.item;
  const base = { ...whenFromSchedule(null), learns: true, approvalMode: 'auto', computer: { ownFolder: true, ownBrowser: true } };
  if (!item) return { ...base, ...BOT_STARTERS[0] };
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
