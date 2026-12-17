// Check the serialized recording before it becomes part of the public demo.
// JSON escapes backslashes, and a path in a URL can use forward slashes.
// Compare the same form throughout and keep local details out of the error.
const normalized = (text) => text.replace(/[\\/]+/g, '/').toLowerCase();

export function assertRecordingPrivate(text, { home, user, temp, fixture }) {
  const flat = normalized(text);
  const local = [home, user, temp, fixture, 'site-fixture'].some(value =>
    value && value.length > 2 && flat.includes(normalized(value)));
  const otherProfile = /[a-z]:\/users\/(?!(?:alex|public)(?:\/|"))[^"/]+/.test(flat);
  if (local || otherProfile) throw new Error('The recording still contains local details. Nothing was published.');
}
