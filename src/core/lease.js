// Leases: a name that one process at a time holds, for as long as it lives.
//
//   const lease = await acquireLease(name, { dir, role });   // or null: held
//   await leaseHolder(name, { dir })   { pid, started, role, commit } or null
//   lease.touch()                      keeps a socket fresh (the holder's beat)
//   await lease.release()
//   await processToken()               this process's own lease, p-<pid>-<random>
//
// Held means connectable. The holder listens on a named pipe (Windows) or a
// unix socket (macOS, Linux) and answers each connection with who it is.
// When its process ends, however it ends, the operating system closes the
// pipe or socket, so killing the holder frees the lease at once, and a PID
// another program gets later never keeps it alive: nothing is decided by
// PID.
//
// Where a lease lives:
//   Windows   \\.\pipe\wingman-lease-<hash>-<name>; the hash is of the user
//             and the data folder, so two users (or two data folders) never
//             share a name.
//   elsewhere <data folder>/run/<name>.sock, in a folder only the user can
//             open. A path too long for a socket goes to a folder of the
//             user's own in the temporary folder.
//
// Open points (#779, B4 D3):
// (a) Pipe names are one namespace for the whole computer. Another local
//     user can create a pipe with a lease's name first: that blocks the
//     lease (it reads as held) but cannot act as its holder. Nothing that
//     user's pipe answers is trusted for more than a description.
// (b) A unix socket file outlives a process that crashed, so its existence
//     says nothing. Every contender binds only while it holds a marker that
//     one contender at a time creates (<socket>.reclaim): a socket that is
//     bound but not yet listening also refuses connections, so without the
//     marker a contender could take it for a crashed holder's and remove it.
//     Under the marker a refused socket is stale, and is removed.
// (c) Connecting is asynchronous, store locks (src/store-file.js) are
//     synchronous. Callers that must answer synchronously (schedulerStatus,
//     runningDaemon) keep reading the lock file's PID and beat.
// (d) A holder whose process lives but whose event loop is stuck keeps its
//     lease: held means connectable. 27.1 does not take it over (#871).
import { createServer, connect } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DATA_DIR } from "../data-dir.js";
import { PROCESS_STARTED_AT } from "../process-owner.js";

const LEASE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
// Longest unix socket path every platform takes (macOS: 104 bytes with the terminator).
const MAX_SOCKET_PATH = 100;
// How long a holder has to answer who it is. A holder that accepts the
// connection but does not answer (its event loop is busy) is still held.
const ANSWER_WAIT_MS = 2_000;
// A stale-socket marker older than this was left by a contender that died
// in the middle of a removal, which takes milliseconds.
const MARKER_MAX_AGE_MS = 60_000;

const hash = (text) => createHash("sha256").update(text).digest("hex");

function currentUser() {
  try { return userInfo().username; } catch { return process.env.USERNAME ?? process.env.USER ?? ""; }
}

function checkName(name) {
  if (typeof name !== "string" || !LEASE_NAME.test(name)) throw new TypeError(`Invalid lease name: ${String(name).slice(0, 80)}`);
}

