import React from 'react';
import { createRoot } from 'react-dom/client';
import { BotProfiles } from './BotAvatar.jsx';
import { App } from './App.jsx';
import { ErrorBoundary } from './ErrorBoundary.jsx';
import { reportRendererError } from './error-report.js';
import '../style.css';
import { watchTyping } from './focus-policy.js';

// A prompt must not take focus from someone who is typing.
watchTyping(window);
// Errors nothing caught reach main as names only (./error-report.js).
window.addEventListener('error', event => reportRendererError({ kind: 'script', area: 'window', error: event.error }));
window.addEventListener('unhandledrejection', event => reportRendererError({ kind: 'rejection', area: 'window', error: event.reason }));
createRoot(document.getElementById('root')).render(<ErrorBoundary area="app"><BotProfiles><App /></BotProfiles></ErrorBoundary>);
