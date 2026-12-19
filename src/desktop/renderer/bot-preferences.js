import { botLooks } from './bot-appearance.js';
import { readStoredText, writeStoredFlag, writeStoredText } from './stored-flag.js';

const LOOKS = 'orion.botLooks';
const MOTION = 'orion.animateBots';

export function localBotPreferences(storage) {
  const stored = readStoredText(LOOKS, null, storage);
  const motion = readStoredText(MOTION, null, storage);
  let looks = null;
  if (stored !== null) {
    try { looks = botLooks(JSON.parse(stored)); } catch { /* leave the original in place */ }
  }
  return { botLooks: looks, animateBots: motion === '1' ? true : motion === '0' ? false : null };
}

// An import can replace either field. An empty map and motion turned
// off are choices too. Never merge this machine's stale values into them.
export function missingBotPreferences(saved, local) {
  const changes = {};
  if (saved.botLooks == null && local.botLooks !== null) changes.botLooks = local.botLooks;
  if (saved.animateBots == null && local.animateBots !== null) changes.animateBots = local.animateBots;
  return changes;
}

// Earlier releases read their own storage. Mirror only successful saves.
export function mirrorBotPreferences(saved, storage) {
  if (saved.botLooks != null) writeStoredText(LOOKS, JSON.stringify(saved.botLooks), storage);
  if (typeof saved.animateBots === 'boolean') writeStoredFlag(MOTION, saved.animateBots, storage);
}
