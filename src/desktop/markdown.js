// A deliberately small, text-only Markdown renderer. No HTML, remote images,
// navigation or executable URLs from model output enter the DOM.
function inline(parent, text) {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    parent.append(document.createTextNode(text.slice(start, match.index)));
    const token = match[0], marker = token.startsWith('**') ? 2 : 1;
    const element = document.createElement(token[0] === '`' ? 'code' : marker === 2 ? 'strong' : 'em');
    element.textContent = token.slice(marker, -marker); parent.append(element);
    start = match.index + token.length;
  }
  parent.append(document.createTextNode(text.slice(start)));
}
function renderFragment(text) {
  const fragment = document.createDocumentFragment();
  let code = null, list = null, paragraph = null;
  for (const line of String(text).split('\n')) {
    if (/^\s*```/.test(line)) {
      paragraph = list = null;
      if (code) { code = null; continue; }
      const pre = document.createElement('pre'); code = document.createElement('code'); pre.append(code); fragment.append(pre); continue;
    }
    if (code) { code.append(document.createTextNode(line + '\n')); continue; }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const item = /^\s*(?:([-*+])|\d+\.)\s+(.+)$/.exec(line);
    if (heading) {
      paragraph = list = null;
      const node = document.createElement(`h${Math.min(heading[1].length + 1, 4)}`); inline(node, heading[2]); fragment.append(node);
    } else if (item) {
      paragraph = null;
      const tag = item[1] ? 'UL' : 'OL';
      if (!list || list.tagName !== tag) { list = document.createElement(tag); fragment.append(list); }
      const li = document.createElement('li'); inline(li, item[2]); list.append(li);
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
      if (/^\s*```/.test(line)) inCode = !inCode;
      else if (!inCode && !line.trim()) boundary = newline + 1;
      lineStart = newline + 1;
    }
    return boundary;
  };
}

export function lastStableBoundary(text) {
  return createBoundaryScanner()(text);
}

// A streamed message only grows. Comparing the last characters seen, at their
// position, detects a replaced text without re-reading the whole reply on
// every token (a full comparison made streaming quadratic again).
const CONTINUITY_WINDOW = 256;

function extendsText(text, previous) {
  const from = Math.max(0, previous.length - CONTINUITY_WINDOW);
  return text.length >= previous.length && text.startsWith(previous.slice(from), from);
}

// Streaming view: finished blocks are rendered once and kept; only the text
// after the last stable boundary is rebuilt on each update. The result is
// the same DOM that renderMarkdown would produce for the whole text.
export function createMarkdownView(target) {
  let previous = '', stableLength = 0, tailNodes = [];
  let scan = createBoundaryScanner();
  return {
    update(text) {
      text = String(text);
      if (!extendsText(text, previous)) {
        target.replaceChildren();
        stableLength = 0;
        tailNodes = [];
        scan = createBoundaryScanner();
      }
      previous = text;
      for (const node of tailNodes) node.remove();
      const boundary = scan(text);
      if (boundary > stableLength) {
        target.append(renderFragment(text.slice(stableLength, boundary)));
        stableLength = boundary;
      }
      const tail = renderFragment(text.slice(stableLength));
      tailNodes = [...tail.childNodes];
      target.append(tail);
    },
  };
}
