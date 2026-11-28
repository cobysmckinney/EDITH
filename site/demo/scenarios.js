// The website demo's scenarios. site/demo/record.js plays each one through
// the real desktop app with a scripted model (rounds: what the model says or
// which tool it calls, in order; {HOME} is the recording's home folder) and
// records what the UI receives. In the browser, a request is matched to a
// scenario by its keywords and the recording is replayed.
const call = (name, args, extra = {}) => ({ tool: { name, args }, ...extra });
const plan = (items, extra = {}) => call('update_plan', { items: items.map(([text, status]) => ({ text, status })) }, extra);

export const SCENARIOS = [
  {
    id: 'research',
    label: 'Research',
    request: 'Compare the three CRM vendors on our shortlist: price per seat, EU data residency and contract terms. The quotes are in my Downloads folder.',
    keywords: ['research', 'compare', 'vendor', 'crm', 'find out', 'look up', 'search'],
    rounds: [
      plan([['Read the vendor quotes', 'in_progress'], ['Check EU data residency for each vendor', 'pending'], ['Compare and recommend', 'pending']],
        { reasoning: 'Start with the quotes file, then check where each vendor hosts data. ' }),
      call('read_file', { path: '{HOME}\\Downloads\\crm-quotes.csv' }, { reasoning: 'The quotes are a CSV in Downloads. ' }),
      plan([['Read the vendor quotes', 'done'], ['Check EU data residency for each vendor', 'in_progress'], ['Compare and recommend', 'pending']],
        { reasoning: 'Three vendors. The notes hint at hosting differences; confirm each one. ' }),
      call('web_search', { query: 'Northwind CRM EU data residency region' }),
      call('web_search', { query: 'Fabrikam Cloud CRM data processing EU hosting' }),
      call('web_search', { query: 'Contoso Relate data centers Frankfurt GDPR' }),
      call('memory_save', { name: 'vendor-eu-residency', description: 'Vendor evaluations: EU data residency is a hard requirement', type: 'preference',
        content: 'When comparing software vendors, EU data residency is a hard requirement; rule out vendors without an EU region.', provenance: 'inferred' },
      { reasoning: 'Residency decides this one. Worth remembering for the next vendor comparison. ' }),
      plan([['Read the vendor quotes', 'done'], ['Check EU data residency for each vendor', 'done'], ['Compare and recommend', 'done']]),
      { content: '**Contoso Relate** is the best fit: EU hosting in Frankfurt, monthly billing and the smallest commitment.\n\n' +
        '| Vendor | Per seat | EU residency | Term |\n| --- | ---: | --- | --- |\n' +
        '| Northwind CRM | $42 | Paid add-on (+$6) | 12 months |\n| Fabrikam Cloud | $38 | No, US only | 36 months |\n| Contoso Relate | $45 | Yes, Frankfurt | Monthly |\n\n' +
        '- **Fabrikam** is cheapest per seat, but it has no EU region, so it is out.\n' +
        '- **Northwind** comes to $48 a seat with the EU add-on, on a 12-month term.\n\n' +
        'I noted that EU residency is a must-have, so I will check it first next time.', usage: [16400, 860] },
    ],
  },
  {
    id: 'invoices',
    label: 'Admin work',
    request: 'Rename the invoices in Documents\\Invoices to vendor and date, and total October.',
    keywords: ['invoice', 'rename', 'file', 'folder', 'organize', 'documents', 'total', 'expense', 'receipt'],
    rounds: [
      plan([['Find the invoices', 'in_progress'], ['Read vendor and date from each', 'pending'], ['Rename and total', 'pending']],
        { reasoning: 'List the folder first, so nothing is renamed blindly. ' }),
      call('list_files', { path: '{HOME}\\Documents\\Invoices' }),
      plan([['Find the invoices', 'done'], ['Read vendor and date from each', 'done'], ['Rename and total', 'in_progress']],
        { reasoning: 'Five PDFs with vendor, date and amount in their headers. Rename them in one pass and add up the amounts. ' }),
      call('run_shell', { command: 'Get-ChildItem "{HOME}\\Documents\\Invoices" -Filter *.pdf | ForEach-Object { ' +
        "$vendor, $date, $amount = ((Get-Content $_.FullName)[1] -replace '^% ') -split '\\|'; " +
        "$name = \"$($vendor -replace ' ', '-')-$date.pdf\"; Rename-Item $_.FullName $name; " +
        "\"{0,-18} -> {1,-32} {2,10:C}\" -f $_.Name, $name, [decimal]$amount; Start-Sleep -Milliseconds 650 }" }),
      plan([['Find the invoices', 'done'], ['Read vendor and date from each', 'done'], ['Rename and total', 'done']]),
      { content: 'Renamed five invoices to `vendor-date.pdf`. October comes to **$12,480.00**:\n\n' +
        '| Vendor | Invoices | Amount |\n| --- | ---: | ---: |\n| Northwind Traders | 2 | $4,050.00 |\n| Litware | 1 | $4,270.00 |\n| Fabrikam | 1 | $3,200.00 |\n| Contoso Ltd | 1 | $960.00 |\n\n' +
        'None is over $5,000, so none needs Priya\'s approval.', usage: [12100, 410] },
    ],
  },
  {
    id: 'schedule',
    label: 'Scheduling',
    request: 'Every weekday at 7:30, check my inbox for anything from finance or legal and send me a short digest.',
    keywords: ['every', 'schedule', 'daily', 'weekday', 'each morning', 'remind', 'briefing', 'digest', 'inbox', 'email'],
    rounds: [
      call('schedule_task', { name: 'Finance and legal digest', schedule: '30 7 * * 1-5',
        prompt: 'Check the inbox for new messages from finance or legal since the last run and send a short digest: sender, subject, what they need, by when.' },
      { reasoning: 'A recurring task on weekdays at 7:30. ' }),
      { content: 'Scheduled **Finance and legal digest** for weekdays at 7:30. It runs while Wingman is open and leaves its report in Schedule. ' +
        'Change it or run it now from the Schedule page.', usage: [7400, 120] },
    ],
  },
  {
    id: 'remember',
    label: 'Memory',
    request: 'Remember that I prefer morning meetings and never before 9:00.',
    keywords: ['remember', 'note that', 'keep in mind', 'i prefer', 'my preference', "don't forget"],
    rounds: [
      call('memory_save', { name: 'prefers-morning-meetings', description: 'Prefers morning meetings, never before 9:00', type: 'preference',
        content: 'Schedule meetings in the morning, but never before 9:00.', provenance: 'user-explicit' }),
      { content: 'Noted: mornings, from 9:00. I will use it when I suggest or book meeting times. You can review or forget it in Memory.', usage: [6900, 60] },
    ],
  },
  {
    id: 'cleanup',
    label: 'Approvals',
    request: 'Clear out last year\'s build folders under builds.',
    keywords: ['delete', 'remove', 'clean', 'clear out', 'wipe', 'build'],
    branches: ['approve', 'deny'],
    rounds: [
      call('run_shell', { command: 'Remove-Item -Recurse -Force "{HOME}\\builds\\2024-*"' },
        { reasoning: 'This deletes folders recursively, so it asks first. ' }),
      { content: 'Deleted the three 2024 build folders (`2024-01-nightly`, `2024-06-release`, `2024-11-hotfix`).', usage: [6100, 70],
        denied: { content: 'Nothing was deleted. Tell me if you want to keep some of them and remove the rest.', usage: [6100, 40] } },
    ],
  },
];

// The scenario for a request typed in the demo, or null.
export function matchScenario(text) {
  const request = String(text ?? '').toLowerCase();
  const exact = SCENARIOS.find(item => item.request.toLowerCase() === request.trim());
  if (exact) return exact;
  let best = null, bestScore = 0;
  for (const scenario of SCENARIOS) {
    const score = scenario.keywords.filter(keyword => request.includes(keyword)).length;
    if (score > bestScore) { best = scenario; bestScore = score; }
  }
  return best;
}
