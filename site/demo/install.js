// Installs the demo backend as window.edith. Imported first by main.jsx:
// renderer modules read window.edith when they load.
import recording from './recorded.json';
import { createDemoBackend } from './backend.js';

const openLink = url => {
  try { if (['https:', 'http:', 'mailto:'].includes(new URL(url).protocol)) window.open(url, '_blank', 'noopener,noreferrer'); } catch { /* not a link */ }
};

// The app focuses its message box when it starts and after each reply. In a
// page, that would pull the visitor's keyboard focus into the demo and scroll
// the page to it, so focus waits until they use the demo, and never scrolls.
let engaged = false;
const engage = () => { engaged = true; };
window.addEventListener('pointerdown', engage, true);
window.addEventListener('keydown', engage, true);
const focus = HTMLElement.prototype.focus;
HTMLElement.prototype.focus = function focusInDemo(options) {
  if (engaged) focus.call(this, { ...options, preventScroll: true });
};

// The page around the demo has its own intro; skip the app's launch splash.
try { sessionStorage.setItem('edith.splashShown', '1'); } catch { /* storage unavailable: it plays */ }

export const backend = createDemoBackend(recording, { openLink });
window.edith = backend.api;
