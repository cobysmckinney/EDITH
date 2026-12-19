// Identity belongs to the bot. A task has its own id, instruction,
// schedule, permissions, queue and run records. On disk its parent is
// explicit. An older scheduler sees the original bot record and ignores
// the new tasks rather than running them without their bot's context.
export const MAX_BOTS = 40;
export const BOT_ID_PATTERN = /^[a-f0-9]{8}$/;
export const isBotId = id => typeof id === "string" && BOT_ID_PATTERN.test(id);
export const isBotJob = job => job?.kind === "bot";
export const ownerOf = job => isBotJob(job) ? job.id : job?.ownerBotId ?? null;

// The scheduler keeps its existing single queue. Only this codec turns
// the stored tree into queue entries and back, inside the schedule lock.
export function scheduledEntries(jobs) {
  const records = [];
  const ids = new Set(jobs.map(job => job?.id));
  for (const job of jobs) {
    if (job?.ownerBotId !== undefined) throw new Error("A task needs an owning profile.");
    if (!isBotJob(job) || job.bot_tasks === undefined) { records.push(job); continue; }
    const { bot_tasks: tasks, ...profile } = job;
    if (!isBotId(profile.id) || !Array.isArray(tasks) || jobs.some(other => other !== job && other?.id === profile.id)) throw new Error("Invalid bot profile.");
    records.push(profile);
    for (const task of tasks) {
      if (!isBotId(task?.id) || ids.has(task.id) || task.kind !== undefined || task.ownerBotId !== undefined ||
          task.bot_tasks !== undefined || typeof task.prompt !== "string" || typeof task.schedule !== "string") {
        throw new Error("Invalid scheduled task for a bot.");
      }
      ids.add(task.id);
      // A previous release can change the profile without knowing about
      // its tasks. Never run one in an old copy of its working folder.
      records.push({ ...task, ownerBotId: profile.id, workspace: profile.workspace });
    }
  }
  return records;
}

export function storedProfiles(entries) {
  const jobs = [];
  const profiles = new Map();
  for (const job of entries) {
    if (job.ownerBotId !== undefined) continue;
    if (isBotJob(job)) {
      const profile = { ...job };
      profiles.set(job.id, profile);
      jobs.push(profile);
    } else jobs.push(job);
  }
  for (const { ownerBotId, ...task } of entries) {
    if (ownerBotId === undefined) continue;
    const profile = profiles.get(ownerBotId);
    if (!profile || task.kind !== undefined) throw new Error("This bot no longer owns that task.");
    (profile.bot_tasks ??= []).push(task);
  }
  return jobs;
}
