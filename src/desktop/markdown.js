// A deliberately small, text-only Markdown renderer. No HTML, remote images,
// navigation or executable URLs from model output enter the DOM. Links are
// limited to http(s) and mailto addresses; the page opens them through the
// main process (window.edith.openExternal), never by navigating.

// The only link targets that become links; anything else stays text.
export function safeLinkUrl(value) {
  const text = String(value ?? '').trim();
  if (!/^(?:https?:\/\/|mailto:)/i.test(text) || text.length > 2048 || /[\s<>"'`\\]/.test(text)) return null;
  return text;
}

// The site of a web address ("example.com", without "www."), or '' when it
// has none (a mailto address, or not an address).
function siteOf(address) {
  try { return new URL(address).host.toLowerCase().replace(/^www\./, '').replace(/\.$/, ''); } catch { return ''; }
}

// What a link's tooltip says: where it really goes, whatever its text says.
export function linkDestination(href) {
  if (/^mailto:/i.test(href)) return `Email to ${href.slice(7).split('?')[0]}`;
  return `Opens ${siteOf(href) || href}`;
}

// A name without a scheme or "www." that still reads as a website: a host
// whose last label is two or more letters (any country or new ending). Names
// that end like a file ("notes.md", "Node.js") stay ordinary text.
const BARE_SITE = /^(?:[\p{L}\p{N}-]+\.)+(\p{L}{2,})(?::\d+)?(?:[/?#]|$)/u;
const FILE_ENDINGS = new Set(['md', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'json', 'txt', 'html', 'htm', 'css', 'csv',
  'xml', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'log', 'sh', 'bat', 'cmd', 'exe', 'dll', 'msi', 'pdf', 'doc', 'docx',
  'xls', 'xlsx', 'ppt', 'pptx', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'zip', 'tar', 'gz', 'rs', 'go', 'java', 'rb', 'cs',
  'cpp', 'php', 'sql', 'lock', 'env', 'bak', 'tmp', 'mp3', 'mp4', 'wav', 'mov', 'jsonl', 'ipynb', 'vue']);

function isBareSite(text) {
  const match = BARE_SITE.exec(text);
  return Boolean(match) && !FILE_ENDINGS.has(match[1].toLowerCase());
}

// Text as it is seen: compatibility forms folded ("paypal\uff0ecom"), invisible
// characters removed ("pay\u00adpal", "paypal\u200b.com") and ideographic full
// stops read as dots ("paypal\u3002com").
function visibleText(label) {
  return String(label).normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/[\u3002\uff61]/g, '.');
}

// The site one word of a link's text names, or '' when the word is not an
// address. Punctuation and emphasis around it ("paypal.com.", "**paypal.com**",
// "(www.paypal.com)") do not hide the address.
function siteOfWord(word) {
  let end = word.length;
  while (end > 0 && !/[\p{L}\p{N}/]/u.test(word[end - 1])) end--;
  const text = word.slice(0, end).replace(/^[^\p{L}\p{N}]+/u, '');
  if (/^https?:\/\//i.test(text)) return siteOf(text);
  return /^www\./i.test(text) || isBareSite(text) ? siteOf(`https://${text}`) : '';
}

// Every site a link's text names, in order, anywhere in the text
// ("Log in at paypal.com" names paypal.com).
export function sitesNamedBy(label) {
  return visibleText(label).split(/\s+/).map(siteOfWord).filter(Boolean);
}

// The first site a link's text names ("accounts.example.com" for the text
// "https://accounts.example.com/login"), or '' when it names none.
export function siteNamedBy(label) {
  return sitesNamedBy(label)[0] ?? '';
}

// Whether a link's text names a site other than the one the link opens. A
// page under the named site ("example.com" opening docs.example.com) is that
// site.
export function namesAnotherSite(label, href) {
  const site = siteOf(href);
  return sitesNamedBy(label).some((named) => site !== named && !site.endsWith(`.${named}`));
}

function anchor(text, href) {
  const element = document.createElement('a');
  element.setAttribute('href', href);
  element.setAttribute('rel', 'noopener noreferrer');
  element.setAttribute('title', linkDestination(href));
  element.textContent = text;
  return element;
}

// Text that names a different site than the link opens stays text, and the
// real address follows it as the link: "paypal.com (https://other.example/)".
function link(parent, label, url) {
  const href = safeLinkUrl(url);
  if (!href) { parent.append(document.createTextNode(label)); return; }
  if (!namesAnotherSite(label, href)) { parent.append(anchor(label, href)); return; }
  parent.append(document.createTextNode(`${label} (`), anchor(href, href), document.createTextNode(')'));
}

// Emphasis hugs its text ("*word*"), so a lone asterisk stays an asterisk
// ("*.js and *.ts", "2 * 3 * 4"). A bare URL may contain balanced
// parentheses (https://en.wikipedia.org/wiki/Foo_(bar)).
const INLINE = /(`[^`\n]+`|\*\*(?=\S)[^*\n]+(?<=\S)\*\*|\*(?=\S)[^*\n]+(?<=\S)\*|\[[^\]\n]{1,500}\]\((?:[^()\s]|\([^()\s]*\))+\)|https?:\/\/(?:[^\s<>()`]|\([^\s<>()`]*\))*(?:[^\s<>()`.,;:!?'"*]|\([^\s<>()`]*\)))/g;
function inline(parent, text) {
  let start = 0;
  for (const match of text.matchAll(INLINE)) {
    parent.append(document.createTextNode(text.slice(start, match.index)));
    const token = match[0];
    start = match.index + token.length;
    if (token[0] === '[') {
      const split = token.indexOf('](');
      link(parent, token.slice(1, split), token.slice(split + 2, -1));
      continue;
    }
    if (/^https?:/i.test(token)) { link(parent, token, token); continue; }
    const marker = token.startsWith('**') ? 2 : 1;
    const element = document.createElement(token[0] === '`' ? 'code' : marker === 2 ? 'strong' : 'em');
    element.textContent = token.slice(marker, -marker); parent.append(element);
  }
  parent.append(document.createTextNode(text.slice(start)));
}
// A line that opens or closes a code fence.
const FENCE = /^\s*```/;
// Pipe tables: a header row, a separator row, then body rows.
const TABLE_ROW = /^\s*\|.*\|\s*$/;
// A separator row ("| :--- | ---: |"): each cell is three or more dashes with
// optional colons. Checked cell by cell, so a long line that is almost a
// separator costs one pass, not a regex backtracking through its whitespace
// on every streamed token.
const SEPARATOR_CELL = /^:?-{3,}:?$/;
function isTableSeparator(line) {
  const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.every((cell) => SEPARATOR_CELL.test(cell.trim()));
}
const MAX_TABLE_COLUMNS = 40;

function tableCells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/)
    .slice(0, MAX_TABLE_COLUMNS).map((cell) => cell.replace(/\\\|/g, '|').trim());
}

function tableAlignments(separator) {
  return tableCells(separator).map((cell) => cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : cell.startsWith(':') ? 'left' : '');
}

function tableRow(section, cells, tag, alignments, columns) {
  const row = document.createElement('tr');
  for (let index = 0; index < columns; index++) {
    const cell = document.createElement(tag);
    if (alignments[index]) cell.setAttribute('align', alignments[index]);
    inline(cell, cells[index] ?? '');
    row.append(cell);
  }
  section.append(row);
}

function createTable(header, separator) {
  const wrapper = document.createElement('div');
  wrapper.className = 'table-wrap';
  const table = document.createElement('table');
  const head = document.createElement('thead');
  const body = document.createElement('tbody');
  const headings = tableCells(header);
  const alignments = tableAlignments(separator);
  tableRow(head, headings, 'th', alignments, headings.length);
  table.append(head, body);
  wrapper.append(table);
  return { element: wrapper, addRow: (line) => tableRow(body, tableCells(line), 'td', alignments, headings.length) };
}

function renderFragment(text) {
  const fragment = document.createDocumentFragment();
  let code = null, list = null, paragraph = null, table = null;
  // CRLF text (a notebook or report written on Windows) has the same lines.
  const lines = String(text).split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (FENCE.test(line)) {
      paragraph = list = table = null;
      if (code) { code = null; continue; }
      const pre = document.createElement('pre'); code = document.createElement('code'); pre.append(code); fragment.append(pre); continue;
    }
    if (code) { code.append(document.createTextNode(line + '\n')); continue; }
    if (table && TABLE_ROW.test(line)) { table.addRow(line); continue; }
    table = null;
    if (TABLE_ROW.test(line) && isTableSeparator(lines[index + 1] ?? '')) {
      paragraph = list = null;
      table = createTable(line, lines[index + 1]);
      fragment.append(table.element);
      index++;
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const item = /^\s*(?:([-*+])|(\d{1,9})\.)\s+(.+)$/.exec(line);
    if (heading) {
      paragraph = list = null;
      const node = document.createElement(`h${Math.min(heading[1].length + 1, 4)}`); inline(node, heading[2]); fragment.append(node);
    } else if (item) {
      paragraph = null;
      const tag = item[1] ? 'UL' : 'OL';
      if (!list || list.tagName !== tag) {
        list = document.createElement(tag);
        // A blank line or a nested bullet ends a list, so numbered steps
        // written apart continue from their own number, not from 1 again.
        if (item[2] && Number(item[2]) !== 1) list.setAttribute('start', String(Number(item[2])));
        fragment.append(list);
      }
      const li = document.createElement('li'); inline(li, item[3]); list.append(li);
    } else if (!line.trim()) { paragraph = list = null; }
    else {
      list = null;
      if (!paragraph) { paragraph = document.createElement('p'); fragment.append(paragraph); }
      else paragraph.append(document.createTextNode('\n'));
      inline(paragraph, line);
    }
  }
  return fragment;
}

export function renderMarkdown(target, text) {
  target.replaceChildren(renderFragment(text));
}

// Finds the index just past the last blank line that is outside a code
// fence (0 if none). renderFragment resets all paragraph and list state at
// such a line, so text before it renders identically whatever follows.
// Scanning resumes where it stopped, so a growing text is read once.
function createBoundaryScanner() {
  let lineStart = 0, inCode = false, boundary = 0;
  return (text) => {
    for (let newline = text.indexOf('\n', lineStart); newline !== -1; newline = text.indexOf('\n', lineStart)) {
      const line = text.slice(lineStart, newline);
      if (FENCE.test(line)) inCode = !inCode;
      else if (!inCode && !line.trim()) boundary = newline + 1;
      lineStart = newline + 1;
    }
    return boundary;
  };
}

export function lastStableBoundary(text) {
  return createBoundaryScanner()(text);
}

// A streamed message only grows; any other text is a replacement, even one of
// the same length that differs only in a block already rendered. The check
// is exact and runs on every token, so it is one equality test of two flat
// strings: measured on a 500,000-character reply it costs the same as
// comparing only the last 256 characters did, while startsWith(previous),
// which walks the characters one by one, tripled the time of the stream.
function extendsText(text, previous) {
  return text.length >= previous.length && text.slice(0, previous.length) === previous;
}

// Streaming view: finished blocks are rendered once and kept; only the text
// after the last stable point is rebuilt on each update. Stable points are
// blank lines outside a code fence and fence lines themselves (both reset all
// paragraph and list state). Inside an open fence each complete line is
// appended to the open code element, so a long code block streams in linear
// time. The result is the same DOM that renderMarkdown would produce for the
// whole text.
export function createMarkdownView(target) {
  let previous = '', stableLength = 0, lineStart = 0, openCode = null, tailNodes = [];
  const reset = () => {
    target.replaceChildren();
    stableLength = lineStart = 0;
    openCode = null;
    tailNodes = [];
  };
  const commitThrough = (text, end) => {
    if (end > stableLength) target.append(renderFragment(text.slice(stableLength, end)));
    stableLength = end;
  };
  // Consumes complete lines not yet seen.
  const consumeLines = (text) => {
    for (let newline = text.indexOf('\n', lineStart); newline !== -1; newline = text.indexOf('\n', lineStart)) {
      const line = text.slice(lineStart, newline).replace(/\r$/, ''), next = newline + 1;
      if (openCode) {
        if (FENCE.test(line)) openCode = null;
        else openCode.append(document.createTextNode(line + '\n'));
        stableLength = next;
      } else if (FENCE.test(line)) {
        commitThrough(text, lineStart);
        const pre = document.createElement('pre');
        openCode = document.createElement('code');
        pre.append(openCode); target.append(pre);
        stableLength = next;
      } else if (!line.trim()) commitThrough(text, next);
      lineStart = next;
    }
  };
  const renderTail = (text) => {
    const tail = text.slice(stableLength);
    if (!openCode) {
      const fragment = renderFragment(tail);
      tailNodes = [...fragment.childNodes];
      target.append(fragment);
    } else if (!FENCE.test(tail)) {
      // The unfinished last line of an open fence.
      const node = document.createTextNode(tail + '\n');
      tailNodes = [node];
      openCode.append(node);
    } else tailNodes = [];
  };
  return {
    update(text) {
      text = String(text);
      if (!extendsText(text, previous)) reset();
      previous = text;
      for (const node of tailNodes) node.remove();
      tailNodes = [];
      consumeLines(text);
      renderTail(text);
    },
  };
}
