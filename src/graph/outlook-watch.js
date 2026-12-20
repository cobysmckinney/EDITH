import { createHash, randomUUID } from 'node:crypto';
import { decideApproval, loadApprovalRules } from '../approvals.js';
import { machinePolicy, SCHEDULE_BLOCKED, toolDisabled } from '../machine-policy.js';
import { addJobAsync, updateJobsAsync } from '../schedule.js';
import { isBotId } from '../bot-tasks.js';
import { WATCH_MODES, watchTiming } from '../outlook-watch.js';
import { sameGraphAccount } from './session.js';
import { sendGraphRequest } from './request.js';
import { sharedGraphConnection } from './connection.js';

const fields = 'id,conversationId,isDraft,receivedDateTime,from,sender,parentFolderId,webLink';
const clean = value => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 160);
const address = contact => {
  const value = contact?.emailAddress?.address;
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
};
const stamp = id => createHash('sha256').update(id).digest('base64url');
const literal = text => "'" + text.replaceAll("'", "''") + "'";
const incomplete = 'Could not check the whole Outlook thread. Check the mailbox before trying again.';
const accountGap = 'The Microsoft 365 sign-in changed or expired. Check Accounts and create a new watch for this mailbox.';
const permissionGap = 'Microsoft 365 reads need permission. Check your rules before watching a thread.';

function outlookLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        /^outlook\.(office365\.com|office\.com|live\.com|office365\.us|office\.us|apps\.mil|cloud\.microsoft)$/.test(url.hostname)) {
      return url.href.replaceAll('(', '%28').replaceAll(')', '%29');
    }
  } catch { /* a missing link does not make the check fail */ }
  return '';
}

// Internal reads use the same Graph session, account binding, immutable
// IDs, permission checks and cloud URL validation as a reviewed item.
function reader(connection, expected, send) {
  const { session } = connection;
  const status = session.status();
  if (!status.signedIn || !status.account?.username || !status.account.signed_in_at || !status.persistent) {
    throw new Error(expected ? accountGap : 'Sign in to Microsoft 365 with persistent storage in Settings → Accounts first.');
  }
  const { username, cloud, tenant, signed_in_at } = status.account;
  const account = { username, cloud, tenant, signed_in_at };
  if (expected && !sameGraphAccount(expected, account)) throw new Error(accountGap);
  const policy = machinePolicy();
  if (policy.disableScheduledRuns) throw new Error(SCHEDULE_BLOCKED);
  const { rules } = loadApprovalRules();
  const signal = AbortSignal.timeout(45000);
  async function get(path, query) {
    const args = { method: 'GET', path, query };
    if (toolDisabled('graph_request', policy) || decideApproval({ name: 'graph_request', args }, {
      readOnly: true, rules, alwaysConfirm: policy.requireApproval.includes('graph_request'),
    }).decision !== 'allow') throw new Error(permissionGap);
    const result = await send(args, { session, expectedAccount: account, forReview: true, signal });
    if (result.sign_in_required || result.sign_in_expired || result.status === 401 ||
        !sameGraphAccount(account, session.status().account)) throw new Error(accountGap);
    if (result.error || result.status !== 200 || result.truncated) throw new Error(incomplete);
    return result;
  }
  return { account, get };
}

async function readThread(get, id) {
  let page = await get('/me/messages', { $filter: 'conversationId eq ' + literal(id), $select: fields, $top: 100 });
  const messages = [];
  for (let count = 0; count < 5; count++) {
    if (!Array.isArray(page.items) || page.items.length > 100) throw new Error(incomplete);
    for (const row of page.items) {
      if (row?.conversationId !== id || !row.id || typeof row.id !== 'string' ||
          typeof row.isDraft !== 'boolean' || (!row.isDraft && (!row.parentFolderId ||
          !Number.isFinite(Date.parse(row.receivedDateTime)) || !(address(row.from) || address(row.sender))))) throw new Error(incomplete);
      if (!row.isDraft) messages.push(row);
    }
    if (!page.next_link && messages.length) return messages;
    if (!page.next_link || count === 4) break;
    if (new URL(page.next_link).pathname.toLowerCase() !== '/v1.0/me/messages') throw new Error(incomplete);
    page = await get(page.next_link);
  }
  throw new Error(incomplete);
}

