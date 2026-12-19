// The desktop, terminal and demo read replies from all three generations.
import { BEFORE_ORION, DUAL_READ } from "./legacy-names.js";

export const REPLY_ROLES = Object.freeze(["ORION", BEFORE_ORION.replyRole, DUAL_READ.replyRole]);

export function isReplyRole(role) {
  return REPLY_ROLES.includes(role);
}
