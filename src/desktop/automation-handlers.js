// Scheduled work is read and changed through the same checked bridge as chats.
import * as bots from './bots-data.js';
import * as data from './data.js';
import { reviewList, reviewDetail, setReviewed } from './run-review.js';

export function installAutomationHandlers({ handle, chats, clearBotProfile, openWorkingFolder, withBackground }) {
  handle('review-list', reviewList);
  handle('review-detail', reviewDetail);
  handle('review-mark', setReviewed);
  handle('schedule', () => withBackground(data.scheduleView()));
  handle('schedule-create', async fields => withBackground(await data.createJobFromDesktop(fields, process.cwd())));
  handle('schedule-action', async (id, action, payload = null) => {
    const view = await data.jobActionFromDesktop(id, action, payload);
    return withBackground(view);
  });
  // Detach deleted bots and deliver outstanding reports to open bot chats.
  handle('bots', () => {
    chats.forgetMissingBots();
    chats.deliverBotReports();
    return withBackground(bots.botsView());
  });
  handle('bot-create', async fields => withBackground(await bots.createBotFromDesktop(fields, process.cwd())));
  handle('bot-notebook-history', id => bots.notebookHistoryView(id));
  handle('bot-folder', id => openWorkingFolder(bots.botFolder(id)));
  handle('bot-action', async (id, action, payload) => {
    const controls = action === 'remove' ? { closeBot: chats.closeBot, clearBotProfile }
      : action === 'computer' ? chats.computerChange(id) : undefined;
    const view = await bots.botActionFromDesktop(id, action, payload, controls);
    return withBackground(view);
  });
  // Shows the chat with a bot (its last conversation, or a new one).
  handle('bot-chat', id => chats.openBot(id));
}
