// Microsoft clouds: where a user signs in and where Microsoft Graph lives.
// The cloud chosen at sign-in decides both, so a US Government account never
// talks to the commercial endpoints (and the other way round).
const GRAPH_CLOUDS = Object.freeze({
  Global: Object.freeze({ login: "https://login.microsoftonline.com", graph: "https://graph.microsoft.com", tenant: "common" }),
  USGov: Object.freeze({ login: "https://login.microsoftonline.us", graph: "https://graph.microsoft.us", tenant: "organizations" }),
  USGovDoD: Object.freeze({ login: "https://login.microsoftonline.us", graph: "https://dod-graph.microsoft.us", tenant: "organizations" }),
});

export const CLOUD_NAMES = Object.freeze(Object.keys(GRAPH_CLOUDS));
// Existing token records use the original service identifier. Translate
// only at presentation boundaries, leaving saved data and routes intact.
export const publicCloudName = name => name === "USGovDoD" ? "USGovDedicated" : name;
export const PUBLIC_CLOUD_NAMES = Object.freeze(CLOUD_NAMES.map(publicCloudName));
export const DEFAULT_CLOUD = "Global";

// The public client Microsoft publishes for signed-in command-line access to
// Graph ("Microsoft Graph Command Line Tools", the one Connect-MgGraph uses).
// It exists in every cloud and accepts http://localhost redirects. Set
// GRAPH_CLIENT_ID to use an app registered in your own tenant instead.
export const DEFAULT_CLIENT_ID = "14d82eec-204b-4c2f-b7e8-296a70dab67e";

// Delegated permissions for everyday read and write work in the signed-in
// user's own mailbox, calendar, contacts, tasks and OneDrive.
export const DEFAULT_PERMISSIONS = Object.freeze([
  "User.Read", "Mail.ReadWrite", "Mail.Send", "MailboxSettings.Read", "Calendars.ReadWrite", "Contacts.ReadWrite",
  "Tasks.ReadWrite", "Files.ReadWrite",
]);

const OIDC_SCOPES = ["openid", "profile", "offline_access"];
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const PERMISSION = /^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+){1,4}$/;

export function cloudNamed(name = DEFAULT_CLOUD) {
  const requested = String(name).toLowerCase();
  const key = CLOUD_NAMES.find(candidate => candidate.toLowerCase() === requested || publicCloudName(candidate).toLowerCase() === requested);
  if (!key) throw new Error(`Unknown cloud ${JSON.stringify(name)}. Use one of: ${PUBLIC_CLOUD_NAMES.join(", ")}.`);
  return { name: key, ...GRAPH_CLOUDS[key] };
}

// The cloud that signs in at `login` and keeps Graph at `graphHost` (a bare
// host name, as Microsoft's tenant discovery gives it), or null. GCC High and
// the dedicated cloud share one sign-in host, so a tenant's Graph host is what tells them apart.
export function cloudForGraphHost(login, graphHost) {
  const host = String(graphHost ?? "").trim().toLowerCase();
  const name = CLOUD_NAMES.find((candidate) => GRAPH_CLOUDS[candidate].login === login && GRAPH_CLOUDS[candidate].graph === `https://${host}`);
  return name ? cloudNamed(name) : null;
}

// A scope string asked of one cloud, asked of another: each permission
// qualified with `from`'s Graph address is qualified with `to`'s instead.
export function rescope(scope, from, to) {
  return String(scope ?? "").split(/\s+/).filter(Boolean)
    .map((entry) => entry.toLowerCase().startsWith(`${from.graph}/`) ? `${to.graph}/${entry.slice(from.graph.length + 1)}` : entry).join(" ");
}

export function normalizeClientId(value) {
  const id = String(value ?? "").trim();
  if (!id) return DEFAULT_CLIENT_ID;
  if (!GUID.test(id)) throw new Error("GRAPH_CLIENT_ID must be an application (client) ID such as 14d82eec-204b-4c2f-b7e8-296a70dab67e.");
  return id.toLowerCase();
}

// A tenant id, a verified domain, or one of the shared endpoints.
export function normalizeTenant(value, cloud) {
  const tenant = String(value ?? "").trim();
  if (!tenant) return cloud.tenant;
  if (!TENANT.test(tenant)) throw new Error("tenant must be a tenant ID or domain, such as contoso.onmicrosoft.com.");
  return tenant.toLowerCase();
}

// Graph permission names as the user or model writes them: "Mail.ReadWrite".
export function normalizePermissions(values = []) {
  if (!Array.isArray(values)) throw new Error("scopes must be a list of Microsoft Graph permission names.");
  const names = [];
  for (const value of values) {
    const name = permissionName(value);
    if (!PERMISSION.test(name)) throw new Error(`${JSON.stringify(String(value).slice(0, 80))} is not a Microsoft Graph permission name (expected something like Mail.ReadWrite).`);
    if (!names.some((existing) => existing.toLowerCase() === name.toLowerCase())) names.push(name);
  }
  return names;
}

// "https://graph.microsoft.us/Mail.Read" and "Mail.Read" name one permission.
function permissionName(value) {
  return String(value ?? "").trim().replace(/^https:\/\/[^/]+\//i, "");
}

// The scope parameter for a sign-in. National clouds need each permission
// qualified with that cloud's Graph address; the commercial cloud accepts it.
export function scopeParameter(cloud, permissions) {
  return [...permissions.map((name) => `${cloud.graph}/${name}`), ...OIDC_SCOPES].join(" ");
}

// Everything this account already consented to, and nothing new.
export function grantedOnlyScope(cloud) {
  return [`${cloud.graph}/.default`, ...OIDC_SCOPES].join(" ");
}

// The permission names in a token response's scope string.
export function grantedPermissions(scope) {
  return String(scope ?? "").split(/\s+/).map(permissionName)
    .filter((name) => name && !["openid", "profile", "offline_access", "email", ".default"].includes(name.toLowerCase()));
}
