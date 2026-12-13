import React, { useLayoutEffect, useRef } from 'react';
import { createMarkdownView, safeLinkUrl } from '../markdown.js';
import { copyText } from './clipboard.js';

const api = window.wingman;

// Adds a copy button to each code block that does not have one yet. The
// button sits in the <pre>, outside the <code> the streaming view appends to.
function addCopyButtons(root) {
  for (const pre of root.querySelectorAll('pre')) {
    if (pre.querySelector(':scope > .copy-code')) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy-code';
    button.textContent = 'Copy';
    button.setAttribute('aria-label', 'Copy code');
    pre.prepend(button);
  }
}

// Links open in the system browser through the main process; the page itself
// never navigates. Copy buttons copy their block's code.
function handleClick(event) {
  const copy = event.target.closest?.('.copy-code');
  if (copy) {
    event.preventDefault();
    const code = (copy.parentElement?.querySelector('code')?.textContent ?? '').replace(/\n$/, '');
    copyText(code).then(() => { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1500); },
      () => { copy.textContent = 'Copy failed'; });
    return;
  }
  const anchor = event.target.closest?.('a');
  if (!anchor) return;
  event.preventDefault();
  const url = safeLinkUrl(anchor.getAttribute('href'));
  if (url) api.openExternal?.(url).catch(() => {});
}

// One streaming view per message: finished blocks render once, and each
// update only rebuilds the unfinished tail. Model text never becomes HTML.
export function Markdown({ text, className = '' }) {
  const target = useRef(null);
  const view = useRef(null);
  useLayoutEffect(() => {
    if (!target.current) return;
    view.current ??= createMarkdownView(target.current);
    view.current.update(text);
    addCopyButtons(target.current);
  }, [text]);
  return <div className={`message-content ${className}`} ref={target} onClick={handleClick} />;
}
