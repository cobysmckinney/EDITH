import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fixtureHome } from './helpers/fixture-home.js';
import { checkArguments } from '../src/desktop/ipc/contract.js';
import { methodForChannel } from '../src/desktop/ipc/index.js';
import { disconnectNotice, failureNotice, matchingHosts, parseRdpTarget } from '../src/desktop/renderer/remote-desktop-view.js';
import { CLOSED_PANEL, readPanel, showPanel, storedPanel } from '../src/desktop/renderer/panel-view.js';

const home = fixtureHome('remote-desktop', { workspace: true, env: {
  WINGMAN_HOME: '', MODEL_RUNTIME: 'api', API_URL: 'https://fixture.invalid/v1', MODEL: 'fixture', API_KEY: 'fixture-only', TOOL_MODE: 'native',
} });
const { createRemoteDesktop, startControl, targetOf } = await import('../src/desktop/remote-desktop.js');

test('RDP accepts only a computer address and a separate valid port', () => {
  for (const address of ['work-01', 'pc.example.org', 'pc.example.org.', '192.0.2.1', '2001:db8::1']) {
    assert.deepEqual(targetOf(address, 3391), { address, port: 3391 });
  }
  for (const address of ['rdp://machine', 'bob@machine', '/admin', 'a\nb', 'a:123', '192.0.2.256', '::1%scope',
    'a..b', 'a'.repeat(64), 'x -arg', '-arg', 'a.', 'a.b..', '192.0.2.1.', '', null, undefined]) {
    assert.throws(() => targetOf(address, 3389));
  }
  for (const port of [0, 65536, '3389', 1.5, NaN]) assert.throws(() => targetOf('pc', port));
  const method = methodForChannel('rdp:connect');
  assert.throws(() => checkArguments(method, ['chat-aaaaaaaaaaaa', 'pc', 0]));
  assert.throws(() => checkArguments(method, ['other', 'pc', 3389]));
});

test('the panel splits pasted ports without guessing at IPv6 or changing DNS names', () => {
  for (const [value, field, address, port] of [
    [' work-01 ', undefined, 'work-01', 3389],
    ['pc.example.org', '3390', 'pc.example.org', 3390],
    [' PC.Example.org.:3392 ', '3389', 'PC.Example.org.', 3392],
    ['192.0.2.1:1', '', '192.0.2.1', 1],
    ['2001:db8::1:3389', '3390', '2001:db8::1:3389', 3390],
    ['[2001:db8::1]:65535', '3389', '2001:db8::1', 65535],
    ['[::ffff:192.0.2.1]', '3390', '::ffff:192.0.2.1', 3390],
  ]) {
    assert.deepEqual(parseRdpTarget(value, field), targetOf(address, port));
  }
});

test('invalid pasted targets cannot silently fall back to the default port', () => {
  for (const value of ['pc:', 'pc:0', 'pc:65536', 'pc:3e3', 'pc:+22', 'pc: 22', 'pc:3389/path',
    'https://pc', 'user@pc', 'pc..example', 'pc:123:456', '01.2.3.4', '192.0.2.999', '[pc]:3389',
    '[::1]extra', '[::1]:', '[::1%zone]:123', '2001:db8::1::2', '::1/path', '', 'a'.repeat(64)]) {
    assert.ok(parseRdpTarget(value, '3389').error, value);
  }
  for (const port of ['', '0', '1.5', '65536', '-2', '3e3']) assert.match(parseRdpTarget('pc', port).error, /port/);
});

test('the remote panel never restores an old connection at startup', () => {
  const panel = showPanel(CLOSED_PANEL, 'rdp');
  assert.equal(panel.kind, 'rdp');
  assert.equal(panel.open, true);
  assert.deepEqual(readPanel(storedPanel(panel)), CLOSED_PANEL);
  assert.deepEqual(readPanel(JSON.stringify(panel)), CLOSED_PANEL);
});