// A folder only this user can open, for sockets whose usual path is too long.
function privateTempFolder() {
  const folder = join(tmpdir(), `wingman-${process.getuid?.() ?? hash(currentUser()).slice(0, 12)}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const info = lstatSync(folder);
  const ownUid = process.getuid?.();
  if (!info.isDirectory() || (ownUid !== undefined && info.uid !== ownUid) || (info.mode & 0o077) !== 0) {
    throw Object.assign(new Error("The temporary folder for leases is not this user's own."), { code: "ELEASEFOLDER" });
  }
  return folder;
}

// Where the lease `name` lives. dir: the data folder it belongs to; user:
// whose it is (the signed-in user's name; tests pass two).
export function leaseAddress(name, { dir = DATA_DIR, user = currentUser(), platform = process.platform } = {}) {
  checkName(name);
  const folder = resolve(dir);
  if (platform === "win32") {
    const scope = hash(`${user}\0${folder.toLowerCase()}`).slice(0, 16);
    return `\\\\.\\pipe\\wingman-lease-${scope}-${name}`;
  }
  const socket = join(folder, "run", `${name}.sock`);
  if (Buffer.byteLength(socket) <= MAX_SOCKET_PATH) return socket;
  return join(privateTempFolder(), `${hash(socket).slice(0, 24)}.sock`);
}

function holderAnswer(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return {
    pid: Number.isSafeInteger(value.pid) ? value.pid : null,
    started: typeof value.started === "string" ? value.started.slice(0, 40) : null,
    role: typeof value.role === "string" ? value.role.slice(0, 40) : null,
    commit: typeof value.commit === "string" ? value.commit.slice(0, 64) : null,
  };
}

// Connects to the lease: { held: true, holder } when something listens there,
// { held: false, code } when nothing does (ENOENT: no socket; ECONNREFUSED:
// a socket nobody listens on).
function probe(address, waitMs = ANSWER_WAIT_MS) {
  return new Promise((done) => {
    let text = "";
    let connected = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      done(result);
    };
    const answered = () => {
      let holder = {};
      try { holder = holderAnswer(JSON.parse(text.split("\n")[0])); } catch {}
      finish({ held: true, holder });
    };
    const socket = connect(address);
    // Not connected in time: whatever is there is not known to be gone.
    const timer = setTimeout(() => finish({ held: true, holder: {} }), waitMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => { connected = true; });
    socket.on("data", (chunk) => { text += chunk; if (text.includes("\n") || text.length > 4096) answered(); });
    socket.on("end", answered);
    socket.on("error", (error) => finish(connected ? { held: true, holder: {} } : { held: false, code: error.code }));
  });
}

// Listens at address: the server, or the error code when the address is taken.
function listen(address, answer) {
  return new Promise((done, fail) => {
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.end(answer);
    });
    server.once("error", (error) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") done(error.code);
      else fail(error);
    });
    server.listen({ path: address, exclusive: true }, () => {
      server.removeAllListeners("error");
      server.on("error", () => {});
      server.unref();
      done(server);
    });
  });
}

// Takes a unix socket lease. Contenders take turns through a marker that
// one at a time creates; one that finds it taken has lost to the one
// holding it. Under the marker no other contender is between binding and
// listening, so a socket that refuses connections was left by a holder that
// crashed: it is removed and the lease taken.
async function listenOnSocket(address, answer) {
  const marker = `${address}.reclaim`;
  try { if (Date.now() - statSync(marker).mtimeMs > MARKER_MAX_AGE_MS) rmSync(marker, { force: true }); } catch {}
  try { writeFileSync(marker, String(process.pid), { mode: 0o600, flag: "wx" }); } catch { return null; }
  try {
    const server = await listen(address, answer);
    if (server !== "EADDRINUSE") return server;
    const found = await probe(address);
    if (found.held || (found.code !== "ECONNREFUSED" && found.code !== "ENOENT")) return null;
    rmSync(address, { force: true });
    return await listen(address, answer);
  } finally { rmSync(marker, { force: true }); }
}

function leaseOf(name, address, server, platform) {
  let released = null;
  return {
    name,
    address,
    // Names this holding in files other processes read (a lock's `lease`).
    tag: hash(address).slice(0, 24),
    // A socket file is touched so cleaners of the temporary folder leave it.
    touch() {
      if (platform === "win32" || released) return;
      try { const now = new Date(); utimesSync(address, now, now); } catch {}
    },
    release() {
      released ??= new Promise((done) => server.close(() => done()));
      return released;
    },
    get released() { return released !== null; },
  };
}

// Takes the lease `name`: resolves the lease, or null when another process
// (or this one) holds it. role and commit go into the answer the holder gives.
export async function acquireLease(name, { dir = DATA_DIR, user, role = null, commit = null, platform = process.platform } = {}) {
  const address = leaseAddress(name, { dir, ...(user === undefined ? {} : { user }), platform });
  const answer = `${JSON.stringify({ pid: process.pid, started: new Date(PROCESS_STARTED_AT).toISOString(), role, commit })}\n`;
  if (platform !== "win32") mkdirSync(dirname(address), { recursive: true, mode: 0o700 });
  const server = platform === "win32" ? await listen(address, answer) : await listenOnSocket(address, answer);
  if (!server || typeof server === "string") return null;
  return leaseOf(name, address, server, platform);
}

// Who holds the lease `name`: what its holder answered ({} when it did not
// answer in time), or null when nobody holds it.
export async function leaseHolder(name, { dir = DATA_DIR, user, platform = process.platform, waitMs = ANSWER_WAIT_MS } = {}) {
  const result = await probe(leaseAddress(name, { dir, ...(user === undefined ? {} : { user }), platform }), waitMs);
  return result.held ? result.holder : null;
}

// This process's token: a lease named after it that ends with it. Taken
// the first time it is asked for.
let token = null;
export function processToken(options = {}) {
  token ??= acquireLease(`p-${process.pid}-${randomBytes(6).toString("hex")}`, { role: "process", ...options }).then((lease) => {
    if (!lease) throw new Error("This process's token is already taken.");
    return lease;
  }, (error) => { token = null; throw error; });
  return token;
}
