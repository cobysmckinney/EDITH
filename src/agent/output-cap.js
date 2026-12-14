// Wingman bounds the output of its own side requests (the compaction summary,
// the learning review) with max_tokens. Local sign-in runtimes (Codex,
// Claude Code) refuse a max-token override, so the bound is sent only where
// the chat's model profile accepts one (src/model-profiles.js); elsewhere
// the request is sent without it rather than failing.
import { planProfile, requestPlan } from "../load-balancer.js";
import { readProviders } from "../providers.js";

// selection: the chat's own { providerId, model }, if any.
export function acceptsMaxTokens(selection = null, { env = process.env, read = readProviders } = {}) {
  let plan = null;
  try { plan = requestPlan(env, read, selection); } catch { /* the process-wide runtime decides */ }
  return planProfile(plan, env).acceptsOutputCap;
}

// The request tuning with output held to `cap` tokens (or the user's lower
// MAX_TOKENS) where the endpoint accepts that; unchanged where it does not.
export function cappedTuning(tunables, cap, selection = null, source = {}) {
  if (!acceptsMaxTokens(selection, source)) return tunables;
  return { ...tunables, maxTokens: Math.min(tunables?.maxTokens ?? cap, cap) };
}
