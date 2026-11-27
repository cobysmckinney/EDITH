// Small pieces the chat manager (src/desktop/chats.js) shares with its bot
// reports and background handoff.

// The outcome a chat shows (as `error`) when what it finished needs the user.
export const NEEDS_ATTENTION = "Needs attention";

// Waits for a promise at most ms; its failure is ignored.
export function bounded(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, ms); timer.unref?.(); });
  return Promise.race([Promise.resolve(promise).catch(() => {}), timeout]).finally(() => clearTimeout(timer));
}
