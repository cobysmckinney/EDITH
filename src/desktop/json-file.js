// The desktop's small state files under ~/.edith (the tour, the window's
// place): written whole to a temporary file, then renamed over the old one,
// so a crash mid-write never leaves half a file. Windows briefly refusing a
// file (antivirus, an indexer) is retried (src/store-file.js). The open-chat
// list is a store (src/desktop/chats/chat-list-store.js).
import { readJsonOr, writeWholeFile } from "../core/store.js";

export function writeJsonAtomic(path, data) {
  writeWholeFile(path, JSON.stringify(data));
}

// The parsed file, or null when it is missing or not JSON.
export function readJsonFile(path) {
  return readJsonOr(path, null);
}
