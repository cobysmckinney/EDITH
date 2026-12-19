// npm run design:review. Capture only the isolated demo, never an installed
// copy or the screen. The self-contained review opens locally without Orion.
import { nativeTheme } from 'electron';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { runDemo } from '../test/helpers/demo-window.js';
import { populate, postBoard, browserExamples } from './sample-work.js';

const source = path => readFileSync(new URL(path, import.meta.url), 'utf8');

// Keep only the demo's original animated SVG faces live above each capture.
// Never serialize a message, a page, a whole window or arbitrary markup.
function takeFaces() {
  const root = document.querySelector('dialog[open]') || document;
  const faces = [];
  for (const face of root.querySelectorAll('svg.bot-avatar:not(.face-still)')) {
    const { x, y, width, height } = face.getBoundingClientRect();
    if (!width || x < 0 || y < 0 || x + width > innerWidth || y + height > innerHeight) continue;
    if (face.closest('.avatar-expressions [aria-pressed=false]')) continue;
    const position = `left:${100 * x / innerWidth}%;top:${100 * y / innerHeight}%;width:${100 * width / innerWidth}%`;
    faces.push(`<span style="${position}">${face.outerHTML}</span>`);
    face.style.visibility = 'hidden';
  }
  return faces.join('');
}

runDemo(async window => {
  const page = window.webContents;
  const js = code => page.executeJavaScript(code, true);
  const run = (fn, ...args) => js(`(${fn})(...${JSON.stringify(args)})`);
  const wait = async selector => {
    for (let i = 0; i < 160; i++) {
      if (await js(`!!document.querySelector(${JSON.stringify(selector)})`)) return;
      await pause(50);
    }
    throw new Error(`Missing review control ${selector}`);
  };
  const click = async selector => {
    await wait(selector);
    await js(`document.querySelector(${JSON.stringify(selector)}).click()`);
    await pause(100);
  };
  const type = (selector, value) => run((s, text) => {
    const input = document.querySelector(s);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, selector, value);
  const scenes = [];
  const capture = async (id, name, description, selector) => {
    await wait(selector);
    if (!['invite', 'search', 'switch'].includes(id)) await js('document.activeElement?.blur()');
    await pause(300);
    const faces = await run(takeFaces);
    const images = [];
    for (const theme of ['dark', 'light']) {
      nativeTheme.themeSource = theme;
      page.invalidate();
      await pause(250);
      await page.capturePage(); // A resized window can still show the previous surface.
      await pause(90);
      const image = await page.capturePage();
      if (image.isEmpty()) throw new Error(`Empty capture for ${name}`);
      images.push(`<img class="${theme}" src="data:image/png;base64,${image.toPNG().toString('base64')}" alt="${name} in ${theme} mode">`);
    }
    await js("document.querySelectorAll('svg.bot-avatar').forEach(face => face.style.removeProperty('visibility'))");
    scenes.push(`<template id="${id}" data-title="${name}" data-description="${description}">${images.join('')}${faces}</template>`);
    console.log('Captured', name);
  };

  // Never photograph a theme transition halfway through. Live expressions
  // in the output follow the reader's own motion preference.
  await page.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  window.setContentSize(1200, 820);
  await wait('#input:not(:disabled)');
  // The website demo accepts focus only after a trusted interaction.
  for (const type of ['rawKeyDown', 'keyUp']) {
    await page.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 });
  }
  await run(populate);
  await click('#bots-list .bot-item:nth-child(2) .chat-open');
  await capture('research', 'Research', 'Switch bots from the sidebar. Each bot keeps its own work and draft.', '#input[placeholder*="Research"]');
  await js("document.getElementById('sidebar-search').focus()");
  await type('#sidebar-search', 'in');
  await capture('switch', 'Switch bots', 'Ctrl+Shift+K finds a bot. Press Enter to open it or Escape to return to your draft. Use Command on Mac.', '#bots-list .bot-item');
  await type('#sidebar-search', '');
  await click('#nav-bots');
  await capture('manage', 'Manage bots', 'Edit a profile, check its next run or see the tasks across all bots.', '.bots-page .rows .row');
  await click('#place-back');
  await click('#settings');
  await capture('appearance', 'Settings', 'Preview a theme, adjust text size or choose whether avatars move.', '#setting-theme');
  await click('#settings-tab-bots');
  await capture('defaults', 'Bots and tasks', 'The three buttons manage Research. The switches below apply across bots.', '#settings-current-bot');
  await js("document.getElementById('settings-search').focus()");
  await type('#settings-search', 'launch at login');
  await capture('search', 'Find a setting', 'Use Ctrl+, or Command+, to search. Enter takes you to the matching setting.', '.settings-results button');
  await type('#settings-search', '');
  await click('#settings-current-bot button:nth-child(2)');
  await capture('tasks', 'Scheduled tasks', 'Set schedules for this bot and pause individual tasks.', '.bots-page [data-task-id]');
  await click('#place-back');
  await click('#settings-current-bot button:nth-child(3)');
  await capture('computer', 'Local computer', 'A separate folder and browser profile on the same computer, with the same operating system permissions.', '.bots-page');
  await click('#place-back');
  await click('#place-back');
  await click('#new-bot');
  await click('.bot-starters button:nth-child(4)');
  await capture('create', 'Create a bot', 'Briefing offers a daily summary. Adjust its schedule or leave it off.', '#schedule-brief');
  await click('.custom-shape');
  await type('[aria-label="Width"]', 110);
  await type('[aria-label="Slant"]', 34);
  await capture('shape', 'Custom shape', 'Start from a preset and adjust its proportions. The preview shows how the bot moves.', '.look-dialog[open]');
  await click('.look-dialog .editor-actions .primary-button');
  await click('.custom-color');
  await type('.look-dialog .hex-input', '#5A78DE');
  await capture('color', 'Custom color', 'Choose a color on the wheel or enter a hex code.', '.color-wheel');
  await click('.look-dialog .editor-actions .primary-button');
  await click('#place-back');
  await wait('#input');
  await js("document.getElementById('input').focus()");
  await page.debugger.sendCommand('Input.insertText', { text: 'Compare the latest offers with @Inbox and @' });
  await capture('invite', 'Invite bots', 'Type @ to choose who can see this request and the board replies.', '#suggestions');
  await type('#input', '');
  await js("document.getElementById('input').blur()");
  await run(postBoard);
  await capture('working', 'Working together', 'Watch the active bot and its helpers work. Reduced motion keeps their expressions still.', '.step-head .face-working');
  await js('window.a11yDemo.finishExample()');
  await click('button.work-summary');
  await capture('board', 'Bot board', 'Expand a reply to see the exchange. Research gives you one recommendation.', '.board-post');
  await click('button.work-summary');
  await click('#browser-toggle');
  await wait('#browser-panel .browser-empty');
  await run(browserExamples, false);
  await capture('browser', 'Bot browser', 'The header shows which bot owns the tabs and whether it has a separate profile.', '.browser-empty');
  await click('#browser-library-toggle');
  await capture('bookmarks', 'Bookmarks', 'Search every saved page by title, site or note. Filter by folder or see what your bots saved.', '.browser-bookmark-filter');
  await click('#browser-library-page');
  await run(browserExamples, true);
  await click('#browser-library-toggle');
  await capture('tabs', 'Browser handoff', 'Find the tab waiting for you, take over, then hand it back to Research.', '#browser-panel');

  const style = source('../src/desktop/style.css').match(/\/\* Bot expressions\.[\s\S]*?(?=\.avatar-error \{)/)?.[0];
  if (!style) throw new Error('The bot expressions could not be found.');
  const html = source('review.html').replace('/* EXPRESSIONS */', () => style).replace('<!-- SCENES -->', () => scenes.join('\n'));
  const file = join(mkdtempSync(join(tmpdir(), 'orion-review-')), 'Orion.html');
  writeFileSync(file, html, { flag: 'wx' });
  console.log('Orion review saved to', file);
});
