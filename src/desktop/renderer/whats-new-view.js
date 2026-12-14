// What a launch shows about the release (#736, board M7): on the very
// first launch the welcome screen offers the tour (#755), and after an
// update a "What's new" card on the welcome screen. No tour ever starts by
// itself: the card's Show me and the offer start one. The card's lines come from the
// release notes the installed release carries in its own tree
// (tour.status().notes, releaseNotesOf in src/update/release.js); nothing
// is fetched. Plain functions so they can be tested without a window.
import { compareVersions, newsTourSince } from './tour-steps.js';
import { lineOrVersion } from '../../update/version-scheme.js';

export const WHATS_NEW_LINES = 4;
const MAX_LINE_CHARS = 160;

// Markdown the notes may use, as plain text: links keep their words, and
// emphasis and code marks go.
const plain = text => String(text)
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/[*_`]+/g, '')
  .replace(/\s+/g, ' ')
  .trim();

// An entry's first sentence, cut to MAX_LINE_CHARS.
function firstSentence(text) {
  const match = /^(.{20,}?[.!?])\s/.exec(`${text} `);
  const sentence = match ? match[1] : text;
  return sentence.length > MAX_LINE_CHARS ? `${sentence.slice(0, MAX_LINE_CHARS - 1).trimEnd()}…` : sentence;
}

// The notes' entries (list items, else paragraphs), each as its first
// sentence, at most `count` of them. Headings, lead-ins ("Changes:") and
// "…and N more" are left out.
export function whatsNewLines(notes, count = WHATS_NEW_LINES) {
  if (typeof notes !== 'string' || !notes.trim()) return [];
  const entries = [];
  let current = null;
  const close = () => { if (current) entries.push(current); current = null; };
  for (const raw of notes.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) { close(); continue; }
    if (/^#/.test(line)) { close(); continue; }
    const item = /^[-*+]\s+(.*)$/.exec(line);
    if (item) { close(); current = item[1]; continue; }
    current = current === null ? line : `${current} ${line}`;
  }
  close();
  return entries.map(plain).filter(entry => entry && !/^…and \d+ more$/.test(entry) && !entry.endsWith(':')).slice(0, count).map(firstSentence);
}

// "What's new in Wingman 27.2" for 27.2.0, a fix 27.2.1 and a nightly alike.
export const whatsNewTitle = version => `What's new in Wingman ${lineOrVersion(version)}`;

// What to show at launch, from tour.status() ({ version, seenVersion, notes }):
//   { kind: 'offer' }        offer the tour (nothing was ever seen)
//   { kind: 'card', card }   after an update: { version, title, lines, tour }
//                            (tour: the steps this release added, or null)
//   { kind: 'seen' }         after an update with nothing to say: record it
//   null                     nothing new
export function startupNotice({ version, seenVersion, notes } = {}) {
  if (!version) return null;
  if (!seenVersion) return { kind: 'offer' };
  if (compareVersions(version, seenVersion) <= 0) return null;
  const lines = whatsNewLines(notes);
  const tour = newsTourSince(seenVersion, version);
  if (!lines.length && !tour) return { kind: 'seen' };
  return { kind: 'card', card: { version, title: whatsNewTitle(version), lines, tour } };
}
