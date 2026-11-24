// Isolated real-process recovery fixture; synthetic adapters only.
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
const [phase, root, recoveryId] = process.argv.slice(2);
const home = join(root, 'home'), workspace = join(root, 'workspace');
mkdirSync(home, { recursive: true }); mkdirSync(workspace, { recursive: true });
process.env.HOME = home; process.env.USERPROFILE = home; process.chdir(workspace);
Object.assign(process.env, { API_URL: 'https://fixture.invalid/v1', API_KEY: 'fixture-only', MODEL: 'fixture', TOOL_MODE: 'native' });
const { CONFIG_PATH, CONFIG_DIR } = await import('../../src/constants.js');
const { createAgent } = await import('../../src/agent.js');
const { finishReply } = await import('../../src/api.js');
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, 'API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-only\nMODEL=fixture\nTOOL_MODE=native\nCONFIRM_TOOLS=0\nMAX_TOOL_ROUNDS=3\n');
const proposal = name => finishReply({ role: 'assistant', content: null, tool_calls: [
  { id: 'proposed-action', type: 'function', function: { name, arguments: '{}' } },
] }, 'tool_calls');
const final = () => finishReply({ role: 'assistant', content: 'corrected result' }, 'stop');
const events = [];
const ui = { viewMode: 'splash', events, enterConversation() { this.viewMode = 'conversation'; }, reset() { this.viewMode = 'splash'; } };
for (const name of ['setMeta', 'setState', 'focusInput', 'activity', 'follow', 'append', 'cancelModal', 'notice', 'close', 'showSplash']) ui[name] = () => {};
ui.message = (...args) => { events.push(args); return {}; };
const custom = name => ({ name, execute: () => { appendFileSync(join(root, `${name}-dispatches`), 'one\n'); return { ok: true }; },
  definition: { type: 'function', effect: 'mutating', function: { name, description: 'Synthetic action', parameters: { type: 'object', properties: {}, additionalProperties: false } } } });
let requests = 0;
const api = async messages => {
  requests++;
  if (phase === 'queued' || phase === 'applied') {
    if (requests === 1 || (phase === 'applied' && requests === 2)) {
      process.send?.({ event: requests === 1 ? 'inference' : 'applied-inference' });
      await new Promise(resolve => {
        if (requests === 1 && phase === 'applied') {
          const release = message => { if (message === 'release') { process.off('message', release); process.send?.({ event: 'released' }); resolve(); } };
          process.on('message', release);
        }
      });
    }
    return proposal('stale_action');
  }
  if (requests === 1) {
    if (!JSON.stringify(messages).includes('Use corrected destination')) throw new Error('Correction missing from resumed request');
    return proposal('corrected_action');
  }
  return final();
};
const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [custom('stale_action'), custom('corrected_action')] });
await agent.start();
if (phase === 'queued' || phase === 'applied') {
  const run = agent.submit('Use stale destination');
  process.on('message', async message => {
    if (message !== 'update') return;
    const taskId = agent.sessionSnapshot().taskEvidence.taskId;
    await agent.submit(`/update ${taskId} Use corrected destination`);
    process.send?.({ event: 'received', taskId, update: agent.sessionSnapshot().taskUpdate });
  });
  await run;
} else {
  await agent.submit(`/resume ${recoveryId}`);
  const before = agent.sessionSnapshot();
  await agent.submit(`/continue ${before.taskEvidence.taskId} finish with corrected destination`);
  process.send?.({ event: 'restored', before: before.taskUpdate, after: agent.sessionSnapshot().taskUpdate,
    evidence: agent.sessionSnapshot().taskEvidence, events, requests }, () => process.exit(0));
}
