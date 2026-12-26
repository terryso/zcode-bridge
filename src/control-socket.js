// One private, local endpoint per interactive run. Never spool control input to a file.
// The run registry may have a very long path (notably on macOS). A Unix socket name
// must fit sockaddr_un, so use a short private directory in the sticky temp directory.
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { BridgeError } from "./protocol.js";
import { isRunId } from "./runs.js";

const FRAME_BYTES = 64 * 1024;
const DEADLINE_MS = 8000;
const unavailable = () => new BridgeError("Control channel unavailable or closed. Check status before retrying. Delivery may be unknown.", { kind: "control-unavailable" });

function directory(runId) {
  if (!isRunId(runId) || !process.getuid || !(statSync("/tmp").mode & 0o1000)) throw unavailable();
  return `/tmp/zcode-bridge-${process.getuid()}-${runId}`;
}

function privateEndpoint(dir) {
  const owner = (s) => s.uid === process.getuid() && !(s.mode & 0o077);
  const folder = lstatSync(dir);
  if (!folder.isDirectory() || !owner(folder)) throw unavailable();
  const socket = lstatSync(`${dir}/ipc`);
  if (!socket.isSocket() || !owner(socket)) throw unavailable();
  return socket;
}

// Only called for a known dead owner. Never recurse into a directory or follow a symlink.
export function cleanLostControl(runId) {
  try {
    const dir = directory(runId);
    privateEndpoint(dir);
    unlinkSync(`${dir}/ipc`);
    rmdirSync(dir);
  } catch { /* Already removed, or not ours. */ }
}

// One bounded line per connection. Both the absolute deadline and the size bound
// apply even to a peer that sends one byte at a time.
function receive(socket, accept, fail) {
  let line = "";
  let done = false;
  const timer = setTimeout(() => socket.destroy(), DEADLINE_MS);
  socket.on("error", () => socket.destroy());
  socket.on("close", () => {
    clearTimeout(timer);
    if (!done) fail?.();
  });
  socket.setEncoding("utf8");
  socket.on("data", (part) => {
    if (done) return;
    line += part;
    if (Buffer.byteLength(line) > FRAME_BYTES) return socket.destroy();
    const index = line.indexOf("\n");
    if (index < 0) return;
    let frame;
    try {
      if (index !== line.length - 1) return socket.destroy();
      frame = JSON.parse(line);
    } catch {
      return socket.destroy();
    }
    done = true;
    accept(frame);
    line = "";
  });
}

export async function listenControl(runId, handle) {
  const dir = directory(runId);
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    receive(socket, async (frame) => {
      const { opId } = frame ?? {};
      if (frame?.runId !== runId || typeof opId !== "string" || !/^[a-f0-9-]{36}$/.test(opId)) return socket.destroy();
      let result;
      try {
        result = await handle(frame);
      } catch {
        result = { ok: false, reason: "control-failed" };
      }
      if (!socket.destroyed) socket.end(JSON.stringify({ ...result, opId, runId }) + "\n");
    });
  });
  server.maxConnections = 32;
  // Exclusive mkdir. Never unlink a pre-existing path to make listen succeed.
  mkdirSync(dir, { mode: 0o700 });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(`${dir}/ipc`, resolve);
    });
    chmodSync(`${dir}/ipc`, 0o600);
    privateEndpoint(dir);
  } catch (error) {
    server.close();
    try { rmdirSync(dir); } catch { /* Leave foreign files alone. */ }
    throw error;
  }
  return async () => {
    // An acknowledgement may still be flushing when the agent ends the turn.
    const drain = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
    }, 500);
    await new Promise((resolve) => server.close(resolve));
    clearTimeout(drain);
    try { rmdirSync(dir); } catch { /* Never recurse. */ }
  };
}

export function sendControl(request) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(unavailable());
    try {
      const { runId } = request;
      const dir = directory(runId);
      const endpoint = privateEndpoint(dir);
      const opId = randomUUID();
      const socket = createConnection(`${dir}/ipc`, () => {
        try {
          // A directory can disappear between checking it and connecting. Verify
          // again before releasing any text to the connected endpoint.
          const current = privateEndpoint(dir);
          if (endpoint.ino !== current.ino || endpoint.dev !== current.dev) return socket.destroy();
          socket.write(JSON.stringify({ ...request, opId, deadline: Date.now() + DEADLINE_MS }) + "\n");
        } catch {
          socket.destroy();
        }
      });
      receive(socket, (reply) => {
        socket.destroy();
        if (reply?.runId !== runId || reply.opId !== opId) return fail();
        resolve(reply);
      }, fail);
    } catch {
      fail();
    }
  });
}
