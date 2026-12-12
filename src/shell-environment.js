// The environment given to the shells and scripts Wingman runs for the model.
// Wingman keeps its configuration in process.env (src/config.js), and that
// includes the provider's API key. A command must not be able to print it,
// so every process that runs model-written commands starts without it.
import { SETTINGS, settingEnvNames } from "./settings-registry.js";

// Every setting that holds a secret (src/settings-registry.js), under each
// name it can have in the environment.
const CREDENTIAL_NAMES = new Set(SETTINGS.filter((entry) => entry.type === "secret").flatMap((entry) => [entry.key, ...settingEnvNames(entry)]));

// PowerShell 7 reads these when it starts: no telemetry sent, and no check
// for (or notice of) a newer release in the output Wingman reads. Windows
// PowerShell 5.1 and bash ignore them. Every PowerShell Wingman starts gets
// its environment from here.
export const POWERSHELL_QUIET_ENV = Object.freeze({ POWERSHELL_TELEMETRY_OPTOUT: "1", POWERSHELL_UPDATECHECK: "Off" });

// Windows environment names are case-insensitive, so `Api_Key` is removed too.
export function shellEnvironment(extra = {}, env = process.env) {
  const result = { ...env, ...POWERSHELL_QUIET_ENV, ...extra };
  for (const name of Object.keys(result)) {
    if (CREDENTIAL_NAMES.has(name.toUpperCase())) delete result[name];
  }
  return result;
}
