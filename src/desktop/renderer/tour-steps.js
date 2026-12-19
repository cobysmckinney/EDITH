// The feature tour: what each step points at and says, and which steps to
// show. One list serves both tours. The tour is four steps (#755): the message
// box, watching Wingman work, answering it, and the sidebar. First launch
// offers it on the welcome screen and never starts it by itself. After an
// update, the steps whose `since` is newer than the release whose tour was
// last seen show as "What's new".
//
// To announce a feature in a release: add a step with `since` set to the
// first release of its line, in three parts: '27.2.0' for Wingman 27.2
// (src/update/version-scheme.js; a test checks the form). Nightlies toward
// it (27.2.0-beta.20270415) show the step already, since the suffix is
// ignored. `target` is a CSS selector; a step whose
// target is missing (or has no `target`) shows as a centred card. `area` says
// where the target lives, so the app can open or close the sidebar for it.
// Every place has a labelled row in the sidebar (nav-view.js), so no target
// is hidden in a menu; a step about something in a chat's "⋯" menu or the
// attach menu points at the button that opens it.
// `newsOnly` steps appear only in "What's new", not in the tour. A step
// with `since: BASELINE` is in the tour and never in "What's new".

import { versionLine } from '../../update/version-scheme.js';

export const BASELINE = '1.0.0';

