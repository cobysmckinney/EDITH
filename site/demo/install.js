// Installs the demo backend as window.wingman. Imported first by main.jsx:
// renderer modules read window.wingman when they load.
import recording from './recorded.json';
import { createDemoBackend } from './backend.js';
import { installFocusGate } from './focus-gate.js';

const openLink = url => {
  try { if (['https:', 'http:', 'mailto:'].includes(new URL(url).protocol)) window.open(url, '_blank', 'noopener,noreferrer'); } catch { /* not a link */ }
};

// Focus stays with the page until the visitor clicks or types in the demo.
installFocusGate(window, HTMLElement.prototype);

// The page around the demo has its own intro; skip the app's launch splash.
try { sessionStorage.setItem('wingman.splashShown', '1'); } catch { /* storage unavailable: it plays */ }

export const backend = createDemoBackend(recording, { openLink });
window.wingman = backend.api;
