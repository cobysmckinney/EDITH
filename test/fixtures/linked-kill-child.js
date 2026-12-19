import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const [phase, root, recoveryId, mode] = process.argv.slice(2);
const home = join(root, 'home'), workspace = join(root, 'workspace');
mkdirSync(home, { recursive: true }); mkdirSync(workspace, { recursive: true });
process.env.HOME = home; process.env.USERPROFILE = home; process.chdir(workspace);
Object.assign(process.env, { API_URL: 'https://fixture.invalid/v1', API_KEY: 'fixture-only', MODEL: 'fixture', TOOL_MODE: mode });
const { CONFIG_PATH, CONFIG_DIR, APPROVALS_PATH } = await import('../../src/constants.js');
const { createAgent } = await import('../../src/agent.js');
const { finishReply } = await import('../../src/api.js');
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, `API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-only\nMODEL=fixture\nTOOL_MODE=${mode}\nMAX_TOOL_ROUNDS=5\n`);
writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: 'edit_file', decision: 'ask' }] }));
const source = join(workspace, 'source.csv'), output = join(workspace, 'output.txt');
if (phase === 'hang') writeFileSync(source, `id,destination\na,${output}\n`);
const base = { path: source, id_column: 'id', method_version: 'v1', parameters: '{"output_path_column":"destination"}' };
let agent, calls = 0;
const events = [];
const ui = { viewMode: 'splash', enterConversation() { this.viewMode = 'conversation'; }, reset() { this.viewMode = 'splash'; }, message(...args) { events.push(args); return {}; },
  confirmTool() { if (phase === 'hang') { process.send?.({ event: 'checkpoint-window' }); return new Promise(() => {}); } return true; } };
for (const name of ['setMeta', 'setState', 'focusInput', 'activity', 'follow', 'append', 'cancelModal', 'notice', 'close', 'showSplash']) ui[name] = () => {};
const issue = (name, args) => mode === 'native'
  ? finishReply({ role: 'assistant', content: null, tool_calls: [{ id: `linked-${++calls}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
  : (calls++, finishReply({ role: 'assistant', content: `edith: ${name}(${JSON.stringify(args)})` }, 'stop'));
const api = async () => {
  const state = agent.sessionSnapshot().taskBatch;
  if (phase === 'hang') {
    if (!state) return issue('batch_begin', base);
    if (!state.cursor) return issue('batch_interpret', { ...base, revision: state.inputRevision, max_items: 1, results: [{ id: 'a', decision: 'propose', label: 'write' }] });
  }
  if (phase === 'restart' && calls) return finishReply({ role: 'assistant', content: 'done' }, 'stop');
  return issue('edit_file', { path: output, old_str: '', new_str: 'effect', batch_link: JSON.stringify({ ...base, revision: state.inputRevision, row_id: 'a' }) });
};
agent = createAgent(ui, { executeLlmCall: api });
await agent.start();
if (phase === 'hang') {
  // A pending approval promise alone doesn't keep Node alive. Hold the IPC
  // channel until the parent kills us, or exit if the parent itself dies.
  process.once('disconnect', () => process.exit(1));
  await agent.submit('Write linked output');
}
else {
  await agent.submit(`/resume ${recoveryId}`);
  const before = agent.sessionSnapshot();
  await agent.submit(`/continue ${before.taskEvidence.taskId} retry unknown linked output`);
  const state = agent.sessionSnapshot();
  process.send?.({ event: 'restored', before, state, exists: existsSync(output), events, calls }, () => process.exit(0));
}