export const TOUR_STEPS = [
  { id: 'rename', since: '5.5.0', newsOnly: true, area: 'sidebar', target: '.sidebar-top', title: 'EDITH is now Wingman',
    body: 'Your messages, memories, skills, bots and settings are still here. Your shortcuts now say Wingman.' },
  { id: 'desktop-control', since: '27.1.0', newsOnly: true, area: 'chat', target: '#composer', title: 'Wingman no longer controls desktop apps',
    body: 'Wingman no longer clicks and types in the apps on your screen, so it needs no extra driver that your organization would have to approve. Websites still work in Wingman\'s own browser, and files, documents, commands, Microsoft 365 and the clipboard work as before. A bot or scheduled task that used desktop apps says so in its report.' },
  { id: 'settings-regrouped', since: '27.1.0', newsOnly: true, area: 'sidebar', target: '#settings', title: 'Settings, regrouped',
    body: 'Settings has five tabs for everyday choices: General, Asking and safety, AI model, Accounts and Updates. Everything else is under Advanced: model details, subagents, web search, rules, tools and folders, usage and learning. No setting is gone.' },
  { id: 'update-line', since: '27.1.0', newsOnly: true, area: 'sidebar', target: '#settings', title: 'Updates wait for you',
    body: 'Click Restart when you’re ready to update. Your running tasks continue in the background. The new window opens on your bot with your draft.' },
  { id: 'composer', since: BASELINE, area: 'chat', target: '#composer', title: 'Tell Wingman what you need',
    body: 'Describe a task in plain words: research a question, sort out admin, or work on a website. Attach files or choose a folder with the clip below it, or drop files on it, and type / for commands.' },
  { id: 'conversation', since: BASELINE, area: 'chat', target: '#conversation', title: 'Watch it work',
    body: 'Each reply shows its steps live, with a status line, then folds them into a one-line summary. When Wingman works on a website, the Browser button above shows the page as it goes, and you can take over at any time.' },
  { id: 'answer', since: BASELINE, area: 'chat', target: '#mode-chip', title: 'Answer when it asks',
    body: 'When a bot needs your approval or an answer, a card appears above the message box. Choose Asks first, Works on its own or Plans first below the box. Risky commands and Administrator actions always ask.' },
  { id: 'sidebar', since: BASELINE, area: 'sidebar', target: '#sidebar', title: 'Your bots',
    body: 'Wingman is your main bot. Use it for everything or choose New bot to add a specialist. Select any bot to pick up where you left off. History keeps your earlier work.' },
  { id: 'modes', since: '5.0.0', newsOnly: true, area: 'chat', target: '#mode-chip', title: 'Choose how much it asks',
    body: 'Choose Asks first to approve each change or Works on its own to allow routine changes. Plans first lets you review a plan before the bot acts. Risky commands and Administrator actions always ask.' },
  { id: 'browser', since: '5.3.0', newsOnly: true, area: 'chat', target: '#browser-toggle', title: 'Wingman\'s own browser',
    body: 'Wingman has a browser built in, so it works on websites directly instead of steering yours. Open it here to watch a page as Wingman works, or to click and type yourself. Sign in to a site once and Wingman can work there; it asks you to take over for sign-ins, codes and CAPTCHAs.' },
  { id: 'artifacts', since: '5.5.0', newsOnly: true, area: 'chat', target: '#artifact-toggle', title: 'Documents you can see and keep',
    body: 'Ask for a report, a one-pager, a slide deck or a spreadsheet and Wingman makes it as a real file: an HTML page, a PDF, a PowerPoint presentation or an Excel workbook. It opens beside the conversation in the Files panel. From there you can save a copy, open it in its own app, or ask Wingman to change it.' },
  { id: 'panel', since: '27.1.0', newsOnly: true, area: 'chat', target: '#browser-toggle', title: 'Your bot’s browser and files',
    body: 'Browser and Files share a side panel. When you switch bots, the panel follows you. Ctrl+W closes it and leaves your work running.' },
  { id: 'chats', since: '5.0.0', newsOnly: true, area: 'sidebar', target: '#new-bot', title: 'Create a specialist',
    body: 'Start from a template or name your bot and tell it what to do. Choose a face and a color. You can add a schedule now or later. Ctrl+N opens New bot.' },
  { id: 'places', since: '27.1.0', newsOnly: true, area: 'sidebar', target: '#places', title: 'Tools and History',
    body: 'Open Tools for Skills, Memory and Upcoming. Search History with Ctrl+K. Help and Settings are at the bottom of the sidebar. Press Escape or Ctrl+W to return to your bot.' },
  { id: 'done-pin', since: '27.1.0', newsOnly: true, area: 'sidebar', target: '#nav-history', title: 'Save work for later',
    body: 'Click Done when you finish a task with Wingman. Open it again from History to continue. Pin important work to keep it, or delete it from History when you no longer need it.' },
  { id: 'bots', since: '5.1.0', newsOnly: true, area: 'sidebar', target: '.bots-group', title: 'Switch bots',
    body: 'Click a bot to see its messages. Its face shows when it’s thinking, working or waiting for you. Ctrl+Tab cycles through bots. Ctrl+1 to Ctrl+9 go directly to a bot by position.' },
  { id: 'bots-and-tasks', since: '27.1.0', newsOnly: true, area: 'sidebar', target: '#nav-bots', title: 'Manage bots and schedules',
    body: 'Manage bots lets you edit a profile, read a notebook, check run reports or pause a schedule. To turn a scheduled task into a bot, edit it and turn on Learns from each run. Open Upcoming to see what runs next.' },
  { id: 'subagents', since: '5.0.0', newsOnly: true, title: 'Subagents',
    body: 'For bigger tasks Wingman can hand parts to subagents (a researcher, a verifier, a worker) that run at the same time and report back. Their steps appear nested in the reply.' },
  { id: 'usage-pause', since: '5.0.0', newsOnly: true, title: 'Pauses on usage limits',
    body: 'When every provider is out of quota, a task pauses and continues by itself after the limit resets, instead of failing.' },
  { id: 'context', since: '5.1.0', newsOnly: true, area: 'chat', target: '#chat-menu-toggle', title: 'Fewer tokens for long work',
    body: 'Wingman shortens older results to keep longer tasks within the model’s limits. Open Activity and diagnostics in the bot menu or type /context to see how much space is left.' },
  { id: 'live-output', since: '5.2.0', newsOnly: true, area: 'chat', target: '#conversation', title: 'See commands as they run',
    body: 'A running step now shows its output as it arrives. Expand it to follow along; when the step ends, its result takes the place of the live output.' },
  { id: 'dictation', since: '5.4.0', newsOnly: true, area: 'chat', target: '#dictate', title: 'Dictate instead of typing',
    body: 'Click the microphone below the message box and speak: your words appear where the cursor is as you say them, punctuated. Pause, click again or press Enter to finish. Speech is turned into text on this computer and never leaves it. The first time, Wingman downloads the speech model once (about 660 MB).' },
  { id: 'chat-folder', since: '5.3.0', newsOnly: true, area: 'chat', target: '#attach', title: 'Choose a working folder',
    body: 'Choose Work in a folder under the attachment button. The bot’s file tools and commands will start there.' },
  { id: 'microsoft-365', since: '5.3.0', newsOnly: true, area: 'sidebar', target: '#settings', title: 'Microsoft 365',
    body: 'Sign in to Microsoft 365 from Settings and Wingman can read and organise your mail, calendar and files. Anything that reaches other people or cannot be undone always asks first.' },
  { id: 'learn', since: '5.3.0', newsOnly: true, area: 'chat', target: '#composer', title: 'Teach Wingman your procedures',
    body: 'Type /learn with a folder of SOPs, a document, a page or a described workflow, and Wingman saves skills from it. Type /btw to ask a side question without interrupting the task.' },
  { id: 'review-learning', since: '5.3.0', newsOnly: true, area: 'sidebar', target: '.sidebar-tools', title: 'Review what Wingman learned',
    body: 'Open Tools and choose Memory to see where a memory came from and undo learned ones. In Skills, you can correct a procedure or review suggested edits.' },
  { id: 'bot-chats', since: '5.3.0', newsOnly: true, area: 'sidebar', target: '.bots-group', title: 'Run reports from your bots',
    body: 'Each bot sends its reports directly to you. Select the bot to read the latest report or ask a follow-up question.' },
  { id: 'web-browser', since: '5.2.0', newsOnly: true, title: 'More from the web',
    body: 'Wingman now saves PDF, Word, Excel and PowerPoint files it finds online and reads them, and it never fetches addresses on your private network. In the browser it can also scroll, upload files and wait for a page to be ready.' },
  { id: 'task-notes', since: '5.2.0', newsOnly: true, title: 'Notes for long tasks',
    body: 'During long research, Wingman keeps notes on what it found and where. The notes stay with the work even when Wingman shortens older results. Use /new to clear the current context.' },
  { id: 'signed', since: '6.1.0', newsOnly: true, title: 'Signed for Windows',
    body: 'Wingman\'s desktop runtime and its PowerShell scripts are now signed, so Windows protections such as Smart App Control are less likely to block them. This release also fixes many smaller problems and asks before more kinds of Microsoft 365 changes that reach other people.' },
  { id: 'updates', since: '5.2.0', newsOnly: true, area: 'sidebar', target: '#settings', title: 'Smoother updates',
    body: 'Wingman downloads changed files in the background. When you choose Restart to update, running tasks finish in the old version. Choose Stable or Beta under Updates in Settings.' },
  { id: 'tour', since: '5.1.0', newsOnly: true, area: 'sidebar', target: '#settings', title: 'A tour of Wingman',
    body: 'New users are offered a short tour on first launch, and updates show what changed, like this. Take the tour any time from Settings, Updates.' },
  { id: 'help-guides', since: '27.1.0', newsOnly: true, area: 'sidebar', target: '#nav-help', title: 'Guides in Help',
    body: 'Help now opens on short guides for common tasks: research, using a website, a morning inbox check, teaching Wingman a procedure, undoing something, and what Wingman can and cannot see. The full manual is still there, under Reference.' },
];

