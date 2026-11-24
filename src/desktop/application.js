import { app } from 'electron';
import { homedir } from 'node:os';

// Shell shortcuts can start in the installation directory (or /). Set a
// writable workspace before importing modules that capture process.cwd().
if (app.isPackaged) process.chdir(homedir());
await import('./main.js');
