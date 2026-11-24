import { startScheduler, installScheduledJobFence, schedulerStatus } from '../../src/scheduler.js';
import { readJobs } from '../../src/schedule.js';
import { fork } from 'node:child_process';
import { writeFileSync } from 'node:fs';

if (process.argv[2] === 'orphan') {
  installScheduledJobFence();
  process.send?.({ type: 'armed' });
  setTimeout(() => { writeFileSync(process.argv[3], 'unattended effect'); process.exit(0); }, 500);
} else if (process.argv[2] === 'child-owner') {
  const child = fork(new URL(import.meta.url), ['orphan', process.argv[3]], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  child.on('message', message => { if (message.type === 'armed') process.send?.({ type: 'armed', pid: child.pid }); });
} else {
  const active = process.argv[2] === 'active';
  const scheduler = startScheduler({ intervalMs: 60000, keepAlive: active,
    runJob: async () => {
      if (active) {
        process.send?.({ type: 'entered' });
        await new Promise(() => {});
      }
      process.send?.({ type: 'duplicate' });
      return { outcome: 'Finished' };
    } });
  await scheduler.tick();
  if (!active) {
    process.send?.({ type: 'done', job: readJobs()[0], status: schedulerStatus() });
    scheduler.stop();
  }
}