// Compares release versions numerically ("5.10.0" is after "5.9.2"). A
// pre-release or build suffix is ignored.
export function compareVersions(a, b) {
  const parts = value => String(value).split(/[-+]/)[0].split('.').map(part => Number.parseInt(part, 10) || 0);
  const left = parts(a), right = parts(b);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

// "27.1" for 27.1.0, a fix 27.1.2 and a nightly 27.1.0-beta.20270301 alike
// (versionLine); "6.4" for 6.4.0.
const majorMinor = version => versionLine(version) ?? String(version).split(/[-+]/)[0].split('.').slice(0, 2).join('.');

function newsIntro(version, steps) {
  return { id: 'news', title: `What's new in Wingman ${majorMinor(version)}`, list: steps.map(step => step.title),
    body: 'A quick look at what changed in this update.' };
}

// The tour, for the welcome screen's offer or "Take the tour".
export function fullTour() {
  return { kind: 'tour', steps: TOUR_STEPS.filter(step => !step.newsOnly) };
}

// Steps added after `seenVersion`, up to the installed `version`.
export function newsSince(seenVersion, version, steps = TOUR_STEPS) {
  return steps.filter(step => step.since !== BASELINE &&
    compareVersions(step.since, seenVersion) > 0 && compareVersions(step.since, version) <= 0);
}

function newsTour(version, steps) {
  return steps.length ? { kind: 'news', version, steps: [newsIntro(version, steps), ...steps] } : null;
}

// The "What's new" tour of the steps added after seenVersion, up to the
// installed version, or null when none were. After an update the welcome
// screen's What's new card offers it (whats-new-view.js, #736).
export function newsTourSince(seenVersion, version, steps = TOUR_STEPS) {
  return newsTour(version, newsSince(seenVersion, version, steps));
}

// What to show at startup: the offer of the tour when no tour was seen
// ({ kind: 'offer' }: the welcome screen asks, nothing starts by itself),
// what is new when the installed release added steps, otherwise nothing.
export function startupTour({ version, seenVersion } = {}) {
  if (!version) return null;
  if (!seenVersion) return { kind: 'offer' };
  return newsTour(version, newsSince(seenVersion, version));
}

// "What's new" on demand: the newest release (up to the installed one) that
// added steps.
export function latestNews(version, steps = TOUR_STEPS) {
  const releases = [...new Set(steps.map(step => step.since))]
    .filter(since => since !== BASELINE && compareVersions(since, version) <= 0)
    .sort(compareVersions);
  const newest = releases.at(-1);
  return newest ? newsTour(newest, steps.filter(step => step.since === newest)) : null;
}
