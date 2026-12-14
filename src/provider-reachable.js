// Whether the model provider can be reached from this computer, checked
// before the scheduler starts a run that needs it (#777). A laptop that
// wakes from sleep runs the slots it missed at once, often before Wi-Fi or
// the VPN is back; such a run failed at its first model call, and its slot
// was gone. The scheduler waits instead (startScheduler's networkReady).
//
// The check is a TCP connection to the provider's host and port: the name
// lookup and the route the run's own request will need. Nothing is sent over
// it. It goes to the proxy instead when one is configured for Node.js. A
// provider on this computer (a local model server) and a runtime that is
// not an HTTP endpoint (a signed-in command-line runtime) count as reachable.
import { connect } from "node:net";
import { readSavedConfig } from "./config.js";
import { runtimeKind } from "./model-runtimes/common.js";

// How long one check waits for the connection.
const CONNECT_TIMEOUT_MS = 5_000;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|::1|\[::1\])$/i;

function addressOf(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (!/^https?:$/.test(parsed.protocol) || !parsed.hostname) return null;
  const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
  return { host, port: Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80) };
}

// The proxy the run's requests go through, when Node.js is told to use one.
function proxyUrl(env) {
  if (!["1", "true"].includes(String(env.NODE_USE_ENV_PROXY ?? "").toLowerCase())) return null;
  return env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || null;
}

// Where a run's model requests go: { host, port }, or null when there is
// nothing on the network to check. The run reads the same configuration
// (src/config.js loadConfig): the environment first, then ~/.edith/config.
export function providerAddress({ env = process.env, saved = readSavedConfig() } = {}) {
  const setting = (key) => env[key]?.trim() || saved?.[key] || "";
  if (runtimeKind(setting("MODEL_RUNTIME") || "api") !== "api") return null;
  // Not set up yet: the run reports that itself, and waiting will not change it.
  const provider = addressOf(setting("API_URL"));
  if (!provider || LOOPBACK.test(provider.host)) return null;
  const proxy = proxyUrl(env);
  return (proxy && addressOf(proxy)) || provider;
}

// Resolves whether a TCP connection to address opens within timeoutMs.
export function canConnect({ host, port }, { timeoutMs = CONNECT_TIMEOUT_MS, open = connect } = {}) {
  return new Promise((resolve) => {
    let socket;
    const finish = (reachable) => { try { socket?.destroy(); } catch { /* closed */ } resolve(reachable); };
    try { socket = open({ host, port }); } catch { resolve(false); return; }
    socket.setTimeout?.(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

// The scheduler's default check (startScheduler's networkReady). An error
// in reading the configuration counts as reachable: the run then reports
// what is wrong itself, as it did before this check.
export async function providerReachable({ address = null, connectTo = canConnect } = {}) {
  let target;
  try { target = address ?? providerAddress(); } catch { return true; }
  if (!target) return true;
  return connectTo(target);
}
