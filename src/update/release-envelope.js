// Format 3: a release's signed manifest in one file, with its files on
// GitHub Releases (docs/github-releases-plan.md, section 1.7).
//
// The envelope is https://agent.ascii.computer/releases/<channel>.json:
//   { "format": 3, "manifest": "<the manifest's JSON, as signed>", "signature": "<base64>" }
// Manifest and signature arrive in one response, so a cache cannot pair a
// new manifest with an old signature. The manifest has every field of a
// format-2 channel manifest (src/update/release.js), with "format": 3 (so a
// copy that reads only format 2 never takes it for one), and adds
//   "assets": { "tag": "<release tag>",
//               "files": { "<the file's format-2 path>": "<asset>" | "<tag>/<asset>" } }
// naming, for the source archive and every dependencies archive, the GitHub
// Release asset that holds it: in `tag`'s release, or in another release
// (the dependencies archive is uploaded once per lockfile, under deps-<...>).
//
// Asset addresses are RELEASE_ASSET_URL + <tag>/<asset>. The manifest gives
// only the tag and the asset's name, each one path segment of safe
// characters, so even a validly signed manifest cannot send a copy to
// another host. Every file is still checked against the manifest's size and
// SHA-256, whatever host served it. WINGMAN_UPDATE_URL moves every address
// (updateSources, below).
//
// The builder (releaseManifest, signedEnvelope) sits beside the parser so the
// release workflow writes exactly what copies read.
import { signRelease, verifyRelease, MAX_SIGNATURE_CHARS } from "./signing.js";
import { checkedManifest, manifestJson, MAX_CHANNEL_MANIFEST_BYTES } from "./release.js";

export const ENVELOPE_FORMAT = 3;
export const RELEASE_REPOSITORY = "cobysmckinney/EDITH";
// Where the files of every release are downloaded from: fixed here, never
// taken from a manifest.
export const RELEASE_ASSET_URL = `https://github.com/${RELEASE_REPOSITORY}/releases/download/`;
// The folder of the envelopes (<channel>.json) on the website.
export const DEFAULT_RELEASES_URL = "https://agent.ascii.computer/releases/";
// The format-2 release tree, which 6.4 and earlier read and 27.x falls back to.
export const DEFAULT_CONTENT_URL = "https://agent.ascii.computer/content/";
// The manifest is a JSON string inside the envelope: escaping can double it.
export const MAX_ENVELOPE_BYTES = 2 * MAX_CHANNEL_MANIFEST_BYTES + 4096;
const MAX_ASSET_ENTRIES = 1000;

// One path segment: letters, digits, ".", "_" and "-", never "..".
const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const segment = (pattern, text) => typeof text === "string" && pattern.test(text) && !text.includes("..");
export const validTag = (tag) => segment(TAG, tag);
export const validAssetName = (name) => segment(ASSET, name);

// Where a copy reads releases, from the format-2 base it was given
// (updateBaseUrl: WINGMAN_UPDATE_URL, or the default):
//   releases  the folder of the envelopes
//   assets    the prefix of release asset addresses (<tag>/<asset> follows)
//   content   the format-2 tree, the fallback
// The default base gives the website and GitHub Releases. Any other base (a
// mirror, a test or a local check of a candidate release) serves both
// layouts itself: envelopes under releases/ and assets under
// releases/download/<tag>/<asset>, beside the format-2 tree.
export function updateSources(baseUrl = DEFAULT_CONTENT_URL) {
  const content = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  if (content === DEFAULT_CONTENT_URL) return { releases: DEFAULT_RELEASES_URL, assets: RELEASE_ASSET_URL, content };
  return { releases: `${content}releases/`, assets: `${content}releases/download/`, content };
}

// The address of one asset. Throws when the tag or the name is not a single
// safe path segment, or the address would leave the prefix.
export function assetUrl(tag, name, prefix = RELEASE_ASSET_URL) {
  if (!validTag(tag) || !validAssetName(name)) throw new Error("The release manifest names a file outside Wingman's releases.");
  const url = new URL(`${tag}/${name}`, prefix);
  if (!url.href.startsWith(prefix) || url.search || url.hash) throw new Error("The release manifest names a file outside Wingman's releases.");
  return url.href;
}

// { tag, name } of an assets.files value: "<asset>" in the release's own
// tag, or "<tag>/<asset>" in another release.
export function assetReference(value, tag) {
  if (typeof value !== "string") return null;
  const parts = value.split("/");
  if (parts.length === 1) return validAssetName(parts[0]) ? { tag, name: parts[0] } : null;
  if (parts.length === 2 && validTag(parts[0]) && validAssetName(parts[1])) return { tag: parts[0], name: parts[1] };
  return null;
}

