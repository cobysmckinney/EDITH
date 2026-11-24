// Main-process boundary for in-flight task corrections. Never log the text.
export function validateTaskCorrection(taskId, text, activeId, busy) {
  if (!busy || typeof taskId !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(taskId) || taskId !== activeId ||
      typeof text !== 'string' || !text.trim() || text.length > 50000) {
    throw new Error('Invalid task update or no matching in-flight task.');
  }
  return text.trim();
}
