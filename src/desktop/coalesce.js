// Runs `work` once on the next turn of the event loop however often it was
// asked for in this one: several changes in one request (closing a chat,
// clearing settled ones, a History rename) send one list, not several (#527).
export function coalesced(work, schedule = setImmediate) {
  let queued = false;
  return () => {
    if (queued) return;
    queued = true;
    schedule(() => { queued = false; work(); });
  };
}
