// A minimal anonymous FTP download client (RETR in binary, passive mode),
// enough to fetch release files from the update server. Node has no FTP
// client and the server needs nothing more. Plain FTP is neither encrypted
// nor authenticated: callers must verify what they download (see signing.js).
import net from "node:net";

export const FTP_TIMEOUT_MS = 30_000;

// Reads FTP control replies ("220 text", or a "220-" ... "220 " block).
function createReplyReader(socket) {
  let buffer = "", block = null, failure = null;
  const replies = [], waiters = [];
  const deliver = (reply) => (waiters.length ? waiters.shift().resolve(reply) : replies.push(reply));
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > 64_000) return fail(new Error("The update server sent an oversized reply."));
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      if (block) {
        if (line.startsWith(`${block.code} `)) { deliver({ code: Number(block.code), text: [...block.lines, line.slice(4)].join("\n") }); block = null; }
        else block.lines.push(line);
        continue;
      }
      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!match) continue;
      if (match[2] === "-") block = { code: match[1], lines: [match[3]] };
      else deliver({ code: Number(match[1]), text: match[3] });
    }
  });
  function fail(error) {
    if (failure) return;
    failure = error;
    for (const waiter of waiters.splice(0)) waiter.reject(error);
  }
  return {
    next() {
      if (replies.length) return Promise.resolve(replies.shift());
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
    fail,
  };
}

const UNREACHABLE = {
  ECONNREFUSED: "it refused the connection (the server may be down)",
  ENOTFOUND: "its name could not be resolved (check the network or DNS)",
  EAI_AGAIN: "its name could not be resolved (check the network or DNS)",
  ETIMEDOUT: "the connection timed out (a firewall may block FTP)",
  ECONNRESET: "the connection was reset",
  EHOSTUNREACH: "it is unreachable from this network",
  ENETUNREACH: "this computer has no route to it",
};

function connect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error(`The update server did not answer within ${Math.round(timeoutMs / 1000)} seconds.`)));
    const fail = (error) => reject(UNREACHABLE[error.code]
      ? Object.assign(new Error(`Could not reach the update server ${host}: ${UNREACHABLE[error.code]}. Try again later.`), { code: error.code })
      : error);
    socket.once("connect", () => { socket.off("error", fail); resolve(socket); });
    socket.once("error", fail);
  });
}

async function expect(reader, socket, command, accepted) {
  if (command) socket.write(`${command}\r\n`);
  const reply = await reader.next();
  if (!accepted.includes(reply.code)) {
    const shown = command?.startsWith("PASS") ? "PASS" : command;
    throw Object.assign(new Error(`The update server refused ${shown ?? "the connection"}: ${reply.code} ${reply.text}`), { ftpCode: reply.code });
  }
  return reply;
}

// The data port from an EPSV (229) or PASV (227) reply. The control host is
// always used: a PASV address can name a private or unrelated host.
export function passivePort(reply) {
  if (reply.code === 229) {
    const match = /\(([^\d])\1\1(\d+)\1\)/.exec(reply.text);
    if (match) return Number(match[2]);
  }
  if (reply.code === 227) {
    const match = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(reply.text);
    if (match) return Number(match[5]) * 256 + Number(match[6]);
  }
  throw new Error(`The update server sent an unusable passive-mode reply: ${reply.code} ${reply.text}`);
}

async function openPassive(reader, control) {
  control.write("EPSV\r\n");
  const extended = await reader.next();
  if (extended.code === 229) return passivePort(extended);
  return passivePort(await expect(reader, control, "PASV", [227]));
}

// Streams one file to onChunk(buffer). Rejects beyond maxBytes, on a timeout
// or on cancellation. Returns the number of bytes received.
export async function ftpRetrieve(url, onChunk, { maxBytes = Infinity, timeoutMs = FTP_TIMEOUT_MS, signal } = {}) {
  const target = new URL(url);
  if (target.protocol !== "ftp:") throw new Error("Update addresses must start with ftp://.");
  const host = target.hostname;
  const control = await connect(host, Number(target.port || 21), timeoutMs);
  const reader = createReplyReader(control);
  let data = null;
  const abort = () => { const reason = signal.reason ?? new Error("Cancelled."); reader.fail(reason); control.destroy(); data?.destroy(reason); };
  signal?.addEventListener("abort", abort, { once: true });
  control.on("error", (error) => reader.fail(error));
  control.on("close", () => reader.fail(new Error("The update server closed the connection.")));
  try {
    signal?.throwIfAborted();
    await expect(reader, control, null, [220]);
    const login = await expect(reader, control, "USER anonymous", [230, 331]);
    if (login.code === 331) await expect(reader, control, "PASS anonymous@", [230]);
    await expect(reader, control, "TYPE I", [200]);
    data = await connect(host, await openPassive(reader, control), timeoutMs);
    let received = 0;
    const finished = new Promise((resolve, reject) => {
      data.on("data", (chunk) => {
        received += chunk.length;
        if (received > maxBytes) return data.destroy(new Error(`The download is larger than expected (over ${maxBytes} bytes).`));
        try { onChunk(chunk); } catch (error) { data.destroy(error); }
      });
      data.once("error", reject);
      data.once("close", (hadError) => { if (!hadError) resolve(); });
    });
    await expect(reader, control, `RETR ${decodeURIComponent(target.pathname)}`, [125, 150]);
    // The control connection says nothing while the file transfers; its idle
    // timeout would end any download longer than timeoutMs. The data
    // connection keeps its own.
    control.setTimeout(0);
    await finished;
    control.setTimeout(timeoutMs);
    await expect(reader, control, null, [226, 250]);
    control.end("QUIT\r\n");
    return received;
  } finally {
    signal?.removeEventListener("abort", abort);
    data?.destroy();
    control.destroy();
  }
}

// A small file (such as the release manifest) as a Buffer.
export async function ftpDownloadBuffer(url, options = {}) {
  const chunks = [];
  await ftpRetrieve(url, (chunk) => chunks.push(chunk), options);
  return Buffer.concat(chunks);
}
