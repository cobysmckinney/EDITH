// The feature tour: what each step points at and says, and which steps to
// show. One list serves both tours. On first launch every step shows (except
// news-only ones); after an update, the steps whose `since` is newer than the
// release whose tour was last seen show as "What's new".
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
// `newsOnly` steps appear only in "What's new", not in the full tour.

import { versionLine } from '../../update/version-scheme.js';

export const BASELINE = '1.0.0';

export const TOUR_STEPS = [
  { id: 'rename', since: '5.5.0', newsOnly: true, area: 'sidebar', target: '.sidebar-top .brand', title: 'EDITH is now Wingman',
    body: 'A new name, a new look and a new icon. Everything else is as you left it: your chats, memory, skills, bots and settings are all still here, and your shortcuts now say Wingman.' },
  { id: 'desktop-control', since: '27.1.0', newsOnly: true, area: 'chat', target: '#composer', title: 'Wingman no longer controls desktop apps',
    body: 'Wingman no longer clicks and types in the apps on your screen, so it needs no extra driver that your organization would have to approve. Websites still work in Wingman\'s own browser, and files, documents, commands, Microsoft 365 and the clipboard work as before. A bot or scheduled task that used desktop apps says so in its report.' },
  { id: 'settings-regrouped', since: '27.1.0', newsOnly: true, area: 'sidebar', target: '#settings', title: 'Settings, regrouped',
    body: 'Settings has five tabs for everyday choices: General, Asking and safety, AI model, Accounts and Updates. Everything else is under Advanced: model details, subagents, web search, rules, tools and folders, usage and learning. No setting is gone.' },
  { id: 'update-line', since: '27.1.0', newsOnly: true, area: 'sidebar', target: '#settings', title: 'Updates wait for you',
    body: 'When an update is ready, a line under Settings says so, with Restart. Working chats keep going, and the open chat and what you typed come back. With a window open Wingman never restarts without your click. After an update, What\'s new shows here on the welcome screen.' },
  { id: 'composer', since: BASELINE, area: 'chat', target: '#composer', title: 'Tell Wingman what you need',
    body: 'Describe a task in plain words: research a question, sort out admin, or work on a website. Attach files or choose a folder with the clip below it, or drop files on it, and type / for commands.' },
  { id: 'conversation', since: BASELINE, area: 'chat', target: '#conversation', title: 'Watch it work',
    body: 'Each reply shows its steps live, with a status line, then folds them into a one-line summary. Questions and approvals appear right here in the chat.' },
  { id: 'modes', since: '5.0.0', area: 'chat', target: '#mode-chip', title: 'Choose how much it asks',
    body: 'The chip below the message box says how this chat works. Asks first waits for your approval before every change. Works on its own makes changes without asking. Plans first looks around read-only and proposes a plan; approving it carries the plan out. Risky commands and Administrator actions always ask.' },
  { id: 'model', since: BASELINE, area: 'chat', target: '.model-picker, .model-trigger', title: 'Pick a model',
    body: 'Each chat can use its own model: choose it beside Send when you have more than one. Add providers and keys in Settings. When a provider reaches its usage limit, Wingman switches it off until it resets and moves to another one.' },
  { id: 'browser', since: '5.3.0', area: 'chat', target: '#browser-toggle', title: 'Wingman\'s own browser',
    body: 'Wingman has a browser built in, so it works on websites directly instead of steering yours. Open it here to watch a page as Wingman works, or to click and type yourself. Sign in to a site once and Wingman can work there; it asks you to take over for sign-ins, codes and CAPTCHAs.' },
  { id: 'artifacts', since: '5.5.0', area: 'chat', target: '#artifact-toggle', title: 'Documents you can see and keep',
    body: 'Ask for a report, a one-pager, a slide deck or a spreadsheet and Wingman makes it as a real file: an HTML page, a PDF, a PowerPoint presentation or an Excel workbook. It opens beside the conversation in the Files panel. From there you can save a copy, open it in its own app, or ask Wingman to change it.' },
  { id: 'activity', since: BASELINE, area: 'chat', target: '#chat-menu-toggle', title: 'More for this chat',
    body: 'The ⋯ menu copies the conversation, pins, renames or deletes the chat, and opens Activity and diagnostics: what Wingman did, how full the context is, and a debug pack to save if something goes wrong.' },
  { id: 'panel', since: '27.1.0', newsOnly: true, area: 'chat', target: '#browser-toggle', title: 'One panel for the browser and files',
    body: 'The tab strip is gone: the sidebar is the only list of chats. The browser and Files share one panel beside the chat, with a switch between them, and the panel always shows the chat in view: switch chats and it switches too, and it never jumps to another chat. Ctrl+Tab and Ctrl+1 to 9 move through the chats in the sidebar, and Ctrl+W closes the panel.' },
  { id: 'chats', since: '5.0.0', area: 'sidebar', target: '#new-chat', title: 'Several chats at once',
    body: 'Start a new chat while another one works. A chat that needs your approval or answer moves up to Needs you. The others are under Chats, newest first: a spinner shows one at work, and a check marks a result you have not read yet. Mark a chat Done when its work is finished: it moves to History and a new chat opens, and sending it a message brings it back. Pin one in its ⋯ menu to keep it at the top.' },
  { id: 'places', since: '27.1.0', newsOnly: true, area: 'sidebar', target: '#places', title: 'Places with names',
    body: 'Skills, Memory and History have their own rows in the sidebar, with Help and Settings at its foot; there is no More menu. A place opens in the middle of the window, in the chat\'s stead, and replaces the one shown before: Back to chat, Escape or Ctrl+W take you back. Usage is now in Settings, and the Artifacts panel is now called Files.' },
  { id: 'done-pin', since: '27.1.0', newsOnly: true, area: 'sidebar', target: '#new-chat', title: 'Done, Pin and Delete',
    body: 'Settle is now Done: a chat you mark Done moves to History and a new chat opens, and a message brings it back. Keep is now Pin, in the chat\'s ⋯ menu. A chat left idle for 7 days becomes Done by itself; change that in Settings. Delete a conversation from its ⋯ menu or in History.' },
  { id: 'bots', since: '5.1.0', area: 'sidebar', target: '.bots-group', title: 'Bots',
    body: 'A bot is a task Wingman keeps doing, on a schedule or whenever you run it. Each run reads the bot\'s notebook and updates it with what it learned, so it gets better at the job. Your bots are listed under your chats with what each is doing or when it runs next. Click one to chat with it: ask what it found, tell it what to change, or have it do the task while you watch. Scheduled tasks are listed with them, with a clock. All bots opens them all.' },
  { id: 'bots-and-tasks', since: '27.1.0', newsOnly: true, area: 'sidebar', target: '.bots-group', title: 'Bots and scheduled tasks in one list',
    body: 'Scheduled tasks are now listed with your bots, on the Bots page and under Bots in the sidebar: a scheduled task is a bot that does not learn from its runs. To make one a bot, edit it and turn on Learns from each run. Upcoming replaces the Schedule page and shows what runs next; /schedule opens it.' },
  { id: 'history', since: BASELINE, area: 'sidebar', target: '#nav-history', title: 'History',
    body: 'Saved conversations. Pick one up where you left off. The search box at the top of the sidebar, or Ctrl+K, searches them.' },
  { id: 'schedule', since: BASELINE, area: 'sidebar', target: '#nav-upcoming', title: 'Upcoming',
    body: 'Recurring tasks, such as a weekday morning briefing, run on their own and are listed with your bots. Upcoming, under them in the sidebar, shows what runs next, day by day.' },
  { id: 'skills', since: BASELINE, area: 'sidebar', target: '#nav-skills', title: 'Skills',
    body: 'Reusable workflows. Wingman can learn new ones from multi-step tasks; review and undo them here.' },
  { id: 'memory', since: BASELINE, area: 'sidebar', target: '#nav-memory', title: 'Memory',
    body: 'What Wingman remembers about you and your work, carried into every session. Ask it to remember something, or edit the list here.' },
  { id: 'subagents', since: '5.0.0', newsOnly: true, title: 'Subagents',
    body: 'For bigger tasks Wingman can hand parts to subagents (a researcher, a verifier, a worker) that run at the same time and report back. Their steps appear nested in the reply.' },
  { id: 'usage-pause', since: '5.0.0', newsOnly: true, title: 'Pauses on usage limits',
    body: 'When every provider is out of quota, a task pauses and continues by itself after the limit resets, instead of failing.' },
  { id: 'context', since: '5.1.0', newsOnly: true, area: 'chat', target: '#chat-menu-toggle', title: 'Fewer tokens for long work',
    body: 'Wingman now fits each request to the model\'s context window and sends older results of a long task in shortened form. Activity and diagnostics, in the chat\'s ⋯ menu, shows how full the window is, or type /context.' },
  { id: 'live-output', since: '5.2.0', newsOnly: true, area: 'chat', target: '#conversation', title: 'See commands as they run',
    body: 'A running step now shows its output as it arrives. Expand it to follow along; when the step ends, its result takes the place of the live output.' },
  { id: 'dictation', since: '5.4.0', newsOnly: true, area: 'chat', target: '#dictate', title: 'Dictate instead of typing',
    body: 'Click the microphone below the message box and speak: your words appear where the cursor is as you say them, punctuated. Pause, click again or press Enter to finish. Speech is turned into text on this computer and never leaves it. The first time, Wingman downloads the speech model once (about 660 MB).' },
  { id: 'chat-folder', since: '5.3.0', newsOnly: true, area: 'chat', target: '#attach', title: 'A folder for each chat',
    body: 'Choose Work in a folder… under the clip and Wingman works there: its file tools and commands start in that folder.' },
  { id: 'microsoft-365', since: '5.3.0', newsOnly: true, area: 'sidebar', target: '#settings', title: 'Microsoft 365',
    body: 'Sign in to Microsoft 365 from Settings and Wingman can read and organise your mail, calendar and files. Anything that reaches other people or cannot be undone always asks first.' },
  { id: 'learn', since: '5.3.0', newsOnly: true, area: 'chat', target: '#composer', title: 'Teach Wingman your procedures',
    body: 'Type /learn with a folder of SOPs, a document, a page or a described workflow, and Wingman saves skills from it. Type /btw to ask a side question without interrupting the task.' },
  { id: 'review-learning', since: '5.3.0', newsOnly: true, area: 'sidebar', target: '#nav-memory', title: 'Review what Wingman learned',
    body: 'Memory shows where each memory came from, and you can undo learned ones. Correct a skill in Skills or just ask; suggested updates show as a diff.' },
  { id: 'bot-chats', since: '5.3.0', newsOnly: true, area: 'sidebar', target: '.bots-group', title: 'Every bot run in its chat',
    body: 'The report of each bot run now lands in that bot\'s chat, so you can ask about it right there.' },
  { id: 'web-browser', since: '5.2.0', newsOnly: true, title: 'More from the web',
    body: 'Wingman now saves PDF, Word, Excel and PowerPoint files it finds online and reads them, and it never fetches addresses on your private network. In the browser it can also scroll, upload files and wait for a page to be ready.' },
  { id: 'task-notes', since: '5.2.0', newsOnly: true, title: 'Notes for long tasks',
    body: 'During long research Wingman keeps notes of what it found and where, so the findings stay with the chat even after older steps are shortened. /new clears them.' },
  { id: 'signed', since: '6.1.0', newsOnly: true, title: 'Signed for Windows',
    body: 'Wingman\'s desktop runtime and its PowerShell scripts are now signed, so Windows protections such as Smart App Control are less likely to block them. This release also fixes many smaller problems and asks before more kinds of Microsoft 365 changes that reach other people.' },
  { id: 'updates', since: '5.2.0', newsOnly: true, area: 'sidebar', target: '#settings', title: 'Smoother updates',
    body: 'Updates now download in the background, and only the files that changed. Restart to update opens the new version right away, while chats that are still working finish in the old one. Choose Stable or Beta in Settings, Updates. Files that older updates left behind are removed.' },
  { id: 'settings', since: BASELINE, area: 'sidebar', target: '#settings', title: 'Settings',
    body: 'Providers and models, what Wingman may do without asking, usage, and updates. You can take this tour again from Settings, Updates.' },
  { id: 'tour', since: '5.1.0', newsOnly: true, area: 'sidebar', target: '#settings', title: 'A tour of Wingman',
    body: 'New users get a short tour on first launch, and updates show what changed, like this. Take the full tour any time from Settings, Updates.' },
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

function welcomeStep() {
  return { id: 'welcome', title: 'Welcome to Wingman',
    body: 'A personal agent for research, admin and work on websites, files and documents. Here is a quick look around; it takes about a minute.' };
}

function newsIntro(version, steps) {
  return { id: 'news', title: `What's new in Wingman ${majorMinor(version)}`, list: steps.map(step => step.title),
    body: 'A quick look at what changed in this update.' };
}

// The whole tour, for first launch or "Take the tour".
export function fullTour() {
  return { kind: 'tour', steps: [welcomeStep(), ...TOUR_STEPS.filter(step => !step.newsOnly)] };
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

// What to show at startup: the full tour when no tour was seen, what is new
// when the installed release added steps, otherwise nothing.
export function startupTour({ version, seenVersion } = {}) {
  if (!version) return null;
  if (!seenVersion) return fullTour();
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