test('the panel explains card, policy and connection failures and preserves unknown codes', () => {
  assert.match(failureNotice('starting'), /PowerShell/);
  assert.match(failureNotice('ready'), /display/);
  assert.match(failureNotice('connected'), /sign-in/);
  assert.match(failureNotice('signed-in'), /Reconnect/);
  for (const code of [null, 0, 1, 2, 3]) assert.equal(disconnectNotice(code), 'Disconnected.');
  for (const [code, words] of [[7175, /rejected the PIN/], [8711, /card is blocked/], [6919, /certificate/],
    [5639, /policy/], [264, /port/], [260, /full name/], [3335, /account is locked/], [9000, /disconnected/]]) {
    assert.match(disconnectNotice(code), words);
    assert.ok(disconnectNotice(code).endsWith(`(Windows code ${code})`));
  }
});

test('case-insensitive address matching retains ambiguous inventory entries', () => {
  const hosts = [{ name: 'office', address: 'pc.example.org' }, { name: 'support', address: 'PC.example.org', read_only: true }];
  assert.deepEqual(matchingHosts(hosts, ' pc.EXAMPLE.org '), hosts);
  assert.deepEqual(matchingHosts(hosts, 'pc.example.org.evil'), []);
  assert.deepEqual(matchingHosts(hosts, undefined), []);
});

function fixture({ confirm = async () => true, timeout, notify } = {}) {
  const children = [], events = [];
  const manager = createRemoteDesktop({
    confirm, timeout,
    notify: notify ?? ((chatId, view) => events.push({ chatId, ...view })),
    launch: () => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null,
        kills: 0,
        kill() { child.kills++; child.killed = true; },
      });
      children.push(child);
      return child;
    },
  });
  return { manager, children, events };
}

test('cancel, chat switch and a late confirmation cannot start the control', async () => {
  const refused = fixture({ confirm: async () => false });
  await refused.manager.connect('a', 'pc', 3389);
  assert.equal(refused.children.length, 0);
  assert.equal(refused.manager.state('a').phase, 'cancelled');
  const pending = Promise.withResolvers();
  const { manager, children } = fixture({ confirm: () => pending.promise });
  const request = manager.connect('a', 'pc', 3389);
  await assert.rejects(manager.connect('b', 'other', 3389));
  manager.showChat('b');
  pending.resolve(true);
  await request;
  assert.equal(children.length, 0);
  assert.equal(manager.state('a'), null);
});

