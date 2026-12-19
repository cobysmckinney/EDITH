// Wingman's environment variables (#762). Each one has a WINGMAN_ name and
// the EDITH_ name it had before Wingman was renamed. Both are read, forever:
// WINGMAN_X when it is set (to anything but ""), else EDITH_X.
//
// A copy of 6.x reads only the EDITH_ names, never WINGMAN_HOME (src/data-dir.js):
// 6.4 always uses ~/.edith.
// So a variable Wingman sets for a process that may run another release (the
// desktop relaunching itself, a scheduled run, an installer handing over to
// an older release's setup script) is set under both names, with one value:
// the new name so a WINGMAN_ one the user set cannot win over it, the old
// one for an older release.
//
// Pure, with no imports: installers' Node scripts and the launcher may use it.
export const ENV_PREFIX = "WINGMAN_";
export const LEGACY_ENV_PREFIX = "EDITH_";

const PREFIXES = ["ORION_", ENV_PREFIX, LEGACY_ENV_PREFIX];
const NAME = /^[A-Z][A-Z0-9_]*$/;

// Try the current name first, then the previous names in order.
export function envNames(name) {
  // A name already prefixed would read WINGMAN_WINGMAN_X: a mistake.
  if (!NAME.test(String(name)) || PREFIXES.some(prefix => String(name).startsWith(prefix))) throw new Error(`Not a variable name without its prefix: ${name}`);
  return PREFIXES.map(prefix => prefix + name);
}

const isSet = (value) => value !== undefined && value !== null && value !== "";

// The full name of the variable that is set (WINGMAN_ first), or null.
export function envSource(env, name) {
  return envNames(name).find((full) => isSet(env?.[full])) ?? null;
}

// The value of WINGMAN_<name>, else EDITH_<name>, else undefined.
export function readEnv(env, name) {
  const source = envSource(env, name);
  return source ? env[source] : undefined;
}

// Both names set to value, to spread into a child's environment.
export function envPair(name, value) {
  const [, current, legacy] = envNames(name);
  return { [current]: value, [legacy]: value };
}

// Sets both names to value in env (see above), and returns env.
export function setEnv(env, name, value) {
  return Object.assign(env, envPair(name, value));
}

// Removes both names from env, and returns env.
export function deleteEnv(env, name) {
  for (const full of envNames(name)) delete env[full];
  return env;
}
