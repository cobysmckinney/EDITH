// What the conversation and the Artifacts panel show for an artifact, apart
// from React: its plain fields from a protocol event, and its labels.

// open: the label of "open in its own app"; none for a page, which is shown
// only in the Artifacts panel (src/artifacts/kinds.js, opensInOwnApp).
const KINDS = {
  html: { label: 'Page', icon: 'code', open: null },
  pdf: { label: 'PDF', icon: 'doc', open: 'Open in your PDF reader' },
  pptx: { label: 'Presentation', icon: 'slides', open: 'Open in PowerPoint' },
  xlsx: { label: 'Spreadsheet', icon: 'table', open: 'Open in Excel' },
};
export const ARTIFACT_ID = /^a[1-9][0-9]{0,5}$/;
const text = (value, limit) => (typeof value === 'string' ? value.slice(0, limit) : '');
const count = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

// An event's artifact as plain, bounded fields, or null when it is not one.
export function artifactOf(source) {
  if (!source || typeof source !== 'object' || typeof source.id !== 'string' || !ARTIFACT_ID.test(source.id) || !Object.hasOwn(KINDS, source.kind)) return null;
  return { id: source.id, kind: source.kind, title: text(source.title, 120) || text(source.name, 120) || 'Untitled', name: text(source.name, 200),
    bytes: count(source.bytes), version: Math.max(1, count(source.version)), updatedAt: count(source.updatedAt) };
}

export const kindLabel = kind => KINDS[kind]?.label ?? 'Document';
export const kindIcon = kind => KINDS[kind]?.icon ?? 'doc';
export const openLabel = kind => KINDS[kind]?.open ?? 'Open in its own app';
export const opensInOwnApp = kind => Boolean(KINDS[kind]?.open);

// "43 KB", "1.2 MB".
export function sizeLabel(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// The line under an artifact's title: "Presentation · 43 KB".
export function artifactDetail(artifact) {
  return [kindLabel(artifact.kind), sizeLabel(artifact.bytes)].filter(Boolean).join(' · ');
}

// The newest card of each artifact among a reply's entries, in the order the
// artifacts first appeared: a document revised three times shows once.
export function artifactCards(entries) {
  const latest = new Map();
  for (const entry of entries) if (entry.role === 'ARTIFACT' && entry.artifact) latest.set(entry.artifact.id, entry.artifact);
  return [...latest.values()];
}

// A link an artifact's page asked to open, as the panel shows it: its host
// and the address shortened, or null when it is not a web address.
export function linkView(url) {
  if (typeof url !== 'string' || url.length > 2048) return null;
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
  return { url: parsed.href, host: parsed.host, shown: parsed.href.length > 90 ? `${parsed.href.slice(0, 89)}…` : parsed.href };
}

// Wingman's request to show an artifact opens the panel only when it arrives
// while its chat is on screen. last: { chatId, nonce } as this last saw them.
// A request made while the chat was hidden is passed over when the chat is
// shown later, so visiting a chat never pops its old document open.
// Returns { last, id }: id is the artifact to open, or null.
export function artifactToOpen(last, chatId, request) {
  const nonce = request?.nonce ?? null;
  const opens = Boolean(request) && last?.chatId === chatId && last.nonce !== nonce;
  return { last: { chatId, nonce }, id: opens ? request.id : null };
}

// The artifact a chat's panel shows, or null. opened: chat id -> { id,
// conversation }, what the user or Wingman opened. One opened in an earlier
// conversation of the chat (before /new or /resume) is never matched against
// the new list, whose ids start again at a1.
export function shownArtifact(opened, chat) {
  const entry = chat ? opened?.[chat.id] : null;
  if (!entry || entry.conversation !== chat.conversation) return null;
  return chat.artifacts.find(item => item.id === entry.id) ?? null;
}
