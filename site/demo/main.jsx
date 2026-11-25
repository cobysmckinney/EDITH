// The website demo: the desktop app's own renderer, unchanged, running in a
// browser against the demo backend (install.js must stay the first import).
import './install.js';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../../src/desktop/renderer/App.jsx';
import '../../src/desktop/style.css';
import './demo.css';
import { startDriver } from './driver.js';

createRoot(document.getElementById('root')).render(<App />);
startDriver();