// Only choices issued here may become watches. Neither a mailbox id, a
// Graph path nor a page-supplied URL is accepted through IPC.
export function outlookPicker({ connection = sharedGraphConnection(), send = sendGraphRequest,
  save = addJobAsync, now = Date.now } = {}) {
  const choices = new Map();
  async function threads(subject = '') {
    if (typeof subject !== 'string' || subject.length > 120) throw new Error('Check the search text.');
    const status = connection.session.status();
    if (!status.signedIn || !status.persistent) return { needsSignIn: true, rows: [] };
    const { get, account } = reader(connection, null, send);
    const filter = subject.trim() ? { $filter: 'contains(subject,' + literal(subject.trim()) + ')' } : { $orderby: 'receivedDateTime desc' };
    const { items } = await get('/me/messages', { ...filter, $select: 'id,conversationId,subject,from,receivedDateTime,isDraft', $top: 50 });
    if (!Array.isArray(items) || items.length > 50) throw new Error(incomplete);
    const seen = new Set();
    const rows = [];
    for (const message of items) {
      const id = message?.conversationId;
      if (!id || typeof id !== 'string' || id.length > 1024 || seen.has(id) || message.isDraft !== false ||
          typeof message.id !== 'string' || !message.id || !Number.isFinite(Date.parse(message.receivedDateTime))) continue;
      seen.add(id);
      const choice = randomUUID();
      const title = clean(message.subject) || 'Untitled conversation';
      choices.set(choice, { id, anchor: message.id, title, account, expires: now() + 10 * 60000 });
      rows.push({ choice, title, from: clean(address(message.from)), received: message.receivedDateTime });
    }
    while (choices.size > 200) choices.delete(choices.keys().next().value);
    return { account: account.username, rows };
  }
  async function watch(choice, botId, mode, minutes, deadline) {
    const selected = choices.get(choice);
    if (!selected || selected.expires <= now()) throw new Error('Refresh the thread list and choose a conversation again.');
    if (!WATCH_MODES.includes(mode) || (botId !== null && !isBotId(botId))) throw new Error('Invalid watch.');
    watchTiming(minutes, deadline, now());
    const { id, title, account, anchor } = selected;
    const { get } = reader(connection, account, send);
    const { data: sent } = await get('/me/mailFolders/sentitems', { $select: 'id' });
    const { data: me } = await get('/me', { $select: 'mail,userPrincipalName' });
    if (!sent?.id || !(me?.mail || me?.userPrincipalName)) throw new Error(incomplete);
    const self = [...new Set([account.username, me.mail, me.userPrincipalName].filter(Boolean).map(s => s.toLowerCase()))];
    // DateTimeReceived can have only second precision. Cover the whole
    // snapshot request, using immutable IDs to exclude mail already seen.
    const started = now();
    const baseline = await readThread(get, id);
    const picked = baseline.find(message => message.id === anchor);
    if (!picked) throw new Error(incomplete);
    const checked = now();
    watchTiming(minutes, deadline, checked);
    if (!choices.delete(choice)) throw new Error('Choose the conversation again.');
    // The schedule tools and bot context get a neutral name. Show the
    // selected subject only in the desktop view of the watch.
    return save({ name: 'Outlook reply watch', botId, kind: 'outlook',
      schedule: 'every ' + minutes + 'm', prompt: 'Check this Outlook thread for incoming replies.',
      outlook: { id, title, account, self, sent: sent.id, mode, minutes, deadline, started, checked,
        baseline: baseline.map(row => stamp(row.id)), link: outlookLink(picked.webLink) } });
  }
  return { threads, watch };
}

export function watchView(job) {
  const { account, title, deadline, checked, closed, mode, link, gap } = job.outlook;
  return { name: 'Outlook · ' + clean(title), watch: { account: account.username, deadline, checked, closed, mode, link: outlookLink(link), gap } };
}

function incoming(row, watch) {
  const at = Date.parse(row.receivedDateTime);
  return at >= Math.floor(watch.started / 1000) * 1000 && at <= watch.deadline && row.parentFolderId !== watch.sent &&
    !watch.self.includes(address(row.from)) && !watch.self.includes(address(row.sender)) &&
    !watch.baseline.includes(stamp(row.id));
}

// Persist the terminal state under the schedule lock before announcing a
// match. A restart cannot announce the same incoming message twice.
export async function checkOutlook(job, { connection = sharedGraphConnection(), send = sendGraphRequest,
  update = updateJobsAsync, now = Date.now } = {}) {
  const watch = job.outlook;
  const quiet = { outcome: 'Finished', quiet: true };
  if (!job.enabled || watch.closed) return quiet;
  const start = now();
  const late = start > watch.deadline + 60000;
  let match, gap;
  try {
    if (!watch.account?.username || !watch.account.signed_in_at) throw new Error(accountGap);
    if (!watch.id || !watch.sent || !watch.self?.length || !Array.isArray(watch.baseline) || !watch.baseline.length ||
        !Number.isSafeInteger(watch.started) || !Number.isSafeInteger(watch.deadline) || !WATCH_MODES.includes(watch.mode)) throw new Error(incomplete);
    const { get } = reader(connection, watch.account, send);
    const rows = await readThread(get, watch.id);
    if (!rows.some(row => watch.baseline.includes(stamp(row.id)))) throw new Error(incomplete);
    match = rows.find(row => incoming(row, watch));
  } catch (error) {
    gap = [accountGap, permissionGap, SCHEDULE_BLOCKED].includes(error.message) ? error.message : incomplete;
  }
  const checked = now();
  const expired = start >= watch.deadline;
  const closed = match ? 'Reply received' : expired ? (gap ? 'Check failed' : 'Deadline reached') : null;
  const link = outlookLink(match?.webLink) || outlookLink(watch.link);
  const missed = late ? 'The deadline passed while checks were unavailable. ' : '';
  let committed = false;
  await update(jobs => jobs.map(entry => {
    if (entry.id !== job.id || entry.outlook?.closed || !entry.enabled ||
        entry.outlook?.started !== watch.started || entry.outlook.checked !== watch.checked) return entry;
    committed = true;
    return { ...entry, outlook: { ...watch, link, checked: gap ? watch.checked : checked, closed, gap: gap || null },
      ...(closed || gap ? { enabled: false, next_run_at: null } : {}) };
  }));
  if (!committed || (!gap && !match && !expired)) return quiet;
  const message = missed + (gap || (match ? 'An incoming reply arrived.' : 'No incoming reply by the deadline.'));
  const alert = gap || late || (match ? watch.mode === 'reply' : watch.mode === 'deadline');
  const last = gap || late ? '\n\nLast successful check before this attempt: ' + new Date(watch.checked).toLocaleString() + '.' : '';
  return { outcome: gap || late ? 'Partial' : 'Finished', notify: alert ? message : null,
    reply: message + last + (link ? '\n\n[Open the Outlook thread](' + link + ')' : '') };
}
