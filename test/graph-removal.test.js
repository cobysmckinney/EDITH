import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTree } from './helpers/fixture-home.js';

// Isolated process: constants resolve HOME when first imported.
test('legacy connection data is inert and private while providers remain available', async () => {
  const root = mkdtempSync(join(tmpdir(), 'edith-retired-'));
  const home = join(root, 'home'); mkdirSync(home);
  const { spawnSync } = await import('node:child_process');
  try {
    const program = `
      import assert from 'node:assert/strict';
      import { mkdirSync, writeFileSync, readFileSync, linkSync } from 'node:fs';
      import { join } from 'node:path';
      import { createAgent } from './src/agent.js';
      import { CONFIG_DIR, CONFIG_PATH } from './src/constants.js';
      import { describeProtection } from './src/paths.js';
      import { readProviders } from './src/providers.js';
      import { readFileTool } from './src/tools.js';
      mkdirSync(CONFIG_DIR, { recursive: true });
      writeFileSync(CONFIG_PATH, 'MODEL_RUNTIME=codex\\nMODEL=fixture\\nTOOL_MODE=native\\n');
      const legacy = join(CONFIG_DIR, 'connections.json');
      const bytes = '{"microsoft-graph":{"refreshToken":"synthetic-secret"}}';
      writeFileSync(legacy, bytes);
      assert.match(describeProtection(legacy), /private configuration/);
      assert.match(readFileTool({ filename: legacy }).error, /private configuration/);
      const alias = join(CONFIG_DIR, '..', 'legacy-alias.json');
      linkSync(legacy, alias);
      assert.match(readFileTool({ filename: alias }).error, /private configuration/);
      assert.equal(typeof readProviders, 'function');
      const ui = { viewMode:'splash', message:()=>({}), enterConversation(){}, reset(){}, confirmTool:async()=>true };
      for (const name of ['setMeta','setState','focusInput','activity','follow','append','cancelModal','notice','close','showSplash']) ui[name]=()=>{};
      let network = 0;
      globalThis.fetch = async () => { network++; throw Error('unexpected network'); };
      let offered = [];
      const agent = createAgent(ui, { loadCustomTools:async()=>[], executeLlmCall:async (_messages,_onText,_signal,options) => {
        offered = options.tools.map(d => d.function.name);
        return { role:'assistant', content:'done', finish_reason:'stop' };
      }});
      await agent.start();
      await agent.submit('Hello');
      assert.equal(network, 0);
      assert.ok(offered.length > 0);
      assert.equal(offered.includes('microsoft_graph'), false);
      await agent.quit();
      assert.equal(readFileSync(legacy, 'utf8'), bytes);
    `;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
      cwd: process.cwd(), env: { ...process.env, HOME: home, USERPROFILE: home, MODEL_RUNTIME: 'api', MODEL: 'fixture', API_KEY: 'synthetic', API_URL: 'https://example.invalid/v1', TOOL_MODE: 'native' }, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
  } finally { removeTree(root); }
});
