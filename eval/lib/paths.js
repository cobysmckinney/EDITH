import { isAbsolute, relative, sep } from "node:path";

// Whether child is a path strictly inside parent. No Wingman module is
// imported here: the run's process checks its folders with it before it
// loads any (eval/worker.js).
export function isInside(parent, child) {
  const rest = relative(parent, child);
  return Boolean(rest) && rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}
