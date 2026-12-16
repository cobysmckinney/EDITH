// Isolated process fixture: only synthetic custom adapters, no network.
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const [phase, root, recoveryId] = process.argv.slice(2);
const home = join(root, 'home');
const workspace = join(root, 'workspace');
mkdirSync(home, { recursive: true });
mkdirSync(workspace, { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;
process.chdir(workspace);
Object.assign(process.env, { API_URL: 'https://fixture.invalid/v1', API_KEY: 'fixture-only', MODEL: 'fixture', TOOL_MODE: 'native' });
const { CONFIG_PATH, CONFIG_DIR } = await import('../../src/constants.js');
const { createAgent } = await import('../../src/agent.js');
const { finishReply } = await import('../../src/api.js');
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, 'API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-only\nMODEL=fixture\nTOOL_MODE=native\nCONFIRM_TOOLS=0\nMAX_TOOL_ROUNDS=1\n');
const calls = name => finishReply({ role: 'assistant', content: null, tool_calls: [
  { id: 'model-issued', type: 'function', function: { name, arguments: '{}' } },
] }, 'tool_calls');
const final = () => finishReply({ role: 'assistant', content: 'done' }, 'stop');
const events = [];
const ui = { viewMode: 'splash', events, enterConversation() { this.viewMode = 'conversation'; }, reset() { this.viewMode = 'splash'; } };
for (const name of ['setMeta', 'setState', 'focusInput', 'activity', 'follow', 'append', 'cancelModal', 'notice', 'close', 'showSplash']) ui[name] = () => {};
ui.message = (...args) => { events.push(args); return {}; };
const custom = (name, execute) => ({ name, execute, definition: { type: 'function', effect: 'mutating', function: {
  name, description: 'Synthetic fixture operation', parameters: { type: 'object', properties: {}, additionalProperties: false },
} } });
let request = 0;
const tools = [
  custom('fixture_hang', async () => {
    appendFileSync(join(root, 'unknown-dispatches'), 'one\n');
    // An unresolved promise alone does not keep Node alive. Hold the IPC
    // channel until the parent kills this process after reading its checkpoint.
    process.channel.ref();
    process.send?.({ event: 'dispatched' });
    await new Promise(() => {});
  }),
  custom('fixture_safe', () => { appendFileSync(join(root, 'safe-dispatches'), 'one\n'); return { ok: true }; }),
];
const api = async messages => {
  request++;
  if (phase === 'hang') return calls('fixture_hang');
  const lastUser = [...messages].reverse().find(message => message.role === 'user')?.content ?? '';
  if (lastUser.includes('perform distinct')) return calls('fixture_safe');
  return request === 1 ? calls('fixture_hang') : final();
};
const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => tools });
await agent.start();
if (phase === 'hang') {
  // Never resolves: parent kills after handler entry and reads the pre-dispatch checkpoint.
  await agent.submit('Synthetic unknown mutation');
} else {
  await agent.submit(`/resume ${recoveryId}`);
  const restored = agent.sessionSnapshot().taskEvidence;
  if (!restored || restored.actions[0]?.state !== 'outcome_unknown') throw new Error(`Resume failed: ${JSON.stringify(events)}`);
  await agent.submit(`/continue ${restored.taskId} inspect unknown before retrying`);
  await agent.submit(`/continue ${restored.taskId} perform distinct safe synthetic action`);
  const evidence = agent.sessionSnapshot().taskEvidence;
  process.send?.({ event: 'restored', evidence, events, requests: request }, () => process.exit(0));
}
