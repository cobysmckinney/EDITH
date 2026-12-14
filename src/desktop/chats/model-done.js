// Done by Wingman (#748): the model marked a chat's work finished
// (mark_done, src/agent/mark-done.js) and the chat moves to Done, but not at
// once. It moves only after the user has seen the reply (the chat was on
// screen after the reply finished: shown, with the window in front and
// focused, windowInFront) and then left the chat (another chat or page was
// shown, or the window closed). A notice then offers Undo, which brings the
// chat back without showing it: the user stays where they are.
//
// The signal is dropped, and the chat stays in Chats, when the chat is
// pinned, a bot's, waiting on the user (an approval, a question, its browser
// waiting for a hand-off, a page dialog or a certificate), working, holding a
// reply not read yet, or when Settings has "Wingman may mark finished chats
// Done" off. A new message (any run) cancels it. The idle rule (autoDone in
// ../chats.js) is a separate backstop.
//
// Pending signals live in memory only: a restart forgets them.
//
// hooks (from the chat manager):
//   enabled()             the setting is on
//   onScreen()            the window is in front of the user (windowInFront)
//   activeChatId()        the chat shown in the window, or null
//   browserWaiting()      ids of the chats whose browser waits on the user
//   blocked(chat)         why the chat may not move now ("" when it may):
//                         working, waiting, unread, pinned, a bot's, Done
//   settle(chat)          moves the chat to Done (by Wingman)
// Whether the window is in front of the user: visible, not minimized, and
// focused. A window another program's covers, or that sits behind it, is not
// (owner decision, #825 round 5). window: an Electron BrowserWindow or null.
export function windowInFront(window) {
  try { return Boolean(window && !window.isDestroyed() && window.isVisible() && !window.isMinimized() && window.isFocused()); }
  catch { return false; }
}

export function createModelDone(hooks) {
  const { enabled, onScreen, activeChatId, browserWaiting, blocked, settle } = hooks;
  const isEnabled = () => { try { return enabled() === true; } catch { return false; } };
  const inFront = () => { try { return onScreen() === true; } catch { return false; } };
  const browserWaits = (chat) => { try { return browserWaiting().includes(chat.id); } catch { return true; } };

  // A reply finished. done: the model marked the work finished and the
  // request ended as a success. The chat is seen now if it is shown.
  // Anything else (a reply without the signal) clears a pending one.
  function finished(chat, done) {
    chat.doneSignal = null;
    if (!done || !isEnabled() || chat.botId || chat.agent?.kept) return;
    chat.doneSignal = { seen: chat.id === activeChatId() && inFront() };
  }

  // A new message, any run, or a prompt to the user: the signal is dropped.
  function cancel(chat) {
    chat.doneSignal = null;
  }

  // The chat is on screen: its finished reply has been seen.
  function shown(chat) {
    if (chat?.doneSignal && inFront()) chat.doneSignal.seen = true;
  }

  // The user left the chat. Moves it to Done when the reply was seen and
  // nothing holds it; otherwise a seen signal is dropped (it was the user's
  // chance) and an unseen one waits for the chat to be shown. Returns
  // whether the chat moved.
  function left(chat) {
    const signal = chat?.doneSignal;
    if (!signal) return false;
    if (!signal.seen) return false;
    chat.doneSignal = null;
    if (!isEnabled() || blocked(chat) || browserWaits(chat)) return false;
    try { settle(chat); return true; } catch { return false; }
  }

  return { finished, cancel, shown, left };
}
