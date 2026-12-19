import { fork } from 'node:child_process';
import { on } from 'node:events';

// The fixtures start the full engine twice. Bound each step, including
// cleanup, and report an early exit immediately with its stderr.
async function bounded(promise, step) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Recovery fixture timed out waiting for ' + step)), 45_000);
  });
  try { return await Promise.race([promise, timeout]); }
  finally { clearTimeout(timer); }
}

export function recoveryProcess(script) {
  return (phase, root, id = '', ...args) => {
    const child = fork(script, [phase, root, id, ...args], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: [] });
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
    const messages = on(child, 'message', { close: ['close'] });
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal, errors })));
    const exit = () => bounded(closed, phase + ' exit');
    async function next(event) {
      const { done, value } = await bounded(messages.next(), phase + ' ' + event);
      if (done) throw new Error('Recovery fixture exited before ' + event + ': ' + JSON.stringify(await exit()));
      return value[0];
    }
    async function stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exit();
    }
    return { child, next, exit, stop };
  };
}
