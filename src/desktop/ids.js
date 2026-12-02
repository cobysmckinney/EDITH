// The id formats the desktop checks: one definition each, used by the IPC
// handlers (main.js), the chat manager (chats.js) and the background registry
// (background.js). The session and bot patterns are their stores' own, so every
// id a store accepts is accepted here. The sandboxed preload cannot import
// a module; it keeps its own copies, and test/desktop-ipc-parity.test.js pins
// them to these (and its artifact id to src/artifacts/store.js ARTIFACT_ID).
export { SESSION_ID_PATTERN } from "../sessions.js";

export const CHAT_ID_PATTERN = /^chat-[0-9a-f]{12}$/;
export { BOT_ID_PATTERN } from "../bots.js";
export const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
