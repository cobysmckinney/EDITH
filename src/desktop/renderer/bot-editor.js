import { JOB_APPROVAL_MODES } from '../../approval-wording.js';
import { MAX_NAME_CHARS } from '../../schedule-spec.js';
import { botNameKey } from '../../bot-mentions.js';
import { COLORS, SHAPES, colorHex } from './bot-appearance.js';
import { scheduleFrom, whenFromSchedule } from './schedule-view.js';
import { BRIEF_REQUEST } from './briefing.js';

const custom = { label: 'Custom', name: '', instructions: '', look: { shape: 6, color: 6 } };

// Live messages show paperclips. A restored HISTORY message can include
// the saved attachment description and inline file contents.
export function repeatDraft(request) {
  const text = request.text;
  const at = text.search(/(?:^|\r?\n)(?:📎 |ATTACHED FILES \(copies saved by )/u);
  const instructions = (at < 0 ? text : text.slice(0, at)).trim();
  const needsContext = at >= 0 || /\b(?:this|that|these|those|attached|above|previous|earlier|same as|it|them)\b/i.test(instructions);
  return { instructions, name: instructions.split(/\r?\n/)[0].slice(0, 64).toWellFormed(), needsContext, attached: at >= 0 };
}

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
    starter: { icon: 'clock', label: 'Today’s brief', text: BRIEF_REQUEST },
    instructions: 'Give me a short daily brief. Lead with today’s priorities, then meetings, deadlines and messages that need a reply. Link to the sources you used and flag anything you couldn’t check.' },
  custom,
];

// Suggest a distinct face and @handle without changing any saved bot.
const faceKey = ({ shape, color }) => `${shape.base ?? shape}:${colorHex(color)}`;

export function starterProfiles(profiles, lookFor) {
  const names = new Set(profiles.map(bot => botNameKey(bot.name)));
  const used = new Set(profiles.map(bot => faceKey(lookFor(bot.id))));
  const reserved = new Set([...used, ...BOT_STARTERS.map(bot => faceKey(bot.look))]);
  return BOT_STARTERS.map(starter => {
    let { name, look } = starter;
    for (let n = 2; name && names.has(botNameKey(name)); n++) name = `${starter.name} ${n}`;
    if (used.has(faceKey(look))) {
      look = unusedFace(look, reserved);
      reserved.add(faceKey(look));
    }
    return { ...starter, look, name };
  });
}

// Rotate both choices together, shifting the palette once per pass so
// every shape and color combination is reachable.
function unusedFace({ shape, color }, reserved) {
  for (let pass = 0; pass < COLORS.length; pass++) {
    for (let step = 1; step <= SHAPES.length; step++) {
      const look = { shape: (shape + step) % SHAPES.length, color: (color + step + pass) % COLORS.length };
      if (!reserved.has(faceKey(look))) return look;
    }
  }
  return { shape, color };
}

export function briefingTask(form) {
  if (form.label !== 'Briefing' || form.daily === false) return null;
  return { name: 'Daily brief', schedule: scheduleFrom({ kind: 'daily', time: form.time }), approvalMode: 'auto',
    prompt: BRIEF_REQUEST };
}

export const DEFAULT_MISSION = 'Help with requests I send here. Ask what I need before starting a task.';

// Duplicate only the profile. The new bot starts on demand, with its own
// conversation and notebook. It never inherits a schedule or permissions.
export function editorForm(entry, lookFor, duplicate = false, starters = BOT_STARTERS) {
  const item = entry?.item;
  const base = { ...whenFromSchedule(null), learns: true, approvalMode: 'auto', computer: { ownFolder: true, ownBrowser: true } };
  if (!item) return { ...base, ...starters.find(option => option.label === custom.label) };
  const look = lookFor(item.id);
  if (duplicate) return { ...base, look, name: item.name.slice(0, MAX_NAME_CHARS - ' copy'.length).toWellFormed() + ' copy', instructions: item.mission, approvalMode: 'auto' };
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
