// What the main process tears down when Orion quits: the scheduler, the
// browser, the artifact view, the power blocker, feature background work.
//
// app.quit() from outside the close path (the macOS Dock's Quit, logging out)
// raises before-quit before the window's close handler asks what to do with
// working chats. The user may still cancel, or keep the chats working without
// the window, so nothing is torn down while that window is open and no quit
// has been decided (#499). The close path ends with app.quit() once the window
// is gone, and that quit runs the teardown.
//
// decided(): true once the window is gone, closing, or a quit must stop
// everything.
export function createQuitTeardown({ app, decided }) {
  // All services share the same decision. A cancelled quit leaves every
  // callback in place for the next attempt, in registration order.
  const callbacks = [];
  app.on("before-quit", () => {
    if (!decided()) return;
    for (const teardown of callbacks.slice()) teardown();
  });
  return teardown => { callbacks.push(teardown); };
}

// Whether a quit was asked for from outside the window (the macOS Dock's
// Quit, logging out): closing the window then quits instead of keeping
// Orion in the tray (src/desktop/tray-host.js). reset(): the close it
// started was cancelled, so a later close may go to the tray again.
export function trackQuitRequests(app) {
  let asked = false;
  app.on("before-quit", () => { asked = true; });
  return { asked: () => asked, reset: () => { asked = false; } };
}
