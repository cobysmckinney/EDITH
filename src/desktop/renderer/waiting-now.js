import { chatStatusView } from './chat-store.js';
import { MAIN_BOT } from './bot-appearance.js';

export function waitingNow(chats, bots, tabs) {
  const owners = new Map((bots ?? []).map(bot => [bot.id, bot.qualifiedName || bot.name]));
  owners.set(MAIN_BOT, 'Orion');
  return chats.flatMap(chat => {
    const owner = chat.botId ?? MAIN_BOT;
    const common = { chatId: chat.id, owner, bot: owners.get(owner) ?? 'Bot', title: chat.title };
    const rows = [];
    if (chat.status === 'awaiting_approval') {
      rows.push({ ...common, key: chat.id + '/' + chat.promptSince, reason: chatStatusView(chat).label, since: chat.promptSince ?? chat.lastActivity });
    }
    const waiting = tabs?.filter(item => item.chat === chat.id) ??
      (chat.browserWait ? [{ kind: chat.browserWait }] : []);
    for (const { tab, kind, since } of waiting) {
      const reason = kind === 'paused' ? 'Waiting for you to return control' : chatStatusView({ browserWait: kind }).label;
      rows.push({ ...common, key: [chat.id, tab, kind, since].join('/'), browser: true, tab, reason, since: since ?? chat.lastActivity });
    }
    return rows;
  }).sort((a, b) => a.since - b.since);
}
