// Small plain-text helpers shared by the tools, memory, skills and bots, so
// each rule has one definition.

// Text on one line: control characters (C0, DEL and C1) and runs of white
// space become one space, then the ends are trimmed. Cut to limit characters
// when one is given.
export const oneLine = (text, limit) =>
  String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);

// oneLine, but a line longer than limit ends in "…" so the reader can tell
// it was cut. The result is at most limit characters, the "…" included.
export const clipLine = (text, limit) => {
  const line = oneLine(text);
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
};

// The first paragraph of Markdown that is not a heading, on one line: its
// heading lines are left out and a paragraph of headings only is skipped.
// Paragraphs are separated by blank lines. "" when there is none.
export function firstProseParagraph(markdown, limit) {
  for (const paragraph of String(markdown ?? "").split(/\r?\n[ \t]*\r?\n/)) {
    const prose = paragraph.split(/\r?\n/).filter((line) => !/^\s*#{1,6}\s/.test(line)).join(" ");
    const text = oneLine(prose, limit);
    if (text) return text;
  }
  return "";
}
