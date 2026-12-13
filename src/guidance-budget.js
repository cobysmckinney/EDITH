// What a request carries of the AGENTS.md files (#799): at most
// MAX_AGENTS_TOTAL_CHARS characters in all, so a long instruction file
// cannot crowd out the rest of the request. The closest file (the
// workspace's, applied last) is sent whole when it fits. Parent files are
// sent whole while the total allows, and beyond it by their headings only,
// with where to read them. A closest file that is itself too long keeps its
// opening sections and lists the headings of the rest. The result depends
// only on the files' text, so it is the same on every request (the prompt
// cache keeps it).
import { MAX_AGENTS_TOTAL_CHARS } from "./constants.js";

// The most a file's list of headings may take.
const MAX_OUTLINE_CHARS = 1_500;
const HEADING = /^#{1,6}\s+\S/;
const FENCE = /^\s*(?:```|~~~)/;

// The file's sections: the text before its first heading, then one per
// Markdown heading outside code fences, each with where it starts.
export function guidanceSections(content) {
  const sections = [];
  let current = null;
  let fenced = false;
  let offset = 0;
  for (const line of content.split("\n")) {
    if (FENCE.test(line)) fenced = !fenced;
    if (!current || (!fenced && HEADING.test(line))) {
      current = { start: offset, heading: !fenced && HEADING.test(line) ? line.trim() : null };
      sections.push(current);
    }
    offset += line.length + 1;
  }
  return sections;
}

// The given headings, one per line, within MAX_OUTLINE_CHARS.
function outline(headings) {
  const lines = [];
  let used = 0;
  for (const heading of headings) {
    const line = heading.length > 200 ? `${heading.slice(0, 199)}…` : heading;
    if (used + line.length + 1 > MAX_OUTLINE_CHARS - 40) break;
    lines.push(line);
    used += line.length + 1;
  }
  const more = headings.length - lines.length;
  return [...lines, ...(more ? [`… and ${more} more headings`] : [])].join("\n");
}

// The headings of what follows character `from`: the section it falls in
// (continued) and every later one.
function headingsAfter(sections, from) {
  const within = sections.findLast((section) => section.start < from);
  return [...(within?.heading && from > within.start ? [`${within.heading} (continued)`] : []),
    ...sections.filter((section) => section.start >= from && section.heading).map((section) => section.heading)];
}

const restNote = (path, headings, chars) => {
  const rest = outline(headings);
  return `[Not included here: ${chars.toLocaleString("en-US")} more characters of ${path}` +
    `${rest ? ", under these headings" : ""}. Read them with read_file when the task needs them.]${rest ? `\n${rest}` : ""}`;
};

// The closest file, shortened to `room`: as many of its opening lines as
// fit, then the headings of the rest. "" when not even the note fits.
function excerpt(path, header, content, room) {
  const sections = guidanceSections(content);
  // The note is longest with nothing kept, so the cut sized for it fits.
  const longest = restNote(path, headingsAfter(sections, 0), content.length);
  const cut = content.slice(0, Math.max(0, room - header.length - longest.length - 2));
  const kept = cut.slice(0, cut.lastIndexOf("\n") + 1).trimEnd();
  if (kept) return `${header}${kept}\n\n${restNote(path, headingsAfter(sections, kept.length), content.length - kept.length)}`;
  return header.length + longest.length <= room ? header + longest : "";
}

// A parent file by its headings only.
const parentOutline = (section, label) => `Outline of ${section.path} (${label}; not sent in full, over Wingman's guidance limit):\n` +
  restNote(section.path, headingsAfter(guidanceSections(section.content), 0), section.content.length);

// sections: [{ path, scope, content }] outermost first, the closest last.
// Returns { text, shortened: [path, ...] }: the guidance text and the files
// not sent whole. A shortened closest file leaves room for its parents'
// outlines (at most a quarter of the limit).
export function fitGuidance(sections, limit = MAX_AGENTS_TOTAL_CHARS) {
  const closest = sections.at(-1);
  const labelOf = (section) => `${section.scope}, applied ${section === closest ? "last" : "earlier"}`;
  const reserve = Math.min(Math.floor(limit / 4),
    sections.slice(0, -1).reduce((sum, section) => sum + parentOutline(section, labelOf(section)).length + 2, 0));
  const shortened = [];
  let room = limit;
  let separator = 0;
  const parts = sections.toReversed().map((section) => {
    const label = labelOf(section);
    const whole = `From ${section.path} (${label}):\n${section.content}`;
    let text = whole;
    if (whole.length + separator > room) {
      shortened.push(section.path);
      text = section === closest
        ? excerpt(section.path, `From ${section.path} (${label}; shortened to fit Wingman's guidance limit):\n`, section.content, room - reserve)
        : parentOutline(section, label);
      if (text.length + separator > room) text = "";
    }
    if (text) {
      room -= text.length + separator;
      separator = 2;
    }
    return text;
  });
  return { text: parts.reverse().filter(Boolean).join("\n\n"), shortened: shortened.reverse() };
}
