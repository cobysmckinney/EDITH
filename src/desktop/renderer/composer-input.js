// What the composer does with text typed while a task is running. Plain text
// is a correction for the running task; /stop stops it; any other known slash
// command is refused, since it would otherwise reach the task as a correction.
export function busyInputAction(value, commands) {
  const word = /^\/[A-Za-z][\w-]*/.exec(value.trim())?.[0]?.toLowerCase();
  if (!word) return 'update';
  if (word === '/stop' && value.trim().toLowerCase() === '/stop') return 'stop';
  return commands.some(item => item.command.split(' ')[0] === word) ? 'refuse' : 'update';
}

export const BUSY_COMMAND_MESSAGE = 'Commands are unavailable while a task is running. Use Stop (or /stop) first, or type a plain-text correction.';
