// One pending action for Settings, the sidebar and the boot fallback notice.
// Hold it across navigation and until a successful restart closes this window.
import { takeRestartRestore } from './restart-restore.js';

export function createUpdateActions(api, { current, onStatus, onPending, onError, beforeRestart }) {
  let pending = false, reading;
  async function run(request, change) {
    if (pending) return;
    pending = true;
    onPending({ base: current(), change });
    try {
      const next = await request();
      if (change.restarting) return;
      onStatus(next);
    } catch (error) {
      onError(error);
    }
    pending = false;
    onPending(null);
  }

  const restart = start => run(async () => {
    let restore = null;
    try { restore = beforeRestart(); } catch { /* restart even if storage is unavailable */ }
    try { await start(restore); }
    catch (error) {
      // A rejected restart must not resurrect this draft on an ordinary launch.
      if (restore) takeRestartRestore();
      throw error;
    }
  }, { restarting: true });

  return {
    // A delayed startup query must never displace a newer status event.
    async load() {
      if (current()) return;
      return reading ??= api.updates.status().then(next => {
        if (!current()) onStatus(next);
      }).finally(() => { reading = null; });
    },
    check: () => run(api.updates.check, { phase: 'checking' }),
    choose: channel => run(() => api.updates.setChannel(channel), { phase: 'checking', channel }),
    install: () => run(api.updates.install, { phase: 'installing', progress: { phase: 'installing' } }),
    turnOn: () => run(api.updates.turnOnAutomatic, { phase: 'installing', progress: { phase: 'turning-on' } }),
    restart: () => restart(api.updates.restart),
    retry: () => restart(api.updates.retry),
    dismiss: () => api.updates.dismissFallback().catch(onError),
  };
}

// The first progress event takes over from the immediate button feedback.
export function updateControls(status, pending, actions) {
  const change = pending?.change;
  const view = change?.phase && pending.base === status ? { ...status, ...change, error: '' } : status;
  const working = !!pending || ['checking', 'downloading', 'installing', 'updating'].includes(view?.phase);
  return { ...actions, view, working, restarting: !!change?.restarting };
}
