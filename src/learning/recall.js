import { botKnowledge } from "../bot-knowledge.js";
import { ownerOf } from "../bot-tasks.js";
import { intactJobs } from "../schedule.js";

// One directory snapshot per search. Older run records only name the
// scheduled job. With no trustworthy owner, skip them rather than showing
// another bot's run in the main conversation.
export function recallFilter() {
  const { id } = botKnowledge();
  let owners;
  return session => {
    if (session.botChat) return session.botChat === id;
    if (!session.scheduled) return id === null;
    if (session.scheduledBot !== undefined) return session.scheduledBot === id;
    owners ??= new Map((intactJobs() ?? []).map(job => [job.id, ownerOf(job)]));
    return owners.get(session.scheduled) === id;
  };
}
