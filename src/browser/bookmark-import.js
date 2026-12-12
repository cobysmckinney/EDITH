// Reads a bookmarks file another browser exported (Chrome, Edge, Firefox,
// Safari: the Netscape bookmark file format, HTML) into { url, title, folder }
// entries for the bookmark store (src/browser/bookmarks.js). Only the file the
// user chose is read, and only addresses, link text and folder names are
// kept: icons, dates, tags, keywords and anything else in the file are left
// out. The store then keeps web addresses only, without credentials.
// Independent of Electron and the DOM: the file is text, scanned, never run.

// The largest file read, and the most links taken from it.
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_IMPORT_LINKS = 5_000;

// Folders a browser puts every bookmark in (its bar, its menu, "Other
// bookmarks"): not a folder of the user's, so their bookmarks get none.
const ROOT_ATTRIBUTES = /\b(PERSONAL_TOOLBAR_FOLDER|UNFILED_BOOKMARKS_FOLDER)\s*=/i;
const ROOT_NAMES = new Set(["bookmarks bar", "bookmarks toolbar", "bookmarks menu", "bookmarks", "other bookmarks", "mobile bookmarks",
  "favorites bar", "favourites bar", "favorites", "favourites", "other favorites", "other favourites"]);

const NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

// Text with its character references decoded; unknown ones stay as they are.
export function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (whole, name) => {
    if (name[0] !== "#") return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
    const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
  });
}

// An element's text: its tags dropped, references decoded, spaces folded.
const textOf = (html) => decodeEntities(String(html).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

// The value of an attribute in a tag's attribute text, or "".
function attribute(attributes, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(attributes);
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? "").trim() : "";
}

// The entries of an exported bookmarks file, in its order: { url, title,
// folder }. folder is the user's folders around the link, joined with " / "
// (Wingman keeps one level), "" for none. Addresses are as the file has
// them; the store decides which it keeps.
export function parseBookmarksHtml(html) {
  const text = String(html ?? "");
  const entries = [];
  // The folders open around the scan: a name, or null for a browser's root
  // folder or a list without a heading.
  const open = [];
  let heading = null;
  const tags = /<(\/?)(dl|h3|a)\b([^>]*)>/gi;
  let match;
  while ((match = tags.exec(text)) && entries.length < MAX_IMPORT_LINKS) {
    const [, closing, tagName, attributes] = match;
    const tag = tagName.toLowerCase();
    if (tag === "dl") {
      if (closing) open.pop();
      else { open.push(heading); heading = null; }
      continue;
    }
    if (closing) continue;
    // The element's text runs to its closing tag.
    const closer = tag === "a" ? /<\/a\b/gi : /<\/h3\b/gi;
    closer.lastIndex = tags.lastIndex;
    const end = closer.exec(text)?.index ?? -1;
    const inner = text.slice(tags.lastIndex, end < 0 ? text.length : end);
    if (end >= 0) tags.lastIndex = end;
    if (tag === "h3") {
      const name = textOf(inner);
      const insideUserFolder = open.some(Boolean);
      heading = ROOT_ATTRIBUTES.test(attributes) || (!insideUserFolder && ROOT_NAMES.has(name.toLowerCase())) ? null : name || null;
      continue;
    }
    const url = attribute(attributes, "href");
    if (!url) continue;
    entries.push({ url, title: textOf(inner), folder: open.filter(Boolean).join(" / ") });
  }
  return entries;
}

// Whether a file looks like an exported bookmarks file at all.
export function looksLikeBookmarksFile(html) {
  const head = String(html ?? "").slice(0, 4_096);
  return /NETSCAPE-Bookmark-file/i.test(head) || /<dl\b/i.test(String(html ?? ""));
}