test('only current native session events and bounds are accepted, with no free text', async () => {
  const { manager, children, events } = fixture();
  await manager.connect('a', 'pc', 3389);
  const [child] = children;
  const id = manager.state('a').id;
  child.stdout.write('ready\r\nprivate error text\n');
  assert.equal(manager.state('a').phase, 'ready');
  assert.equal(manager.state('b'), null);
  assert.equal(manager.bounds('b', id, null, 1), false);
  assert.equal(manager.bounds('a', id, { x: 101, y: 80, width: 640, height: 400 }, 1.5), true);
  assert.equal(child.stdin.read().toString(), '152 120 960 600\n');
  manager.bounds('a', id, null, 1);
  assert.equal(child.stdin.read().toString(), 'hide\n');
  child.stdout.write('connecting\nconnected\nsigned-in\n');
  assert.equal(manager.state('a').phase, 'signed-in');
  child.stdout.write('ended 123\n');
  assert.equal(manager.state('a').reason, 123);
  assert.equal(child.stdin.read().toString(), 'stop\n');
  await manager.connect('a', 'pc', 3389);
  child.emit('close');
  child.stdout.write('connected\n');
  manager.disconnect('a', id);
  assert.equal(manager.state('a').phase, 'starting');
  manager.endChat('a');
  assert.equal(children[1].stdin.read().toString(), 'stop\n');
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('the first panel bounds can precede ready and setup is bounded separately from sign-in', async () => {
  const { manager, children } = fixture({ timeout: 40 });
  await manager.connect('a', 'pc', 3389);
  const id = manager.state('a').id;
  const box = { x: 12, y: 40, width: 480, height: 300 };
  assert.equal(manager.bounds('a', id, box, 1), true);
  const [child] = children;
  assert.equal(child.stdin.read().toString(), '12 40 480 300\n');
  child.stdout.write('ready\npreparing\n');
  await once(child.stdin, 'finish');
  assert.equal(manager.state('a').phase, 'failed');
  await manager.connect('a', 'pc', 3389);
  children[1].stdout.write('ready\npreparing\nconnecting\n');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(manager.state('a').phase, 'connecting');
  manager.reset();
});

test('a visible desktop cannot stall between ready and setup, even during resizes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { manager, children } = fixture({ timeout: 100 });
  const box = { x: 0, y: 0, width: 640, height: 400 };
  for (const early of [false, true]) {
    await manager.connect('a', 'pc', 3389);
    const id = manager.state('a').id;
    if (early) manager.bounds('a', id, box, 1);
    children.at(-1).stdout.write('ready\n');
    if (!early) {
      t.mock.timers.tick(500);
      assert.equal(manager.state('a').phase, 'ready');
      manager.bounds('a', id, box, 1);
      manager.bounds('a', id, null, 1);
      t.mock.timers.tick(500);
      assert.equal(manager.state('a').phase, 'ready');
      manager.bounds('a', id, box, 1);
    }
    t.mock.timers.tick(90);
    manager.bounds('a', id, { ...box, x: 1 }, 1);
    t.mock.timers.tick(10);
    assert.equal(manager.state('a').phase, 'failed');
    assert.equal(manager.state('a').failedAt, 'ready');
  }
});

test('a broken or unresponsive helper fails closed without reporting its output', async () => {
  const { manager, children, events } = fixture({ timeout: 15 });
  await manager.connect('a', 'pc', 3389);
  children[0].emit('error', new Error('private'));
  assert.equal(manager.state('a').phase, 'failed');
  await manager.connect('a', 'pc', 3389);
  children[1].stdout.emit('error', new Error('private stream failure'));
  assert.equal(manager.state('a').phase, 'failed');
  await manager.connect('a', 'pc', 3389);
  await once(children[2].stdin, 'finish');
  assert.equal(manager.state('a').phase, 'failed');
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('loss of the native status pipe disconnects even before process exit', async () => {
  const { manager, children } = fixture();
  const result = manager.request('a', 'pc', 3389);
  await Promise.resolve();
  children[0].stdout.end('ready\nconnecting\n');
  assert.equal(await result, 'failed');
  assert.equal(children[0].stdin.read().toString(), 'stop\n');
  assert.equal(manager.bounds('a', manager.state('a').id, null, 1), false);
});

test('a window that cannot be told never strands a request or the next connection', async () => {
  let broken = false;
  const { manager, children } = fixture({ notify: () => { if (broken) throw new Error('window gone'); } });
  const result = manager.request('a', 'pc', 3389);
  await Promise.resolve();
  children[0].stdout.write('ready\nconnecting\n');
  broken = true;
  manager.reset();
  assert.equal(await result, 'ended');
  // The failed notice did not leave a session that blocks the next one.
  assert.equal(await manager.request('a', 'pc', 3389), 'failed');
  assert.equal(children.length, 1);
  broken = false;
  await manager.connect('a', 'pc', 3389);
  assert.equal(manager.state('a').phase, 'starting');
  assert.equal(children.length, 2);
  manager.reset();
});

test('a lost window during sign-in ends the helper and cannot report a successful handoff', async () => {
  const { manager, children } = fixture({ notify: (_, view) => {
    if (view.phase === 'signed-in') throw new Error('window closed');
  } });
  const result = manager.request('a', 'pc', 3389);
  await Promise.resolve();
  children[0].stdout.write('signed-in\n');
  assert.equal(await result, 'failed');
  assert.equal(children[0].stdin.read().toString(), 'stop\n');
});

test('a second helper error after the session ended is handled', async () => {
  const { manager, children } = fixture();
  await manager.connect('a', 'pc', 3389);
  const [child] = children;
  child.emit('error', new Error('spawn failed'));
  assert.equal(manager.state('a').phase, 'failed');
  // Node emits a second error when a kill cannot be delivered.
  assert.doesNotThrow(() => child.emit('error', new Error('kill failed')));
});

test('bounds to a helper whose pipe has closed fail the session instead of throwing', async () => {
  const { manager, children } = fixture();
  await manager.connect('a', 'pc', 3389);
  const id = manager.state('a').id;
  children[0].stdout.write('ready\n');
  children[0].stdin.destroy();
  assert.equal(manager.bounds('a', id, { x: 0, y: 0, width: 640, height: 400 }, 1), false);
  assert.equal(manager.state('a').phase, 'failed');
});

test('stop ends a helper that does not leave, once, and never one that already exited', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { manager, children } = fixture();
  await manager.connect('a', 'pc', 3389);
  children[0].stdout.write('ready\n');
  manager.disconnect('a', manager.state('a').id);
  assert.equal(children[0].stdin.read().toString(), 'stop\n');
  t.mock.timers.tick(1500);
  assert.equal(children[0].kills, 1);

  await manager.connect('a', 'pc', 3389);
  const second = children[1];
  manager.disconnect('a', manager.state('a').id);
  second.exitCode = 0;
  second.emit('exit', 0, null);
  t.mock.timers.tick(1500);
  assert.equal(second.kills, 0);

  // A helper ended by a signal is not written to or killed again.
  await manager.connect('a', 'pc', 3389);
  const third = children[2];
  third.signalCode = 'SIGTERM';
  manager.reset();
  t.mock.timers.tick(1500);
  assert.equal(third.kills, 0);
  assert.equal(third.stdin.read(), null);
});

test('a kill that throws during the stop grace period stays contained', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { manager, children } = fixture();
  await manager.connect('a', 'pc', 3389);
  children[0].kill = () => { throw new Error('access denied'); };
  manager.reset();
  assert.doesNotThrow(() => t.mock.timers.tick(1500));
});

test('chat request waits for sign-in and gives ownership to the user', async () => {
  const { manager, children } = fixture();
  const controller = new AbortController();
  const result = manager.request('a', 'pc', 3389, controller.signal);
  await Promise.resolve();
  children[0].stdout.write('ready\nconnecting\nconnected\n');
  assert.equal(await manager.request('a', 'other', 3389), 'busy');
  assert.equal(manager.state('a').phase, 'connected');
  children[0].stdout.write('signed-in\n');
  assert.equal(await result, 'signed-in');
  controller.abort();
  assert.equal(manager.state('a').phase, 'signed-in');
  assert.equal(await manager.request('a', 'PC', 3389), 'signed-in');
  assert.equal(await manager.request('a', 'pc', 3390), 'busy');
  assert.equal(await manager.request('b', 'pc', 3389), 'busy');
  manager.showChat('b');
  assert.equal(children[0].stdin.read().toString(), 'stop\n');
});

test('a fully qualified inventory name keeps its final dot through confirmation and sign-in', async () => {
  const address = 'PC.Example.org.';
  const { manager, children } = fixture({ confirm: async target => target.address === address });
  await manager.connect('a', address, 3389);
  children[0].stdout.write('signed-in\n');
  assert.equal(manager.state('a').address, address);
  assert.equal(await manager.request('a', 'pc.example.org.', 3389), 'signed-in');
  assert.equal(await manager.request('a', 'pc.example.org', 3389), 'busy', 'a relative name may have a different DNS suffix');
  assert.equal(children.length, 1);
  manager.reset();
});

test('Stop releases an agent waiting on the confirmation even if the dialog replies late', async () => {
  const pending = Promise.withResolvers();
  const { manager, children } = fixture({ confirm: () => pending.promise });
  const controller = new AbortController();
  const result = manager.request('a', 'pc', 3389, controller.signal);
  controller.abort();
  assert.equal(await result, 'cancelled');
  pending.resolve(true);
  await Promise.resolve();
  assert.equal(children.length, 0);
});

test('the real agent loads the hosts group and requests RDP in its own desktop chat', { skip: process.platform !== 'win32' }, async t => {
  const { CONFIG_DIR, CONFIG_PATH } = await import('../src/constants.js');
  assert.ok(CONFIG_DIR.startsWith(home.home));
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, 'API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-only\nMODEL=fixture\nTOOL_MODE=native\n');
  const { createAgent } = await import('../src/agent.js');
  const { createDesktopUI } = await import('../src/desktop/ui.js');
  const { finishReply } = await import('../src/api.js');
  const { addHost } = await import('../src/hosts.js');
  const feature = (await import('../src/features/remote-hosts.js')).default;
  const transport = t.mock.method(feature.handlers, 'run_remote', () => ({ error: 'Offline fixture' }));
  addHost({ name: 'lab', address: 'lab.example.invalid' });
  const ui = createDesktopUI(() => {});
  const attempts = [];
  ui.confirmTool = async () => true;
  ui.requestRemoteDesktop = async (chat, address, port) => { attempts.push({ chat, address, port }); return 'cancelled'; };
  const call = (name, args) => finishReply({ role: 'assistant', content: null, tool_calls: [
    { id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ] }, 'tool_calls');
  const replies = [call('load_tools', { groups: ['hosts'] }), call('open_remote_desktop', { name: 'lab' })];
  const chatId = 'chat-123456789abc';
  const agent = home.quitAfter(createAgent(ui, {
    chatId, processHooks: false, loadCustomTools: async () => [],
    executeLlmCall: async () => replies.shift() ?? finishReply({ role: 'assistant', content: 'Cancelled.' }, 'stop'),
  }));
  await agent.start();
  await agent.submit('Open Remote Desktop for lab.');
  assert.deepEqual(attempts, [{ chat: chatId, address: 'lab.example.invalid', port: 3389 }]);
  const reply = agent.conversation.find(message => message.tool_call_id === 'open_remote_desktop');
  assert.match(reply.content, /did not confirm sign-in/);
  // The real dispatcher, with model, approvals and remote execution stubbed.
  addHost({ name: 'other', address: 'other.example.invalid' });
  const prompts = [];
  ui.confirmTool = async tool => { prompts.push(tool); return false; };
  const target = agent.featureAction('remoteDesktopHosts').find(host => host.name === 'lab').target;
  const command = hosts => call('run_remote', { hosts, command: 'Get-Date' });
  replies.push(command(['other']));
  await agent.submit(`Earlier draft\n\n${target}\nUse run_remote to check the time.`);
  assert.equal(prompts.length, 0);
  assert.match(agent.conversation.findLast(message => message.tool_call_id === 'run_remote').content, /limited to its Remote Desktop target/);
  replies.push(command(['lab']));
  await agent.submit(`${target}\nUse run_remote to check the time.`);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].targets.reasons.join(' '), /separate command connection/);
  assert.match(prompts[0].targets.hosts[0].destination, /lab\.example\.invalid · WinRM 5985/);
  assert.equal(transport.mock.callCount(), 0);
});

test('a running test cannot start the live Remote Desktop control', () => {
  assert.throws(() => startControl({ address: 'desktop.example.invalid', port: 3389 }, 0), /cannot start a live Remote Desktop/);
});

test('Windows can host and configure the Microsoft smart card control offline', { skip: process.platform !== 'win32', timeout: 45000 }, async t => {
  const child = startControl({ address: 'desktop.example.invalid', port: 3389 }, 0, true);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let output = '';
  child.stdout.on('data', bytes => { output += bytes; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  assert.equal(output.trim(), 'ready');
});
