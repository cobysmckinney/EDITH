// What the window shows in its main area, worked out from plain values so it
// can be tested without React: the place a request opens, and which chat a
// new conversation or a command may use. The right panel's rules are in
// panel-view.js; useWorkspaceLayout (workspace-layout.js) holds the state.
import { isPlace, placeOffered } from './nav-view.js';

// The place to show after a request for one (null: none). A place this
// platform does not offer (Scripts and Changes without the Windows admin
// pack) is not opened; featurePacks: the overview's, null until it arrives.
export function placeToShow(target, featurePacks) {
  return isPlace(target) && placeOffered(target, featurePacks) ? target : null;
}

// Opening History can reuse a blank Wingman session. A draft, including
// a staged file, stays attached to its original session.
export function reusableChat({ chats, list, selectedChatId }, draft) {
  const current = chats[selectedChatId];
  const listed = list.find(item => item.id === selectedChatId);
  if (!current || current.entries.length || current.busy || current.prompt || current.restoreInput) return null;
  return listed?.botId || listed?.sessionId || listed?.customTitle || draft?.text?.trim() || draft?.attachments?.length ? null : current;
}

// A chat that can run a command now: the shown one if it is idle, otherwise
// the first idle one listed. undefined when every chat is busy or asking.
export function idleChatId({ chats, list, selectedChatId }) {
  const idle = id => chats[id] && !chats[id].busy && !chats[id].prompt;
  return idle(selectedChatId) ? selectedChatId : list.find(item => idle(item.id))?.id;
}
