// These functions run in the demo's page. All profiles, dates, messages
// and browser events are examples. No desktop bridge is attached.
export async function populate() {
  const { orion: api, a11yDemo: demo } = window;
  demo.enableDictation();
  demo.windows = true;
  const view = await api.bots.view();
  const schedule = await api.schedule();
  const hours = n => new Date(Date.now() + n * 3_600_000).toISOString();
  const next = (hour, minute = 0, day) => {
    const time = new Date();
    time.setHours(hour, minute, 0, 0);
    while (time <= Date.now() || day !== undefined && day !== time.getDay()) time.setDate(time.getDate() + 1);
    return time.toISOString();
  };
  const roles = [
    ['Research', 'Compare suppliers, prices and delivery dates.'],
    ['Inbox', 'Review new mail and draft replies.'],
    ['Writing', 'Turn notes into clear emails and reports.'],
    ['Briefing', 'Summarize the day’s priorities every morning.'],
    ['Travel', 'Plan trips and compare itineraries.'],
  ];
  const bots = roles.map(([name, mission], i) => ({
    ...view.bots[0], id: i ? 'd100000' + i : view.bots[0].id, name, mission,
    enabled: true, runsDisabled: false, schedule: null, lastStatus: null, lastRunAt: null, nextRunAt: null,
    waitingForNetwork: false, recentRuns: [], lastReport: null, runs: 0, unreadReports: 0, notebook: '',
    workspace: 'C:/Users/Avery/Orion/Bots/' + name, computer: { ownFolder: true, ownBrowser: true },
  }));
  const [research, inbox, , briefing] = bots;
  inbox.lastRunAt = hours(-1.5);
  briefing.unreadReports = 1;
  research.notebook = 'Include shipping and the length of the warranty in price comparisons.';
  let nextId = 10101010;
  const task = (owner, name, when, at) => ({
    id: String(nextId++), botId: owner.id, name, schedule: when, nextRunAt: at,
    enabled: !!at, workspace: owner.workspace, approvalMode: 'ask', lastRunAt: hours(-24), lastStatus: 'Finished',
    prompt: owner.mission, recentRuns: [], newResults: 0, runs: 5,
  });
  const jobs = [
    task(research, 'Morning price check', '0 8 * * *', next(8)),
    task(research, 'Weekly supplier comparison', '30 15 * * 5', next(15, 30, 5)),
    task(research, 'Watch for delivery changes', 'every 4h', null),
    task(briefing, 'Prepare my daily brief', '0 7 * * *', next(7)),
  ];
  research.recentRuns = [
    [0, -6, 'Finished', 'Three suppliers checked. The lowest price is still within budget.'],
    [1, -25, 'Finished', 'Two suppliers now offer a shorter lead time.'],
    [0, -49, 'Needs attention', 'One supplier page required a fresh sign-in.'],
  ].map(([i, time, outcome, report]) => ({ taskName: jobs[i].name, taskId: jobs[i].id, started: hours(time), outcome, report }));
  for (const job of jobs) job.recentRuns = research.recentRuns.filter(run => run.taskId === job.id);
  api.bots.view = async () => ({ ...view, bots });
  api.schedule = async () => ({ ...schedule, jobs });
  api.autostart.status = async () => ({ supported: true, enabled: false, tray: 'the notification area' });
  await api.chats.setMode((await api.chats.list()).activeChatId, 'ask');
  demo.deliver({ type: 'schedule-changed' });
}

export async function postBoard() {
  const { orion: api, a11yDemo: demo } = window;
  const view = await api.chats.list();
  const chatId = view.activeChatId;
  const [, inbox, writing] = (await api.bots.view()).bots;
  const active = view.chats.find(item => item.id === chatId);
  Object.assign(active, { status: 'idle', phase: 'Ready', sessionId: 'sample-work' });
  demo.deliver({ type: 'chats:status', ...view });
  let seq = 100;
  const send = event => demo.deliver({ ...event, chatId, seq: ++seq });
  send({ type: 'run-start' });
  send({ type: 'state', phase: 'Thinking', busy: true });
  send({ type: 'message', entry: { id: 1, role: 'YOU', text: 'Compare the offers with @Inbox and @Writing. Which supplier can deliver by Friday?' } });
  const steps = [
    [2, inbox, 'Atlas can deliver on Thursday for $840. Beacon quoted $780 for Monday. Both prices include shipping.'],
    [3, writing, '@Inbox Does the Beacon offer mention expedited delivery?'],
    [4, inbox, 'No. Monday is the earliest date Beacon confirmed.'],
  ];
  const start = ([id, member]) => send({ type: 'step-start', id, speaker: member.id,
    label: (id === 4 ? 'Follow-up' : 'Bot board') + ' · @' + member.name });
  start(steps[0]);
  demo.finishExample = () => {
    for (const step of steps) {
      const [id, , detail] = step;
      if (step !== steps[0]) start(step);
      send({ type: 'step-finish', ok: true, id, summary: 'Posted', detail, duration_ms: 3100 });
    }
    send({ type: 'message', entry: { id: 5, role: 'ORION', text: '**Atlas meets Friday’s deadline.** The $840 quote includes shipping and arrives Thursday. Beacon saves $60, but its earliest confirmed delivery is Monday.' } });
    send({ type: 'finished', outcome: 'Finished' });
    send({ type: 'state', busy: false, phase: 'Ready' });
  };
}

export async function browserExamples(showTabs) {
  const chatId = (await window.orion.chats.list()).activeChatId;
  const { deliver } = window.a11yDemo;
  deliver({ type: 'browser-bookmarks', bookmarks: [
    { id: 'b1', title: 'Project library', url: 'https://library.example.org', note: 'Reference documents', folder: 'Project' },
    { id: 'b2', title: 'Market reports', url: 'https://economics.example.net', by: 'agent', folder: 'Research' },
    { id: 'b3', title: 'Research archive', url: 'https://archive.example.com', folder: 'Research' },
    { id: 'b4', title: 'Quarterly outlook', url: 'https://outlook.example.org', note: 'Updated Friday', folder: 'Research' },
    { id: 'b5', title: 'Supplier directory', url: 'https://catalog.example.net', by: 'agent', folder: 'Project' },
  ] });
  const tabs = showTabs ? [
    { id: 't1', url: 'https://catalog.example.org/rates', title: 'Winter rates', byAgent: true,
      handoff: { reason: 'Sign in to check the updated rates. I’ll continue when you’re ready.', since: Date.now() - 20_000, waiting: true } },
    { id: 't2', url: 'https://atlas.example.org', title: 'Atlas Library' },
  ] : [];
  deliver({ type: 'browser-state', view: { chatId, tabs, activeTabId: 't2', downloads: [], ownBrowser: true } });
}
