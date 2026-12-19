// The website demo: the desktop app's own renderer, unchanged, running in a
// browser against the demo backend (install.js must stay the first import).
import './install.js';
import '../../src/desktop/renderer/main.jsx';
import './demo.css';
import { startDriver } from './driver.js';

startDriver();
