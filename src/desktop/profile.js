// Wingman's own Electron profile (#763). Wingman starts Electron with a file
// path, so Electron never reads package.json: without this, the app is named
// "Electron" and its profile (Local Storage and the rest of the window's
// browser data) is the shared %APPDATA%\Electron (~/Library/Application
// Support/Electron, ~/.config/Electron), which any other Electron app run
// from source also uses.
//
// The desktop's main process calls adoptOwnProfile before Electron is ready
// and before the single-instance lock, so every Wingman window of this
// release uses <data folder>/desktop. Releases before 27.1 keep using the old
// profile, which is never changed: its Local Storage (the window's
// preferences) is copied once, so a fallback to 6.4 still finds its own.
// The embedded browser's profile (BROWSER_PROFILE_DIR) is separate and stays
// where it is.
import { cpSync, existsSync, lstatSync, mkdirSync, openSync, closeSync, readdirSync, readlinkSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DATA_DIR } from '../data-dir.js';

export const APP_NAME = 'Wingman';
// The profile's folder inside the data folder, so the move of the data
// folder (#765) takes it along with everything else.
export const PROFILE_FOLDER = 'desktop';
const LOCAL_STORAGE = 'Local Storage';

export const desktopProfileDir = (dataDir = DATA_DIR) => join(dataDir, PROFILE_FOLDER);

// Size and modification time of every file under folder, as one string, so
// two readings can be compared. null when it cannot be read.
function snapshot(folder) {
  const lines = [];
  const walk = (path) => {
    for (const name of readdirSync(path).sort()) {
      const child = join(path, name);
      const stats = lstatSync(child);
      if (stats.isDirectory()) walk(child);
      else lines.push(`${child}\t${stats.size}\t${stats.mtimeMs}`);
    }
  };
  try { walk(folder); return lines.join('\n'); } catch { return null; }
}

// Copies the old profile's Local Storage into the new one, once: only when
// the new one has none yet. The old folder is only read. The copy is made
// in a temporary folder and kept only if the old one did not change while
// it was copied (another process writing to it), so a half-written copy is
// never adopted. LevelDB's LOCK file is left behind: the owner of the old
// profile may hold it, and the new one gets its own.
// Returns 'copied', 'present' (nothing to do), 'none' (no old preferences)
// or 'busy' (the old one changed during the copy; nothing copied).
// afterCopy: for tests, runs between the copy and the second reading.
export function copyLocalStorageOnce(oldProfile, newProfile, { afterCopy = () => {} } = {}) {
  const target = join(newProfile, LOCAL_STORAGE);
  if (existsSync(target)) return 'present';
  const source = join(oldProfile, LOCAL_STORAGE);
  if (resolve(source) === resolve(target) || !existsSync(source)) return 'none';
  const before = snapshot(source);
  if (before === null) return 'busy';
  const staging = join(newProfile, `${LOCAL_STORAGE}.copying-${process.pid}`);
  try {
    rmSync(staging, { recursive: true, force: true });
    cpSync(source, staging, { recursive: true, filter: (path) => !/[\\/]LOCK$/.test(path) });
    afterCopy();
    if (snapshot(source) !== before) throw Object.assign(new Error('changed while copied'), { busy: true });
    renameSync(staging, target);
    return 'copied';
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    if (error.busy || ['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) return 'busy';
    throw error;
  }
}

// Whether a running process holds the Electron profile in folder, by the
// file Chromium keeps there while it does: on Windows `lockfile`, created
// for as long as the holder runs and opened without sharing writes; elsewhere
// the `SingletonLock` link, which names the holder's host and process.
export function profileHeld(folder, { platform = process.platform, isAlive = defaultAlive } = {}) {
  if (platform === 'win32') {
    const lock = join(folder, 'lockfile');
    if (!existsSync(lock)) return false;
    try { closeSync(openSync(lock, 'r+')); return false; } catch (error) { return error.code !== 'ENOENT'; }
  }
  let target;
  try { target = readlinkSync(join(folder, 'SingletonLock')); } catch { return false; }
  const pid = Number(/-(\d+)$/.exec(target)?.[1]);
  return Number.isSafeInteger(pid) && pid > 0 && isAlive(pid);
}

function defaultAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// Names the app and moves it to its own profile. app: Electron's app, before
// it is ready. otherReleaseRunning(): whether a desktop of another release
// (a 6.x finishing chats in the background) still runs from this install.
// That one holds the old profile, and the single-instance lock follows the
// profile: so while it holds it, this start keeps the old profile, and the
// lock still lets only one Wingman desktop work on the data folder.
// record(outcome): diagnostics. Returns { profile, outcome }.
export function adoptOwnProfile(app, { dataDir = DATA_DIR, otherReleaseRunning = () => false, record = () => {}, isHeld = profileHeld } = {}) {
  const oldProfile = app.getPath('userData');
  app.setName(APP_NAME);
  const profile = desktopProfileDir(dataDir);
  if (resolve(oldProfile) === resolve(profile)) return { profile, outcome: 'own' };
  let olderRunning = false;
  try { olderRunning = otherReleaseRunning() && isHeld(oldProfile); } catch { /* treated as not running */ }
  if (olderRunning) {
    record('older_release_running');
    return { profile: oldProfile, outcome: 'older_release_running' };
  }
  try { mkdirSync(profile, { recursive: true }); }
  catch (error) {
    // Without a folder Electron could not keep its data there either.
    record('unavailable', error);
    return { profile: oldProfile, outcome: 'unavailable' };
  }
  let outcome;
  try { outcome = copyLocalStorageOnce(oldProfile, profile); }
  catch (error) { outcome = 'copy_failed'; record(outcome, error); }
  if (outcome === 'copied' || outcome === 'busy') record(outcome);
  app.setPath('userData', profile);
  return { profile, outcome };
}
