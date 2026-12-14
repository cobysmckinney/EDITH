// Browser QoL mockups: the pieces the three direction boards share, on top
// of ../kit.js (window.K). Strings of HTML that use the desktop's class names
// (src/desktop/style.css), the u- classes of ../ui27.css and the b- classes
// of browser.css. Not shipped.
(function () {
  'use strict';
  const { esc, narrow, panelHead, callout } = K;

  // Icons the browser boards need beyond the app's and the kit's.
  const EXTRA = {
    tabs: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
    zoom: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 4.5 4.5M8 10.5h5M10.5 8v5"/>',
    history: '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1"/><path d="M3.5 4.5v4h4"/><path d="M12 7.5V12l3 2"/>',
    warn: '<path d="M12 4 3 19.5h18L12 4Z"/><path d="M12 10v4.2M12 17h.01"/>',
    library: '<path d="M5 4v16M10 4v16M14.5 4.5l4.5 15"/>',
    hand: '<path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V11m0-1.5a1.5 1.5 0 0 1 3 0V11m0-.5a1.5 1.5 0 0 1 3 0v4.5a5 5 0 0 1-5 5h-1.2a5 5 0 0 1-4-2L4.6 14.6a1.5 1.5 0 0 1 2.3-1.9L8 14"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    tune: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/>',
    chevronDown: '<path d="m6 9 6 6 6-6"/>',
    chevronUp: '<path d="m6 15 6-6 6 6"/>',
    arrowRight: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    file: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/>',
    moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z"/>',
  };
  function icon(name, size = 16) {
    if (!EXTRA[name]) return K.icon(name, size);
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${EXTRA[name]}</svg>`;
  }

  // The operating system's pointer, drawn where a hover happens.
  function pointer(x, y, kind = 'hand') {
    const shape = kind === 'hand'
      ? '<path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V11V9.5a1.5 1.5 0 0 1 3 0V11v-.5a1.5 1.5 0 0 1 3 0v4.5a5 5 0 0 1-5 5h-1.2a5 5 0 0 1-4-2L4.6 14.6a1.5 1.5 0 0 1 2.3-1.9L8 14Z" fill="#fff" stroke="#000" stroke-width="1.3" stroke-linejoin="round"/>'
      : '<path d="M5 3v15l4-4 3 6 2.5-1-3-6h6L5 3Z" fill="#fff" stroke="#000" stroke-width="1.3" stroke-linejoin="round"/>';
    return `<svg class="b-pointer" style="left:${x};top:${y}" width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">${shape}</svg>`;
  }

  // A site's mark: the first letter of its host on a plain tile, in place of
  // a favicon (monochrome, costs no request; see RESEARCH.md).
  const site = (host, extra = '') => `<span class="b-site${extra ? ` ${extra}` : ''}" aria-hidden="true">${esc(host.replace(/^www\./, '')[0].toUpperCase())}</span>`;

  // An address as the bar shows it at rest: the host in ink, the rest muted.
  function address(url) {
    const match = /^(https?):\/\/([^/]+)(.*)$/.exec(url);
    if (!match) return { host: url, path: '', scheme: '' };
    return { scheme: match[1], host: match[2], path: match[3] === '/' ? '' : match[3] };
  }

  // ---------- Sample data (invented; no real people or sites) ----------
  const BOOKMARKS = [
    { title: 'Room booking', url: 'https://facilities.example/rooms', note: 'Use for any room or desk booking', folder: 'Work' },
    { title: 'Travel portal', url: 'https://travel.example.gov/', note: 'Signs in with the smart card', by: 'agent', folder: 'Travel' },
    { title: 'Contoso Relate pricing', url: 'https://contoso.example/pricing', note: '', folder: 'CRM shortlist' },
    { title: 'Timesheets', url: 'https://hr.example/time', note: 'Submit by Friday 3 PM', folder: 'Work' },
    { title: 'Expense policy', url: 'https://intranet.example/policies/expenses', note: '', folder: 'Work' },
    { title: 'Fabrikam CRM security', url: 'https://fabrikam.example/security', note: 'SOC 2 report is behind a form', by: 'agent', folder: 'CRM shortlist' },
    { title: 'Supplier portal', url: 'https://suppliers.example/orders', note: 'The Supplier portal bot reads this', by: 'agent', folder: 'Work' },
  ];
  const CRM_TABS = [
    { title: 'Fabrikam CRM pricing', host: 'fabrikam.example', by: 'agent' },
    { title: 'Contoso Relate pricing', host: 'contoso.example', by: 'agent', selected: true, agent: true },
    { title: 'Northwind Sales plans', host: 'northwind.example', by: 'agent' },
    { title: 'G2 reviews: CRM', host: 'g2.example', by: 'user' },
  ];
  const MANY_TABS = [
    { title: 'Fabrikam CRM pricing', host: 'fabrikam.example', by: 'agent' },
    { title: 'Fabrikam security', host: 'fabrikam.example', by: 'agent', unloaded: true },
    { title: 'Northwind Sales plans', host: 'northwind.example', by: 'agent', unloaded: true },
    { title: 'Northwind hosting', host: 'northwind.example', by: 'agent' },
    { title: 'Contoso Relate pricing', host: 'contoso.example', by: 'agent', selected: true, agent: true },
    { title: 'Contoso security', host: 'contoso.example', by: 'agent', loading: true },
    { title: 'G2 reviews: CRM', host: 'g2.example', by: 'user' },
    { title: 'Analyst note 2026', host: 'analyst.example', by: 'user', unloaded: true },
    { title: 'Data residency FAQ', host: 'contoso.example', by: 'agent' },
  ];

  // ---------- Web pages, drawn as the sites would draw them ----------
  // Their own colours in either theme, like K.WEB.
  const PAGE = {
    pricing: K.WEB.pricing,
    signin: K.WEB.signin,
    // Contoso's pricing page with its links; hover: the link under the pointer.
    links: (hover = '') => `<div class="u-web"><div class="u-web-bar"><b>Contoso Relate</b><span>Product</span><span>Pricing</span><span>Security</span><span>Sign in</span></div>
      <div class="u-web-body"><h3>Simple pricing for growing teams</h3><p>Billed monthly. Cancel any time. All data hosted in Frankfurt, Germany.</p>
      <div class="u-web-cards"><div class="u-web-card"><b>Starter</b><i>$19</i><span>per seat · up to 10 seats</span></div><div class="u-web-card"><b>Team</b><i>$29</i><span>per seat · 11 to 100 seats</span></div><div class="u-web-card"><b>Enterprise</b><i>Ask us</i><span>SSO, audit log, EU or US hosting</span></div></div>
      <p style="margin-top:16px">Questions about where your data lives? Read the <a class="b-wl${hover === 'residency' ? ' b-wl-hover' : ''}">data residency FAQ</a>, the <a class="b-wl${hover === 'dpa' ? ' b-wl-hover' : ''}">data processing agreement</a> or our <a class="b-wl${hover === 'trust' ? ' b-wl-hover' : ''}">trust report</a>.</p></div></div>`,
    rooms: (ring = false) => `<div class="u-web"><div class="u-web-bar"><b>Facilities · Room booking</b><span>My bookings</span><span>Help</span></div>
      <div class="u-web-body"><h3>Training room B-214</h3><p>Seats 24 · projector · video conferencing</p>
      <table class="u-web-table"><tr><th>Thursday 18 Dec</th><th>Status</th></tr><tr><td>08:00 – 12:00</td><td>Free</td></tr><tr><td>13:00 – 17:00</td><td>Booked</td></tr></table>
      <span class="u-web-button${ring ? ' b-ring' : ''}">Book 08:00 – 12:00</span></div></div>`,
    resources: () => `<div class="u-web"><div class="u-web-bar"><b>Contoso Relate</b><span>Product</span><span>Pricing</span><span>Security</span></div>
      <div class="u-web-body"><h3>Security and compliance</h3><p>Download our reports. Some need a short form.</p>
      <p><a class="b-wl">Security whitepaper (PDF, 2.4 MB)</a><br><a class="b-wl">ISO 27001 certificate (PDF, 310 KB)</a><br><a class="b-wl">Subprocessor list (XLSX, 48 KB)</a></p></div></div>`,
    blank: () => '',
  };

  // ---------- Panel parts ----------
  // The tile a scene shows: the panel alone, at a panel's width.
  function tile(label, html, height = 470) {
    return { label, style: 'padding:0', html: () => `<div class="app-shell browser-open b-tile" style="height:${height}px">${typeof html === 'function' ? html() : html}</div>` };
  }
  // The Browser panel: M12's head (Browser and Files, whose browser, the
  // whole window, close), then the direction's own rows, the page and a foot.
  function panel({ scope = 'This chat\'s browser · <strong>4 tabs</strong>', waiting = 0, solo = false, callouts = {}, rows = '', body = '', foot = '', side = '' } = {}) {
    return `<section class="browser-panel" aria-label="This chat's browser">
      ${panelHead({ on: 'browser', scope, solo, waiting, callouts })}
      ${rows}<div class="b-body">${side}<div class="browser-stage b-stage has-callout">${body}</div></div>${foot}</section>`;
  }

  // Board chrome for this folder: the kit's board() with links among the
  // directions instead of the M boards.
  const DIRECTIONS = [
    ['a-classic', 'A', 'Classic, made solid'],
    ['b-compact', 'B', 'Compact: vertical tabs and one command field'],
    ['c-wingman', 'C', 'Wingman-first: one Library and an activity line'],
  ];
  function themeSwitch() {
    const current = new URLSearchParams(location.search).get('theme') ?? 'system';
    if (current !== 'system') document.documentElement.dataset.theme = current;
    return `<div class="board-switch" role="group" aria-label="Theme">${['system', 'light', 'dark'].map(theme => `<button type="button" aria-pressed="${theme === current}" onclick="location.search='theme=${theme}'">${theme[0].toUpperCase() + theme.slice(1)}</button>`).join('')}</div>`;
  }
  function board(def) {
    document.title = `${def.id} · ${def.title} · Browser QoL mockups`;
    document.body.className = 'board';
    const small = narrow();
    const nav = DIRECTIONS.map(([file, id, title]) => `<a href="${file}.html${location.search}"${id === def.id ? ' aria-current="page" style="color:var(--ink);font-weight:600"' : ''}>${id} · ${title}</a>`).join('');
    const scenes = def.scenes.map((scene, index) => ({ ...scene, letter: scene.letter ?? String(index + 1) })).map(scene => {
      const height = small ? (scene.narrowHeight ?? scene.height ?? 760) : (scene.height ?? 760);
      const notes = (scene.notes ?? []).map((note, i) => `<li><i class="callout">${i + 1}</i><span>${note}</span></li>`).join('');
      const body = scene.tiles
        ? `<div class="scene-strip cols-${small ? 1 : scene.cols ?? 2}">${scene.tiles.map(t => `<div class="scene-tile"><div class="scene-tile-label">${t.label}</div><div class="scene-tile-body" style="${t.style ?? ''}">${typeof t.html === 'function' ? t.html() : t.html}</div></div>`).join('')}</div>`
        : `<div class="scene-frame" style="--scene-height:${height}px">${scene.html()}</div>`;
      return `<section class="scene" id="scene-${scene.letter.toLowerCase()}"><div class="scene-caption"><span class="scene-letter">${def.id}${scene.letter}</span><div><h2>${scene.title}</h2>${scene.lead ? `<p>${scene.lead}</p>` : ''}</div></div>
        ${body}${notes ? `<ol class="scene-notes">${notes}</ol>` : ''}</section>`;
    }).join('');
    const facts = def.facts ? `<section class="board-q b-facts"><h2>${def.facts.title}</h2><ul>${def.facts.items.map(item => `<li>${item}</li>`).join('')}</ul></section>` : '';
    const questions = def.questions?.length ? `<section class="board-q"><h2>For the owner</h2><ol>${def.questions.map(q => `<li><strong>${q.q}</strong>${q.rec ? `<br>Recommendation: ${q.rec}` : ''}</li>`).join('')}</ol></section>` : '';
    document.body.innerHTML = `<header class="board-head"><div><p class="board-kicker">Browser QoL mockups · Direction ${def.id} · builds on M12</p>
      <h1>${def.title}</h1><p class="board-lead">${def.lead}</p><nav class="board-nav"><a href="index.html${location.search}">All directions</a>${nav}<a href="../m12-browser-per-chat.html${location.search}">M12 baseline</a></nav></div>${themeSwitch()}</header>
      ${facts}${scenes}${questions}`;
  }

  window.B = { icon, pointer, site, address, BOOKMARKS, CRM_TABS, MANY_TABS, PAGE, tile, panel, board, DIRECTIONS, callout, esc };
})();
