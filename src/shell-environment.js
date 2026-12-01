// The environment given to the shells and scripts Wingman runs for the model.
// Wingman keeps its configuration in process.env (src/config.js), and that
// includes the provider's API key. A command must not be able to print it,
// so every process that runs model-written commands starts without it.
import { SETTINGS } from "./settings-registry.js";

// Every setting that holds a secret (src/settings-registry.js), under each
// name it can have in the environment.
const CREDENTIAL_NAMES = new Set(SETTINGS.filter((entry) => entry.type === "secret").flatMap((entry) => [entry.key, entry.env].filter(Boolean)));

// Windows environment names are case-insensitive, so `Api_Key` is removed too.
export function shellEnvironment(extra = {}, env = process.env) {
  const result = { ...env, ...extra };
  for (const name of Object.keys(result)) {
    if (CREDENTIAL_NAMES.has(name.toUpperCase())) delete result[name];
  }
  return result;
}
