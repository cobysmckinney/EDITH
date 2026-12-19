// Settings prefer ORION_ and still read both earlier spellings. Processes
// that may start a different release pass the same value for all three,
// including the EDITH_ name 6.4 reads. Home overrides have their own
// rules in data-dir.js. No imports, so installers can use these helpers.
export const ENV_PREFIX = "ORION_";
export const LEGACY_ENV_PREFIX = "EDITH_";

const PREFIXES = [ENV_PREFIX, "WINGMAN_", LEGACY_ENV_PREFIX];
const NAME = /^[A-Z][A-Z0-9_]*$/;

// Try the current name first, then the previous names in order.
export function envNames(name) {
  // A name already prefixed would read ORION_ORION_X: a mistake.
  if (!NAME.test(String(name)) || PREFIXES.some(prefix => String(name).startsWith(prefix))) throw new Error(`Not a variable name without its prefix: ${name}`);
  return PREFIXES.map(prefix => prefix + name);
}

const isSet = (value) => value !== undefined && value !== null && value !== "";

// The full name of the variable that is set (ORION_ first), or null.
export function envSource(env, name) {
  return envNames(name).find((full) => isSet(env?.[full])) ?? null;
}

// The value of the first name set, or undefined.
export function readEnv(env, name) {
  const source = envSource(env, name);
  return source ? env[source] : undefined;
}

// For a process that could launch a different release.
export function childEnv(name, value) {
  return Object.fromEntries(envNames(name).map(key => [key, value]));
}

export function setEnv(env, name, value) {
  return Object.assign(env, childEnv(name, value));
}

// Removes all aliases from env, and returns env.
export function deleteEnv(env, name) {
  for (const full of envNames(name)) delete env[full];
  return env;
}
