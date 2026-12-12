// Wingman 27 mockups: the pieces every board draws (sidebar, header,
// composer, conversation, the right panel), as HTML strings that use the
// desktop's own class names from src/desktop/style.css and the u- classes of
// ui27.css. A board calls board({...}) with its scenes. Not shipped.
(function () {
  'use strict';
  const esc = value => String(value ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const narrow = () => window.matchMedia('(max-width: 760px)').matches;

  // Icons: the app's own drawings (icons.js) plus a few the boards need.
  const EXTRA = {
    expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15L6 16Z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
    flag: '<path d="M6 21V4M6 4h11l-2 4 2 4H6"/>',
    undo: '<path d="M9 7 4 12l5 5"/><path d="M4 12h10a6 6 0 0 1 0 12h-1" transform="translate(0 -6)"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8-8M16 7l2 2M14 9l2 2"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/>',
    window: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 9h18"/>',
    card: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 14h4M15 10h2"/>',
  };
  function icon(name, size = 18) {
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${EXTRA[name] ?? window.ICONS[name] ?? ''}</svg>`;
  }

  // The logo: src/desktop/renderer/Logo.jsx, drawn as a string.
  let logoCount = 0;
  function logo(size = 24, small = size <= 24) {
    const id = `l${++logoCount}`;
    const ends = small ? [8, 56] : [10, 54];
    return `<svg class="logo-mark" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true"><defs>
      <linearGradient id="g${id}" gradientUnits="userSpaceOnUse" x1="${ends[0]}" y1="0" x2="${ends[1]}" y2="0"><stop offset="0" stop-color="#ff9f7a"/><stop offset=".5" stop-color="#c58bff"/><stop offset="1" stop-color="#6fb4ff"/></linearGradient>
      <clipPath id="c${id}">${small ? '<rect width="64" height="64" rx="16"/>' : '<circle cx="32" cy="32" r="20"/>'}</clipPath></defs>
      <rect width="64" height="64" rx="16" fill="currentColor"/>
      ${small
        ? `<path d="M0 0H64V24L0 40Z" class="logo-cut" clip-path="url(#c${id})"/><path d="M8 35H20L26 45L32 35L38 45L44 35H56" fill="none" stroke="url(#g${id})" stroke-width="7.5" stroke-linecap="round" stroke-linejoin="round"/>`
        : `<path d="M0 0H64V26L0 39Z" class="logo-cut" clip-path="url(#c${id})"/><circle cx="32" cy="32" r="20" fill="none" class="logo-ring" stroke-width="3.4"/><path d="M11 34H22L27 41.5L32 34L37 41.5L42 34H53" fill="none" stroke="url(#g${id})" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round"/>`}
    </svg>`;
  }

  // A numbered note on the drawing; the scene's caption lists the same numbers.
  const callout = (number, where = 'top:4px;right:6px') => (number ? `<i class="callout" style="${where}">${number}</i>` : '');

  // ---------- Sample data (invented; no real people or sites) ----------
  const DATA = {
    needs: [
      { id: 'builds', title: "Clear out last year's builds", sub: 'Wants to delete files', status: 'attention' },
    ],
    chats: [
      { id: 'trip', title: 'Trip report for March', sub: 'Pinned · Tuesday', status: 'idle', pinned: true },
      { id: 'crm', title: 'Compare the three CRM vendors', sub: 'Reading contoso.example', status: 'working' },
      { id: 'room', title: 'Book the training room', sub: 'Working in its browser', status: 'working' },
      { id: 'invoices', title: 'Rename the invoices', sub: 'Finished · 2 h ago', status: 'done' },
      { id: 'policy', title: 'Summarize the telework policy', sub: 'Yesterday', status: 'idle' },
    ],
    bots: [
      { name: 'Supplier portal', sub: 'Today 9:00 AM', tone: 'idle' },
      { name: 'Timesheet reminder', sub: 'Friday 3:00 PM', tone: 'idle' },
      { name: 'Morning briefing', sub: 'Tomorrow 7:00 AM', tone: 'idle' },
    ],
  };

  // ---------- Sidebar ----------
  function statusIcon(status) {
    if (status === 'working') return '<span class="chat-icon chat-icon-working" aria-hidden="true"><span class="spinner"></span></span>';
    const glyph = { attention: '!', done: '✓', error: '✗' }[status] ?? '';
    return `<span class="chat-icon chat-icon-${status === 'idle' ? 'idle' : status}" aria-hidden="true">${glyph}</span>`;
  }
  function chatRow(chat, selected) {
    const css = { attention: 'awaiting_approval' }[chat.status] ?? chat.status;
    return `<li class="chat-item status-${css}${selected === chat.id ? ' selected' : ''}${chat.extraClass ? ` ${chat.extraClass}` : ''}">
      <button type="button" class="chat-open">${statusIcon(chat.status)}<span class="chat-text">
        <span class="chat-title">${esc(chat.title)}${chat.pinned ? `<span class="u-pinmark" title="Pinned">${icon('pin', 13)}</span>` : ''}</span>
        <span class="chat-sub">${chat.subHtml ?? esc(chat.sub)}</span></span></button>${chat.callout ?? ''}</li>`;
  }
  function group(id, label, count, body, { urgent = false, actions = '', callout: note = '' } = {}) {
    const badge = count > 0 ? (urgent ? `<span class="chat-badge">${count}</span>` : `<span class="group-count">${count}</span>`) : '';
    return `<section class="side-group ${id}-group has-callout"><h2 class="sidebar-heading group-heading ${id}-heading">
      <button type="button" class="group-toggle" aria-expanded="true">${icon('chevron', 12)}<span>${label}</span>${badge}</button>
      ${actions ? `<span class="group-actions">${actions}</span>` : ''}</h2>${body}${note}</section>`;
  }
  function botRow(bot) {
    const glyph = bot.tone === 'working' ? '<span class="bot-icon bot-icon-working"><span class="spinner"></span></span>'
      : `<span class="bot-icon bot-icon-${bot.tone === 'paused' ? 'paused' : bot.tone === 'attention' ? 'attention' : 'idle'}">${icon(bot.kind === 'task' ? 'clock' : 'bot', 14)}</span>`;
    return `<li class="bot-item bot-${bot.tone ?? 'idle'}${bot.selected ? ' selected' : ''}"><button type="button" class="chat-open">${glyph}
      <span class="chat-text"><span class="chat-title">${esc(bot.name)}</span><span class="chat-sub">${esc(bot.sub)}</span></span></button></li>`;
  }
  function place(name, label, current, extra = '') {
    return `<button type="button" class="u-place"${current === name ? ' aria-current="page"' : ''}>${icon({ skills: 'layers', memory: 'memory', history: 'clock', scripts: 'code', changes: 'shield', help: 'help', settings: 'settings', bots: 'bot' }[name], 16)}<span>${label}</span>${extra}</button>`;
  }
  function sidebar(options = {}) {
    const o = { needs: DATA.needs, chats: DATA.chats, bots: DATA.bots, selected: 'crm', place: '', update: null, admin: false, callouts: {}, ...options };
    const c = o.callouts;
    const pinnedFirst = [...o.chats].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
    const botActions = `<button type="button" class="icon-button" aria-label="New bot">${icon('plus', 14)}</button>`;
    return `<aside class="sidebar" aria-label="Chats and places">
      <div class="sidebar-top"><span class="brand">${logo(26, false)}Wingman</span>
        <button type="button" class="icon-button" aria-label="Hide sidebar">${icon('panel', 17)}</button></div>
      <div class="has-callout"><button type="button" class="u-search">${icon('search', 15)}<span class="u-search-label">Search chats</span><span class="u-kbd">Ctrl K</span></button>${callout(c.search, 'top:-6px;right:8px')}</div>
      <div class="has-callout"><button type="button" class="new-chat" style="width:calc(100% - 28px)">${icon('plus', 16)} New chat</button></div>
      <div class="sidebar-scroll">
        ${o.needs.length ? group('attention', 'Needs you', o.needs.length, `<ul class="side-list">${o.needs.map(chat => chatRow(chat, o.selected)).join('')}</ul>`, { urgent: true, callout: callout(c.needs, 'top:4px;right:6px') }) : ''}
        ${group('chats', 'Chats', o.chats.length, `<ul class="side-list">${pinnedFirst.map(chat => chatRow(chat, o.selected)).join('')}</ul>`, { callout: callout(c.chats, 'top:4px;right:6px') })}
        ${o.bots ? group('bots', 'Bots', o.bots.length, `<ul class="side-list">${o.bots.map(botRow).join('')}</ul>`, { actions: botActions, callout: callout(c.bots, 'top:4px;right:34px') }) : ''}
      </div>
      <nav class="u-places has-callout" aria-label="Places">
        ${place('skills', 'Skills', o.place)}${place('memory', 'Memory', o.place)}${place('history', 'History', o.place)}
        ${o.admin ? place('scripts', 'Scripts', o.place) + place('changes', 'Changes', o.place) : ''}${callout(c.places, 'top:10px;right:10px')}
      </nav>
      <div class="u-foot has-callout">
        <div class="u-foot-row">${place('help', 'Help', o.place)}${place('settings', 'Settings', o.place)}</div>
        ${o.update ? updateLine(o.update) : ''}${callout(c.foot, 'top:10px;right:10px')}
      </div>
    </aside>`;
  }

  // The update line (#736): state is ready, admin, working, insist or insist2.
  function updateLine(state) {
    const s = typeof state === 'string' ? { state } : state;
    const version = s.version ?? 'Wingman 27.2';
    if (s.state === 'admin') return `<div class="u-update"><span class="u-update-text">${esc(version)} is available<small>An administrator needs to install it</small></span><button type="button" class="outline-button small-button">Install…</button></div>`;
    if (s.state === 'working') return `<div class="u-update u-working"><span class="u-update-text">Updating to ${esc(version.replace('Wingman ', ''))}<small>Downloading · 40%</small><span class="u-meter"><span style="width:40%"></span></span></span></div>`;
    const insist = s.state === 'insist' || s.state === 'insist2';
    const note = s.state === 'insist2' ? 'Ready for 7 days · working chats keep going' : s.state === 'insist' ? 'Ready since Tuesday · working chats keep going' : 'Working chats keep going';
    return `<div class="u-update${insist ? ' u-insist' : ''}"><span class="u-update-text">${esc(version)} is ready<small>${note}</small></span>
      <button type="button" class="primary-button small-button">Restart</button>${s.state === 'insist2' ? '' : `<button type="button" class="icon-button u-update-dismiss" aria-label="Remind me in 3 days">×</button>`}</div>`;
  }

  // ---------- Chat header ----------
  function header(options = {}) {
    const o = { title: 'Compare the three CRM vendors', pill: null, done: true, browser: false, files: 0, filesOn: false, stop: false, menu: '', waiting: 1, bot: false, callouts: {}, ...options };
    const c = o.callouts;
    const showSidebar = narrow() || o.sidebarHidden;
    const pill = o.pill ? `<span class="status-pill tone-${o.pill.tone}">${esc(o.pill.label)}</span>` : '';
    return `<header class="chat-header">
      ${showSidebar ? `<button type="button" class="icon-button${o.waiting ? ' has-badge' : ''}" aria-label="Show sidebar">${icon('panel', 17)}${o.waiting ? `<span class="chat-badge sidebar-badge">${o.waiting}</span>` : ''}</button>` : ''}
      <div class="chat-heading">${o.bot ? `<span class="chat-heading-bot">${icon('bot', 17)}</span>` : ''}<h1>${esc(o.title)}</h1>${pill}</div>
      <div class="chat-tools has-callout">
        ${o.done && !o.bot ? `<button type="button" class="outline-button small-button u-done-button has-callout">${icon('check', 14)} Done${callout(c.done, 'top:-10px;right:-8px')}</button>` : ''}
        ${o.browser !== null ? `<button type="button" class="u-hbtn has-callout" aria-pressed="${o.browser}">${icon('globe', 16)}<span class="u-hlabel">Browser</span>${callout(c.browser, 'top:-10px;right:-6px')}</button>` : ''}
        ${o.files ? `<button type="button" class="u-hbtn has-callout" aria-pressed="${o.filesOn}">${icon('doc', 16)}<span class="u-hlabel">Files</span><span class="u-count">${o.files}</span>${callout(c.files, 'top:-10px;right:-6px')}</button>` : ''}
        <button type="button" class="icon-button has-callout" aria-label="Chat options" aria-expanded="${Boolean(o.menu)}"${o.menu ? ' style="background:var(--raised);color:var(--ink)"' : ''}>${icon('more', 18)}${callout(c.more, 'top:-10px;right:-8px')}</button>
        ${o.stop ? `<button type="button" class="stop-button">${icon('stop', 14)} Stop</button>` : ''}
        ${o.menu}
      </div></header>`;
  }
  function chatMenu(options = {}) {
    const o = { pinned: false, style: '', ...options };
    return `<div class="u-menu" role="menu" style="${o.style}">
      <button class="u-menu-item">${icon('copy', 16)}<span>Copy conversation</span></button>
      <button class="u-menu-item">${icon('pin', 16)}<span>${o.pinned ? 'Unpin' : 'Pin'}<small>Keeps it at the top of Chats and in History for good</small></span></button>
      <button class="u-menu-item">${icon('pencil', 16)}<span>Rename</span></button>
      <div class="u-menu-sep"></div>
      <button class="u-menu-item">${icon('pulse', 16)}<span>Activity and diagnostics</span></button>
      <button class="u-menu-item">${icon('chart', 16)}<span>Usage<small>91k tokens · $0.02 in this chat</small></span></button>
      <div class="u-menu-sep"></div>
      <button class="u-menu-item u-danger">${icon('trash', 16)}<span>Delete…</span></button></div>`;
  }

  // ---------- Composer ----------
  const MODES = {
    'Asks first': 'Wingman asks before it changes anything.',
    'Works on its own': 'Changes run without asking. Risky and Administrator actions still ask.',
    'Plans first': 'Wingman only reads, then shows a plan for you to approve.',
  };
  function modeMenu(current = 'Asks first', { foreground = false, style = '', note = 0 } = {}) {
    return `<div class="u-menu" role="menu" style="left:30px;width:330px;${style}">
      <div class="u-menu-head">This chat</div>
      ${Object.entries(MODES).map(([name, text]) => `<button class="u-menu-item${name === current ? ' u-hover' : ''}" role="menuitemradio" aria-checked="${name === current}"><span>${name}<small>${text}</small></span>${name === current ? `<span class="u-check">${icon('check', 16)}</span>` : ''}</button>`).join('')}
      <div class="u-menu-sep"></div>
      <div class="u-menu-head has-callout">All chats${callout(note, 'top:4px;right:8px')}</div>
      <label class="u-menu-item"><span>Let Wingman bring apps to the front<small>For work in apps on your screen. It may take the keyboard and mouse focus.</small></span><span class="toggle-track"${foreground ? ' style="background:var(--primary)"' : ''}></span></label>
    </div>`;
  }
  function attachMenu() {
    return `<div class="u-menu" role="menu" style="left:0;width:260px">
      <button class="u-menu-item">${icon('clip', 16)}<span>Attach files…<small>Or drop them on the message box</small></span></button>
      <button class="u-menu-item u-hover">${icon('folder', 16)}<span>Work in a folder…<small>Wingman reads and saves files there</small></span></button>
      <button class="u-menu-item">${icon('external', 16)}<span>Open Wingman's workspace</span></button></div>`;
  }
  function composer(options = {}) {
    const o = { text: '', placeholder: 'Message Wingman…', mode: 'Asks first', model: null, folder: null, menu: '', answer: false, attachOpen: false, modeOpen: false, callouts: {}, note: '', ...options };
    const c = o.callouts;
    const input = o.answer ? 'Answer the request above' : o.text ? esc(o.text) : o.placeholder;
    const modeClass = o.mode === 'Plans first' ? ' u-plan' : '';
    return `<footer class="chat-footer">${o.note}
      <div class="composer-dock"><div class="u-composer${o.text ? ' u-focused' : ''}${o.answer ? ' u-answer' : ''}">
        <div class="u-input-row"><div class="u-input${o.text ? ' u-typed' : ''}">${input}</div>
          ${o.answer ? '' : `<button type="button" class="send-button" aria-label="Send">${icon('arrow', 17)}</button>`}</div>
        <div class="u-tools has-callout">
          <button type="button" class="icon-button has-callout" aria-label="Attach" aria-expanded="${o.attachOpen}">${icon('clip', 17)}${callout(c.attach, 'top:-8px;right:-6px')}</button>
          <button type="button" class="icon-button" aria-label="Dictate">${icon('mic', 17)}</button>
          <button type="button" class="u-chip${modeClass} has-callout" aria-expanded="${o.modeOpen}" aria-label="Approval: ${o.mode}">${o.mode} ${icon('chevron', 14)}${callout(c.mode, 'top:-10px;right:-8px')}</button>
          ${o.folder ? `<span class="u-folder-chip has-callout">${icon('folder', 14)}<span>${esc(o.folder)}</span><button type="button" class="icon-button" aria-label="Stop working in this folder">×</button>${callout(c.folder, 'top:-10px;right:-8px')}</span>` : ''}
          <span class="u-tools-spacer"></span>
          ${o.model ? `<button type="button" class="u-chip u-quiet has-callout" aria-label="Model">${esc(o.model)} ${icon('chevron', 14)}${callout(c.model, 'top:-10px;right:-8px')}</button>` : ''}
          ${o.attachOpen ? attachMenu() : ''}${o.modeOpen ? modeMenu(o.mode, o.modeMenu) : ''}${o.menu}
        </div></div></div></footer>`;
  }

  // ---------- Conversation ----------
  const user = text => `<div class="message message-user"><div class="message-content">${text}</div></div>`;
  function reply({ fold = '8 steps, 6 seconds', html = '', live = null, extra = '', outcome = '' } = {}) {
    return `<article class="turn"><div class="message-author"><span class="avatar">${logo(24)}</span>Wingman ${outcome}</div>
      ${live ? liveWork(live) : fold ? `<div class="work work-folded"><button type="button" class="work-summary"><span class="disclosure">${icon('chevron', 12)}</span>${fold}</button></div>` : ''}
      ${html ? `<div class="answer"><div class="message-content">${html}</div></div>` : ''}${extra}</article>`;
  }
  function liveWork({ steps = [], status = 'Working', time = '0:12', waiting = /^Waiting/.test(status) }) {
    return `<div class="work work-live"><ul class="work-list">${steps.map(step => `<li class="step step-${step.state ?? 'done'}"><div class="step-head">
      <span class="step-icon">${step.state === 'running' ? '<span class="spinner"></span>' : step.state === 'failed' ? '✗' : '✓'}</span>
      <span class="step-action">${esc(step.action)}</span><span class="step-target">${esc(step.target ?? '')}</span>${step.duration ? `<span class="step-duration">${step.duration}</span>` : ''}</div></li>`).join('')}</ul>
      ${waiting ? `<div class="live-status" style="color:var(--attention)">${icon('bell', 15)}${esc(status)}<span class="live-time">${time}</span></div>` : `<div class="live-status"><span class="spinner"></span>${esc(status)}<span class="live-time">${time}</span></div>`}</div>`;
  }
  function chat(options = {}) {
    const o = { header: {}, messages: '', composer: {}, banner: '', overlay: '', ...options };
    return `<section class="chat">${header(o.header)}
      <div class="u-conv"><div class="conversation-inner">${o.banner}<div class="u-msgs">${o.messages}</div></div></div>
      ${composer(o.composer)}${o.overlay}</section>`;
  }
  const CRM_MESSAGES = () => user('Compare the three CRM vendors on our shortlist: price per seat, where they host data, and contract length. Put it in a table.')
    + reply({ html: '<p><strong>Contoso Relate</strong> is the best fit: hosting in Frankfurt, monthly billing and the lowest price per seat for 40 users.</p><div class="table-wrap"><table><thead><tr><th>Vendor</th><th>Per seat</th><th>Hosting</th><th>Contract</th></tr></thead><tbody><tr><td>Contoso Relate</td><td>$29</td><td>EU (Frankfurt)</td><td>Monthly</td></tr><tr><td>Fabrikam CRM</td><td>$34</td><td>US, EU on request</td><td>12 months</td></tr><tr><td>Northwind Sales</td><td>$31</td><td>US only</td><td>24 months</td></tr></tbody></table></div>' });

  // ---------- The right panel ----------
  function panelHead({ on = 'browser', files = 0, scope = '', solo = false, wide = false, waiting = 0, callouts = {} } = {}) {
    const back = solo || narrow();
    // With the whole window the sidebar is hidden: its button keeps the count
    // of chats that need the user, so a waiting chat is never out of sight.
    const sidebarButton = `<button type="button" class="icon-button has-callout${waiting ? ' has-badge' : ''}" aria-label="Show sidebar">${icon('panel', 17)}${waiting ? `<span class="chat-badge sidebar-badge">${waiting}</span>` : ''}${callout(callouts.badge, 'top:-10px;left:-8px')}</button>`;
    return `<div class="u-panel-head has-callout">
      ${back ? `${sidebarButton}<button type="button" class="u-back-chat">${icon('back', 16)}Chat</button>` : ''}
      <div class="u-switch has-callout" role="group" aria-label="Show">
        <button type="button" aria-pressed="${on === 'browser'}">${icon('globe', 15)}Browser</button>
        <button type="button" aria-pressed="${on === 'files'}">${icon('doc', 15)}Files${files ? ` <span class="u-count">${files}</span>` : ''}</button>${callout(callouts.switch, 'top:-8px;right:-8px')}
      </div>
      <span class="u-scope has-callout">${scope}${callout(callouts.scope, 'top:-10px;left:-16px')}</span><span style="flex:1"></span>
      ${back ? '' : `<button type="button" class="icon-button has-callout" aria-pressed="${wide}" aria-label="Use the whole window">${icon('expand', 16)}${callout(callouts.wide, 'top:-8px;right:-6px')}</button>
      <button type="button" class="icon-button" aria-label="Close the panel" style="font-size:17px">×</button>`}
    </div>`;
  }
  function browserPanel(options = {}) {
    const o = { tabs: [], url: '', secure: true, page: '', bars: '', empty: '', files: 0, scope: '', waiting: 1, callouts: {}, ...options };
    const c = o.callouts;
    const tabs = o.tabs.map(tab => `<div class="browser-tab${tab.selected ? ' selected' : ''}${tab.unloaded ? ' u-unloaded' : ''}">
      <button type="button" role="tab" class="browser-tab-open">${tab.alert ? '<span class="browser-tab-alert">!</span>' : tab.loading ? '<span class="spinner"></span>' : tab.agent ? '<span class="browser-agent-dot"></span>' : ''}<span class="browser-tab-title">${esc(tab.title)}</span></button>
      <button type="button" class="icon-button browser-tab-close" aria-label="Close tab">×</button></div>`).join('');
    const body = o.empty
      ? `<div class="browser-empty">${o.empty}</div>`
      : `<div class="browser-toolbar">
          <button type="button" class="icon-button">${icon('back', 16)}</button><button type="button" class="icon-button" disabled>${icon('arrow', 16)}</button>
          <button type="button" class="icon-button">${icon('reload', 16)}</button>
          <form class="browser-address" onsubmit="return false"><span class="browser-security${o.secure ? ' secure' : ''}">${icon('lock', 13)}</span><input type="url" value="${esc(o.url)}" aria-label="Address"></form>
          <button type="button" class="icon-button">${icon('search', 16)}</button><button type="button" class="icon-button browser-star">${icon('star', 16)}</button>
          <button type="button" class="icon-button">${icon('bookmarks', 16)}</button><button type="button" class="icon-button">${icon('settings', 15)}</button></div>
        ${o.bars}<div class="browser-stage has-callout">${o.page}${callout(c.stage, 'top:10px;left:10px')}</div>`;
    return `<section class="browser-panel" aria-label="This chat's browser">
      ${panelHead({ on: 'browser', files: o.files, scope: o.scope, solo: o.solo, waiting: o.waiting, callouts: c })}
      ${o.tabs.length ? `<header class="browser-head has-callout"><div class="browser-tabs" role="tablist">${tabs}<button type="button" class="icon-button" aria-label="New tab">${icon('plus', 16)}</button></div>${callout(c.tabs, 'top:2px;right:12px')}</header>` : ''}
      ${body}</section>`;
  }
  function filesPanel(options = {}) {
    const o = { docs: [{ title: 'CRM comparison.pdf', kind: 'doc', selected: true }, { title: 'Vendor notes.xlsx', kind: 'table' }], page: DOC_PAGE, scope: '', files: 2, waiting: 1, callouts: {}, ...options };
    return `<section class="browser-panel" aria-label="This chat's files">
      ${panelHead({ on: 'files', files: o.files, scope: o.scope, solo: o.solo, waiting: o.waiting, callouts: o.callouts })}
      <div class="u-doc-list">${o.docs.map(doc => `<button type="button" class="u-doc-tab" aria-pressed="${Boolean(doc.selected)}">${icon(doc.kind, 15)}<span>${esc(doc.title)}</span></button>`).join('')}</div>
      <div class="u-stage">${o.page}</div>
      <div class="artifact-link"><span class="artifact-link-text"><span>Saved in Documents\\Wingman</span><span class="artifact-link-url">CRM comparison.pdf · 2 pages</span></span>
        <button type="button" class="text-button small-button">Open</button><button type="button" class="text-button small-button">Show in folder</button></div>
    </section>`;
  }
  const DOC_PAGE = `<div class="u-docpage"><h3>CRM vendor comparison</h3><p style="color:#6b7280">Prepared by Wingman · 11 December</p>
    <h4>Recommendation</h4><p>Contoso Relate meets every requirement: data stays in the EU, billing is monthly and the price per seat is the lowest of the three.</p>
    <table><tr><th>Vendor</th><th>Per seat</th><th>Hosting</th><th>Contract</th></tr><tr><td>Contoso Relate</td><td>$29</td><td>EU</td><td>Monthly</td></tr><tr><td>Fabrikam CRM</td><td>$34</td><td>US, EU on request</td><td>12 months</td></tr><tr><td>Northwind Sales</td><td>$31</td><td>US</td><td>24 months</td></tr></table>
    <h4>Sources</h4><p>Vendor pricing pages, read 11 December.</p></div>`;

  // Web pages, drawn as the sites would draw them (invented sites).
  const WEB = {
    pricing: (highlight = false) => `<div class="u-web"><div class="u-web-bar"><b>Contoso Relate</b><span>Product</span><span>Pricing</span><span>Security</span><span>Sign in</span></div>
      <div class="u-web-body"><h3>Simple pricing for growing teams</h3><p>Billed monthly. Cancel any time. All data hosted in Frankfurt, Germany.</p>
      <div class="u-web-cards"><div class="u-web-card"><b>Starter</b><i>$19</i><span>per seat · up to 10 seats</span></div><div class="u-web-card${highlight ? ' u-web-hl' : ''}"><b>Team</b><i>$29</i><span>per seat · 11 to 100 seats</span></div><div class="u-web-card"><b>Enterprise</b><i>Ask us</i><span>SSO, audit log, EU or US hosting</span></div></div></div></div>`,
    rooms: () => `<div class="u-web"><div class="u-web-bar"><b>Facilities · Room booking</b><span>My bookings</span><span>Help</span></div>
      <div class="u-web-body"><h3>Training room B-214</h3><p>Seats 24 · projector · video conferencing</p>
      <table class="u-web-table"><tr><th>Thursday 18 Dec</th><th>Status</th></tr><tr><td>08:00 – 12:00</td><td>Free</td></tr><tr><td>13:00 – 17:00</td><td>Booked</td></tr></table>
      <span class="u-web-button">Book 08:00 – 12:00</span></div></div>`,
    signin: () => `<div class="u-web"><div class="u-web-bar"><b>Facilities</b></div><div class="u-web-body" style="max-width:360px"><h3>Sign in</h3><p>Use your work account to book rooms.</p>
      <div class="u-web-field"><label>Email</label><div></div></div><div class="u-web-field"><label>Password</label><div></div></div><span class="u-web-button">Sign in</span></div></div>`,
    portal: () => `<div class="u-web"><div class="u-web-bar"><b>Travel portal</b></div><div class="u-web-body"><h3>Choose how to sign in</h3><p>This site asks for your smart card certificate.</p></div></div>`,
  };

  // ---------- Pages in the main area ----------
  function page(inner, { back = true } = {}) {
    return `<div class="u-page-wrap">${back ? `<button type="button" class="text-button u-page-back">${icon('back', 15)} Back to chat</button>` : ''}<div class="page">${inner}</div></div>`;
  }

  // ---------- The window ----------
  // sidebar: options for sidebar() or false (hidden). panel: HTML of the right
  // panel. solo: the panel has the whole window. At 480 px the sidebar is an
  // overlay (narrowSidebar) and an open panel always has the whole window.
  function windowFrame(options = {}) {
    const o = { sidebar: {}, main: '', panel: '', solo: false, narrowSidebar: false, overlay: '', ...options };
    const small = narrow();
    const solo = Boolean(o.panel) && (o.solo || small);
    const showSidebar = o.sidebar !== false && (!small || o.narrowSidebar);
    const classes = ['app-shell'];
    if (o.panel) classes.push('browser-open');
    if (solo) classes.push('browser-solo');
    if (!showSidebar) classes.push('sidebar-collapsed');
    return `<div class="${classes.join(' ')}">${o.sidebar !== false ? sidebar(o.sidebar) : ''}${small && showSidebar ? '<div class="sidebar-scrim"></div>' : ''}
      <main class="main-pane">${o.main}</main>${o.panel}${o.overlay}</div>`;
  }

  // ---------- Boards ----------
  const BOARDS = [
    ['m01-main-window', 'M1', 'Main window without the tab strip'],
    ['m02-chat-lifecycle', 'M2', 'Chat lifecycle: Needs you, Working, Done, Pin, History'],
    ['m03-approvals', 'M3', 'Approvals and questions'],
    ['m04-composer-header', 'M4', 'Composer and chat header'],
    ['m05-first-run', 'M5', 'First run'],
    ['m06-settings', 'M6', 'Settings'],
    ['m07-updates', 'M7', "Update line and What's new"],
    ['m08-search', 'M8', 'Search and command palette'],
    ['m09-bots', 'M9', 'Bots with scheduled tasks'],
    ['m10-help', 'M10', 'Help home'],
    ['m11-live-work-type', 'M11', 'Live work and the type scale'],
    ['m12-browser-per-chat', 'M12', 'The Browser panel per chat'],
  ];
  function themeSwitch() {
    const current = new URLSearchParams(location.search).get('theme') ?? 'system';
    if (current !== 'system') document.documentElement.dataset.theme = current;
    return `<div class="board-switch" role="group" aria-label="Theme">${['system', 'light', 'dark'].map(theme => `<button type="button" aria-pressed="${theme === current}" onclick="location.search='theme=${theme}'">${theme[0].toUpperCase() + theme.slice(1)}</button>`).join('')}</div>`;
  }
  function board(def) {
    document.title = `${def.id} · ${def.title} · Wingman 27 mockups`;
    document.body.className = 'board';
    const small = narrow();
    const nav = BOARDS.map(([file, id]) => `<a href="${file}.html${location.search}"${id === def.id ? ' aria-current="page" style="color:var(--ink);font-weight:600"' : ''}>${id}</a>`).join('');
    const scenes = def.scenes.map((scene, index) => ({ ...scene, letter: scene.letter ?? String.fromCharCode(65 + index) }))
      .filter(scene => !scene.only || (scene.only === 'narrow') === small).map(scene => {
      const letter = scene.letter;
      const height = small ? (scene.narrowHeight ?? scene.height ?? 760) : (scene.height ?? 820);
      const notes = (scene.notes ?? []).map((note, i) => `<li><i class="callout">${i + 1}</i><span>${note}</span></li>`).join('');
      const body = scene.tiles
        ? `<div class="scene-strip cols-${small ? 1 : scene.cols ?? 2}">${scene.tiles.map(tile => `<div class="scene-tile"><div class="scene-tile-label">${tile.label}</div><div class="scene-tile-body" style="${tile.style ?? ''}">${typeof tile.html === 'function' ? tile.html() : tile.html}</div></div>`).join('')}</div>`
        : `<div class="scene-frame${scene.mono ? ' u-mono' : ''}" style="--scene-height:${height}px">${scene.html()}</div>`;
      return `<section class="scene" id="scene-${letter.toLowerCase()}"><div class="scene-caption"><span class="scene-letter">${letter}</span><div><h2>${scene.title}</h2>${scene.lead ? `<p>${scene.lead}</p>` : ''}</div></div>
        ${body}${notes ? `<ol class="scene-notes">${notes}</ol>` : ''}</section>`;
    }).join('');
    const questions = def.questions?.length ? `<section class="board-q"><h2>For the owner</h2><ol>${def.questions.map(q => `<li><strong>${q.q}</strong> ${q.rec ? `<br>Recommendation: ${q.rec}` : ''}</li>`).join('')}</ol></section>` : '';
    document.body.innerHTML = `<header class="board-head"><div><p class="board-kicker">Wingman 27 mockups · Board ${def.id} · ${def.issues.map(n => `#${n}`).join(' ')}</p>
      <h1>${def.title}</h1><p class="board-lead">${def.lead}</p><nav class="board-nav"><a href="index.html${location.search}">All boards</a>${nav}</nav></div>${themeSwitch()}</header>
      ${scenes}${questions}`;
  }

  window.K = { esc, icon, logo, callout, DATA, sidebar, chatRow, updateLine, header, chatMenu, modeMenu, attachMenu, composer, user, reply, liveWork, chat, CRM_MESSAGES,
    panelHead, browserPanel, filesPanel, DOC_PAGE, WEB, page, windowFrame, narrow, board, BOARDS };
})();
