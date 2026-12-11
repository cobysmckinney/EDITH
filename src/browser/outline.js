// A page's outline as the browser tool returns it, apart from the page:
// the page agent (src/browser/page-agent.js) gives every line of one
// document, the driver (src/desktop/browser-driver.js) puts the lines of the
// frames of other origins in their places, and this pages the result.

// The most characters (as JSON) of outline lines one snapshot returns; an
// outline returned with an action's result gets less (maxChars).
export const SNAPSHOT_CHARS = 40_000;
export const DEFAULT_SNAPSHOT_ITEMS = 150;
const FRAME_END = "end of frame";

// The lines from offset that fit both maxItems and maxChars (as JSON);
// always at least one line, however long.
function outlinePage(lines, offset, maxItems, maxChars) {
  const page = [];
  let used = 0;
  for (let index = offset; index < lines.length && page.length < maxItems; index++) {
    const size = JSON.stringify(lines[index]).length - 1;
    if (page.length && used + size > maxChars) break;
    page.push(lines[index]);
    used += size;
  }
  return page;
}

// One page of an outline. whole: { lines, truncated, ...info } where info is
// the page's url, title, viewport and scroll. query keeps only the lines
// that contain it (ignoring case).
export function pageOutline(whole, { query, offset = 0, maxItems = DEFAULT_SNAPSHOT_ITEMS, maxChars = SNAPSHOT_CHARS } = {}) {
  const { lines, truncated, frames: _frames, ...info } = whole;
  const needle = query ? query.toLowerCase() : "";
  const matching = needle ? lines.filter((line) => line.toLowerCase().includes(needle)) : lines;
  const page = outlinePage(matching, offset, maxItems, Math.min(maxChars, SNAPSHOT_CHARS));
  const end = offset + page.length;
  return {
    ...info, items: page.length, total_items: matching.length, offset,
    ...(end < matching.length ? { next_offset: end } : {}),
    ...(truncated ? { page_truncated: true } : {}),
    ...(needle ? { query, page_items: lines.length } : {}),
    content: page.join("\n"),
  };
}

// The lines of a document with its frames' lines in their places. frames:
// the page agent's { at, slot, header } for each frame of another origin;
// inner(frame) resolves { lines, truncated } for one, or null to keep the
// line the agent wrote there.
export async function withFrameLines({ lines, frames = [] }, inner) {
  if (!frames.length) return { lines, truncated: false };
  const composed = [];
  let cursor = 0, truncated = false;
  for (const frame of frames) {
    composed.push(...lines.slice(cursor, frame.at));
    cursor = frame.at + 1;
    const content = await inner(frame);
    if (!content) { composed.push(lines[frame.at]); continue; }
    composed.push(frame.header, ...content.lines, FRAME_END);
    truncated ||= content.truncated === true;
  }
  composed.push(...lines.slice(cursor));
  return { lines: composed, truncated };
}

// Which frame handed out a ref: the refs of a tab are numbered once, across
// all its documents, so each frame's refs are a set of number spans.
export function createRefSpans({ limit = 2_000 } = {}) {
  let spans = [];
  return {
    // The refs from..to-1 were handed out by frame (a key; null: the page itself).
    add(from, to, frame) {
      if (!(to > from)) return;
      const last = spans.at(-1);
      if (last && last.frame === frame && last.to === from) last.to = to;
      else spans.push({ from, to, frame });
      if (spans.length > limit) spans = spans.slice(-limit);
    },
    // The frame of a ref ("e12"), or null for the page itself.
    frameOf(ref) {
      const number = Number(String(ref).slice(1));
      for (let index = spans.length - 1; index >= 0; index--) {
        const span = spans[index];
        if (number >= span.from && number < span.to) return span.frame;
      }
      return null;
    },
    // A frame's document is gone: so are its refs.
    forget(test) { spans = spans.filter((span) => !test(span.frame)); },
    clear() { spans = []; },
  };
}
