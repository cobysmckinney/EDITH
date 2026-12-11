// Every PowerShell this Windows computer has, as src/windows-system.js starts
// it: PowerShell 7 first, then Windows PowerShell 5.1. The installers must
// work in both (PowerShell 7 where policy blocks 5.1, 5.1 where 7 is not
// installed), so their tests run under each. With PowerShell 7 hidden from
// the resolver (CI's fallback step) that is 5.1 alone. Elsewhere: one entry,
// for the names of tests that skip there.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { powerShell7, powerShellChildEnv, powerShellHost } from "../src/windows-system.js";

export function everyPowerShell(env = process.env) {
  const hosts = [powerShellHost(env, () => true), powerShellHost(env, (path) => path !== powerShell7(env))];
  if (process.platform !== "win32") return hosts.slice(0, 1);
  const found = hosts.filter((host) => existsSync(host.path));
  return found.length ? found : hosts.slice(1);
}

// The host's program with args; Windows PowerShell 5.1 without PowerShell 7's
// module folders, as Wingman starts it.
export function spawnPowerShell(host, args, options = {}) {
  return spawn(host.path, args, { ...options, env: powerShellChildEnv(host, options.env ?? process.env) });
}

export function spawnPowerShellSync(host, args, options = {}) {
  return spawnSync(host.path, args, { ...options, env: powerShellChildEnv(host, options.env ?? process.env) });
}
