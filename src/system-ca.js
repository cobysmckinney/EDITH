// Trust the operating system's certificate store as well as Node's bundled
// list. Work networks often inspect HTTPS and re-sign it with a company root
// certificate that IT installs into Windows; browsers trust it, but Node only
// trusts its bundled list and fails with UNABLE_TO_GET_ISSUER_CERT_LOCALLY.
// This is what Node's --use-system-ca does, applied once per process.
import tls from "node:tls";

let applied = null;

// Returns { added } (certificates added from the system store), or
// { unavailable } on a Node.js without the API. Never throws.
export function trustSystemCertificates({ api = tls, force = false } = {}) {
  if (applied && !force) return applied;
  if (typeof api.getCACertificates !== "function" || typeof api.setDefaultCACertificates !== "function") {
    applied = { added: 0, unavailable: true };
    return applied;
  }
  try {
    // Node may hand back stored certificates with different line breaks.
    const same = (certificate) => certificate.replace(/\s+/g, "");
    const current = api.getCACertificates("default");
    const known = new Set(current.map(same));
    const extra = api.getCACertificates("system").filter((certificate) => !known.has(same(certificate)));
    if (extra.length) api.setDefaultCACertificates([...current, ...extra]);
    applied = { added: extra.length };
  } catch (error) {
    applied = { added: 0, error: error.message };
  }
  return applied;
}
