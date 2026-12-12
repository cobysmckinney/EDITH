// The speech model dictation runs on: NVIDIA's Parakeet Unified English
// 0.6B, exported to int8 ONNX by sherpa-onnx. Its files are pinned by size
// and SHA-256 in parakeet-model.json and downloaded from Wingman's release
// tree (models/<id>/) only when the user asks, into ~/.edith/models/<id>.
// A file is kept only after it matched; .complete marks a verified set, so
// status checks never hash the ~650 MB of model files.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { downloadRelease, hashFile, updateBaseUrl } from "../update/updater.js";

export const MODELS_DIR = join(CONFIG_DIR, "models");
const COMPLETE_MARKER = ".complete";
const MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,79}$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_MODEL_FILE_BYTES = 2_000_000_000;

// The manifest committed beside this module, checked like any other.
export function readModelManifest(path = new URL("./parakeet-model.json", import.meta.url)) {
  return validateModelManifest(JSON.parse(readFileSync(path, "utf8")));
}

export function validateModelManifest(manifest) {
  const files = manifest?.files;
  const valid = manifest && typeof manifest === "object" && MODEL_ID.test(manifest.id ?? "")
    && typeof manifest.name === "string" && typeof manifest.license === "string"
    && Array.isArray(files) && files.length > 0 && files.length <= 16
    && files.every(entry => FILE_NAME.test(entry?.file ?? "") && SHA256.test(entry.sha256 ?? "")
      && Number.isSafeInteger(entry.size) && entry.size > 0 && entry.size <= MAX_MODEL_FILE_BYTES)
    && new Set(files.map(entry => entry.file)).size === files.length
    && ["encoder", "decoder", "joiner", "tokens"].every(role => files.some(entry => entry.file === manifest.roles?.[role]));
  if (!valid) throw new Error("The dictation model manifest is missing fields or has invalid values.");
  return manifest;
}

export const modelSize = manifest => manifest.files.reduce((total, entry) => total + entry.size, 0);
export const modelDirectory = (manifest, root = MODELS_DIR) => join(root, manifest.id);
// Where the model's files are served: beside the releases (WINGMAN_UPDATE_URL
// moves both).
export const modelBaseUrl = (manifest, env = process.env) => `${updateBaseUrl(env)}models/${manifest.id}/`;

const fileSize = path => { try { return statSync(path).size; } catch { return -1; } };

// Installed: the verified marker names this manifest and every file is
// still there at its pinned size.
export function modelInstalled(manifest, directory = modelDirectory(manifest)) {
  let marker;
  try { marker = JSON.parse(readFileSync(join(directory, COMPLETE_MARKER), "utf8")); } catch { return false; }
  return marker?.id === manifest.id && manifest.files.every(entry =>
    marker.files?.[entry.file] === entry.sha256 && fileSize(join(directory, entry.file)) === entry.size);
}

// Paths sherpa-onnx is given, by role.
export function modelPaths(manifest, directory = modelDirectory(manifest)) {
  return Object.fromEntries(Object.entries(manifest.roles).map(([role, file]) => [role, join(directory, file)]));
}

// A file left by an earlier, interrupted download is kept when it already
// matches, so a second try fetches only what is missing.
async function alreadyVerified(entry, path) {
  if (fileSize(path) !== entry.size) return false;
  const { size, sha256 } = await hashFile(path);
  if (size === entry.size && sha256 === entry.sha256) return true;
  rmSync(path, { force: true });
  return false;
}

// Downloads and verifies every file, then writes the marker. onProgress gets
// { received, total } over the whole model. Throws (leaving no unverified
// file) on a mismatch, a failed transfer or a cancel through signal.
export async function downloadModel(manifest, { directory = modelDirectory(manifest), baseUrl = modelBaseUrl(manifest),
  downloads, onProgress = () => {}, signal } = {}) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  rmSync(join(directory, COMPLETE_MARKER), { force: true });
  const total = modelSize(manifest);
  let done = 0;
  for (const entry of manifest.files) {
    signal?.throwIfAborted();
    const path = join(directory, entry.file);
    if (!await alreadyVerified(entry, path)) {
      await downloadRelease(entry, path, {
        baseUrl, retrieve: downloads.retrieve, downloadFile: downloads.downloadFile ?? null, signal,
        onProgress: ({ received }) => onProgress({ received: done + Math.min(received, entry.size), total }),
        mismatch: `The downloaded ${entry.file} did not match the size and SHA-256 Wingman expects, so it was deleted. Try again.`,
      });
    }
    done += entry.size;
    onProgress({ received: done, total });
  }
  writeFileSync(join(directory, COMPLETE_MARKER), `${JSON.stringify({ id: manifest.id,
    files: Object.fromEntries(manifest.files.map(entry => [entry.file, entry.sha256])) })}\n`);
}

export function removeModel(manifest, directory = modelDirectory(manifest)) {
  if (existsSync(directory)) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
