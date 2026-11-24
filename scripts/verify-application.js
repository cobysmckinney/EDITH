// Run the packaged Node runtime, not the developer's installed Node. This also
// checks that native SDK dependencies survive electron-builder's file pruning.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const output = resolve('release/application');
const suffix = process.arch === 'x64' ? '' : `-${process.arch}`;
const directory = process.platform === 'win32' ? join(output, `win${suffix}-unpacked`)
  : process.platform === 'darwin' ? join(output, `mac${suffix}`, 'EDITH.app', 'Contents')
  : join(output, `linux${suffix}-unpacked`);
const executable = process.platform === 'win32' ? join(directory, 'EDITH.exe')
  : process.platform === 'darwin' ? join(directory, 'MacOS', 'EDITH') : join(directory, 'edith');
const application = join(directory, process.platform === 'darwin' ? 'Resources' : 'resources', 'app');
const metadata = JSON.parse(readFileSync(join(application, 'package.json'), 'utf8'));
if (metadata.main !== 'src/desktop/application.js' || metadata.releaseChannel !== 'application') {
  throw new Error('Packaged application has the wrong entry point or channel.');
}
for (const path of [metadata.main, 'src/desktop/dist/index.html', 'src/desktop/preload.cjs', 'src/main.js', 'README']) {
  if (!existsSync(join(application, path))) throw new Error(`Missing application file: ${path}`);
}
for (const path of ['vendor', '.git', '.edith', 'node_modules/electron-builder']) {
  if (existsSync(join(application, path))) throw new Error(`Unexpected packaged directory: ${path}`);
}
const home = mkdtempSync(join(tmpdir(), 'edith-package-check-'));
try {
  execFileSync(executable, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { Worker } from 'node:worker_threads';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    assert.ok(Number(process.versions.node.split('.')[0]) >= 22);
    await import('openai');
    await import('@anthropic-ai/claude-agent-sdk');
    await import('@trycua/cua-driver');
    await import('./src/agent.js');
    const { readmeCandidates } = await import('./src/constants.js');
    assert.ok(readmeCandidates().length);
    // Exercise a subprocess using the same executable as scheduled jobs.
    const { execFileSync } = await import('node:child_process');
    const claude = require.resolve('@anthropic-ai/claude-agent-sdk-' + process.platform + '-' + process.arch +
      (process.platform === 'win32' ? '/claude.exe' : '/claude'));
    assert.match(execFileSync(claude, ['--version'], { encoding: 'utf8', timeout: 15_000 }), /Claude/);
    assert.equal(execFileSync(process.execPath, ['-p', '6 * 7'], { encoding: 'utf8' }).trim(), '42');
    const worker = new Worker('import { parentPort } from "node:worker_threads"; parentPort.postMessage(42)', { eval: true, execArgv: ["--input-type=module"] });
    await new Promise((resolve, reject) => { worker.once('message', value => {
      try { assert.equal(value, 42); resolve(); } catch (error) { reject(error); }
    }); worker.once('error', reject); });
    console.log('Packaged runtime, dependencies, subprocess and worker checks passed.');
  `], { cwd: application, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HOME: home,
    USERPROFILE: home, EDITH_LOG: '0' }, stdio: 'inherit', timeout: 60_000 });
} finally {
  rmSync(home, { recursive: true, force: true });
}