function checkedAssets(assets) {
  const files = assets?.files;
  const valid = assets && typeof assets === "object" && validTag(assets.tag) && files && typeof files === "object" && !Array.isArray(files) &&
    Object.keys(files).length <= MAX_ASSET_ENTRIES;
  if (!valid) throw new Error("The release manifest is missing fields or has invalid values.");
  return assets;
}

// The address of the file a format-2 path names, from assets.
function addressOf(path, assets, prefix) {
  const reference = Object.hasOwn(assets.files, path) ? assetReference(assets.files[path], assets.tag) : null;
  if (!reference) throw new Error("The release manifest names a file outside Wingman's releases.");
  return assetUrl(reference.tag, reference.name, prefix);
}

// A format-3 manifest (its bytes, after the signature was checked), parsed
// as a format-2 one plus `assets` and a `url` on the source archive and on
// every dependencies archive. assetBase: the prefix (updateSources().assets).
export function parseReleaseManifest(bytes, channel, { assetBase = RELEASE_ASSET_URL } = {}) {
  const raw = manifestJson(bytes);
  const manifest = checkedManifest(raw, channel, ENVELOPE_FORMAT);
  // Copies download a format-3 release as its source archive, never file by file.
  if (!manifest.source) throw new Error("The release manifest is missing fields or has invalid values.");
  const assets = checkedAssets(raw.assets);
  manifest.source.url = addressOf(manifest.source.file, assets, assetBase);
  for (const build of Object.values(manifest.modules?.builds ?? {})) build.url = addressOf(build.file, assets, assetBase);
  manifest.assets = { tag: assets.tag };
  return manifest;
}

// { manifest: Buffer, signature } of an envelope's bytes. Throws when it is
// not one.
export function parseEnvelope(bytes) {
  const invalid = () => new Error("The release information on the update server is not valid.");
  if (bytes.length > MAX_ENVELOPE_BYTES) throw invalid();
  let envelope;
  try { envelope = JSON.parse(bytes.toString("utf8")); } catch { throw invalid(); }
  if (!envelope || envelope.format !== ENVELOPE_FORMAT || typeof envelope.manifest !== "string" || typeof envelope.signature !== "string" ||
    envelope.signature.length > MAX_SIGNATURE_CHARS) throw invalid();
  const manifest = Buffer.from(envelope.manifest, "utf8");
  if (manifest.length > MAX_CHANNEL_MANIFEST_BYTES) throw invalid();
  return { manifest, signature: envelope.signature };
}

// The release an envelope carries, when its signature verifies; throws
// otherwise (error.unsigned when the signature does not).
export function readEnvelope(bytes, channel, { publicKeys, assetBase } = {}) {
  const { manifest, signature } = parseEnvelope(bytes);
  if (!verifyRelease(manifest, signature, publicKeys)) {
    throw Object.assign(new Error("The release on the update server is not signed by the Wingman release key, so it was not used. " +
      "Ask whoever publishes Wingman to republish it."), { unsigned: true });
  }
  return parseReleaseManifest(manifest, channel, { assetBase });
}

// --- Writing (the release workflow) ----------------------------------------

// The format-3 manifest object for a format-2 one (the object the release
// build writes), with the assets that hold its files. files: { format-2
// path: "<asset>" | "<tag>/<asset>" }; it must name the source archive and
// every dependencies archive. Checked with the same parser copies use.
export function releaseManifest(formatTwo, { tag, files }) {
  const manifest = { ...formatTwo, format: ENVELOPE_FORMAT, assets: { tag, files: { ...files } } };
  parseReleaseManifest(Buffer.from(JSON.stringify(manifest)), manifest.channel);
  return manifest;
}

// The envelope's text for manifest JSON text and its signature.
export function envelopeText(manifestText, signature) {
  return `${JSON.stringify({ format: ENVELOPE_FORMAT, manifest: manifestText, signature })}\n`;
}

// Signs a format-3 manifest object and returns the envelope's text, checked
// against publicKeys when given (the release keys, before it leaves the job).
export function signedEnvelope(manifest, privateKeyPem, { publicKeys } = {}) {
  const text = JSON.stringify(manifest);
  const signature = signRelease(Buffer.from(text, "utf8"), privateKeyPem);
  const envelope = envelopeText(text, signature);
  if (publicKeys) readEnvelope(Buffer.from(envelope), manifest.channel, { publicKeys });
  return envelope;
}
