// ZCode Protocol client: NDJSON over the `zcode app-server --stdio` transport.
//
// Wire format (zai-org/ZCode, packages/shared/src/zcode-protocol/index.ts):
//   request       {"id": <number|string>, "method": "...", "params": {...}}
//   response      {"id": <same id>, "result": ...}
//                 {"id": <same id>, "error": {"code": <number>, "message": "...", "data": ...}}
//   notification  {"method": "...", "params": {...}}            (no id — fire and forget)
// Frames are separated by LF only; a single frame may be split across several reads.
//
// The agent also sends requests *to its host* ("reverse requests", string ids such as
// "server-1"). This client plays the host, so every reverse request has to be answered —
// `session/create` fails with -32022 if `session/requestRuntimePreferences` stays unanswered.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";

/** Error with a machine-readable `kind` and, for protocol errors, the agent's error `code`. */
export class BridgeError extends Error {
  constructor(message, { kind = "bridge", code, data } = {}) {
    super(message);
    this.name = "BridgeError";
    this.kind = kind;
    this.code = code;
    this.data = data;
  }
}

/** Splits a character stream into LF-delimited lines, keeping frames intact across chunks. */
export class LineSplitter {
  #buffer = "";
  #lines = 0;

  constructor(onLine) {
    this.onLine = onLine;
  }

  get lineCount() {
    return this.#lines;
  }

  push(chunk) {
    this.#buffer += chunk;
    let index;
    while ((index = this.#buffer.indexOf("\n")) >= 0) {
      const line = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 1);
      if (line) this.#emit(line);
    }
  }

  /** Emits whatever is left after the stream ended (a final frame without trailing LF). */
  flush() {
    const rest = this.#buffer;
    this.#buffer = "";
    if (rest) this.#emit(rest);
  }

  #emit(line) {
    // Readers may tolerate CRLF, but must not trim or rewrite anything inside the frame.
    const frame = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!frame) return;
    this.#lines += 1;
    this.onLine(frame);
  }
}

/** Reverse-request method names this host implements (see src/host.js and src/account.js). */
export const HOST_REQUEST = {
  runtimePreferences: "session/requestRuntimePreferences",
  replyLanguage: "session/readReplyLanguage",
  permission: "interaction/requestPermission",
  userInput: "interaction/requestUserInput",
  providerRuntimeHeaders: "interaction/requestProviderRuntimeHeaders",
};

const STDERR_TAIL_LINES = 40;

export class ZCodeClient extends EventEmitter {
  #nextId = 1;
  #pending = new Map();
  #splitter;
  #exit = null;
  #stderrLines = [];
  #exitInfo = null;
  /** close() was called: the agent may still be shutting down, but it is no longer listening. */
  #closing = false;
  #stdoutEnded = false;
  #finalizeTimer = null;
  #drainDeadlinePassed = false;

  constructor({
    command,
    args,
    cwd,
    env,
    requestTimeoutMs = 120_000,
    handlers = {},
    onMessage,
    onStderrLine,
  }) {
    super();
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.requestTimeoutMs = requestTimeoutMs;
    this.handlers = handlers;
    this.onMessage = onMessage;
    this.onStderrLine = onStderrLine;
    /** Last `startup/storageState` notification, for diagnostics. */
    this.storageState = null;
    this.child = null;
    this.#splitter = new LineSplitter((line) => this.#onLine(line));
  }

  get pid() {
    return this.child?.pid ?? null;
  }

  get closed() {
    return this.#exit !== null;
  }

  /** Last lines the agent wrote to stderr (startup errors land here). */
  get stderrTail() {
    return this.#stderrLines.join("\n");
  }

  start() {
    if (this.child) return this;
    this.#exit = null;
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.#splitter.push(chunk));
    child.stdout.on("end", () => {
      this.#stdoutEnded = true;
      this.#splitter.flush();
      this.#finalizeWhenDrained();
    });

    // stderr is diagnostics only; the protocol never travels there.
    let stderrBuffer = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrBuffer += chunk;
      let index;
      while ((index = stderrBuffer.indexOf("\n")) >= 0) {
        this.#pushStderrLine(stderrBuffer.slice(0, index));
        stderrBuffer = stderrBuffer.slice(index + 1);
      }
    });
    child.stderr.on("end", () => {
      if (stderrBuffer) this.#pushStderrLine(stderrBuffer);
    });

    child.on("error", (error) => {
      this.#finish(
        new BridgeError(`Cannot start the ZCode agent (${this.command}): ${error.message}`, {
          kind: "spawn",
        }),
      );
    });
    child.on("exit", (code, signal) => {
      this.#exitInfo = { code, signal };
      this.#finalizeWhenDrained();
    });
    return this;
  }

  #pushStderrLine(line) {
    this.#stderrLines.push(line);
    if (this.#stderrLines.length > STDERR_TAIL_LINES) this.#stderrLines.shift();
    this.onStderrLine?.(line);
  }

  /** Sends a request and resolves with `result`. Rejects with BridgeError on error/timeout/exit. */
  request(method, params, { timeoutMs = this.requestTimeoutMs } = {}) {
    if (this.#exit) {
      return Promise.reject(
        BridgeError.fromExit(this.#exit, `ZCode agent is not running; cannot send ${method}`),
      );
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.#pending.delete(id);
              reject(
                new BridgeError(`ZCode agent did not answer "${method}" within ${timeoutMs} ms`, {
                  kind: "timeout",
                }),
              );
            }, timeoutMs)
          : null;
      this.#pending.set(id, { method, resolve, reject, timer });
      try {
        this.#write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new BridgeError(`Cannot send "${method}": ${error.message}`, { kind: "write" }));
      }
    });
  }

  notify(method, params) {
    this.#write({ method, params });
  }

  respond(id, result) {
    this.#write({ id, result });
  }

  respondError(id, code, message, data) {
    this.#write({ id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  }

  #write(message) {
    if (!this.child || this.#exit) {
      throw new Error("agent process is not running");
    }
    this.onMessage?.("out", message);
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.emit("protocolError", new BridgeError(`Non-JSON frame from the ZCode agent: ${line.slice(0, 200)}`, { kind: "protocol" }));
      return;
    }
    this.onMessage?.("in", message);
    if (message.id !== undefined && message.id !== null && (message.result !== undefined || message.error !== undefined)) {
      this.#onResponse(message);
      return;
    }
    if (message.method === undefined) return;
    if (message.id !== undefined && message.id !== null) {
      this.emit("reverseRequest", message);
      this.#dispatchReverseRequest(message);
      return;
    }
    if (message.method === "startup/storageState") this.storageState = message.params ?? null;
    this.emit("notification", message.method, message.params);
  }

  #onResponse(message) {
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(
        new BridgeError(message.error.message || "ZCode agent returned an error", {
          kind: "protocol",
          code: message.error.code,
          data: message.error.data,
        }),
      );
    } else {
      pending.resolve(message.result);
    }
  }

  #dispatchReverseRequest(message) {
    void (async () => {
      let result;
      try {
        const handler = this.handlers[message.method];
        if (!handler) {
          throw new BridgeError(`zcode-bridge does not implement host request "${message.method}"`, {
            code: -32601,
          });
        }
        result = await handler(message.params ?? {}, message);
        if (result === undefined) {
          throw new BridgeError(`No answer available for host request "${message.method}"`, {
            code: -32601,
          });
        }
      } catch (error) {
        this.#answer(() =>
          this.respondError(
            message.id,
            error.code ?? -32603,
            error.message,
            error.data,
          ),
        );
        return;
      }
      this.#answer(() => this.respond(message.id, result));
    })();
  }

  /**
   * Writes the answer to a reverse request, unless there is nobody left to read it. A handler can
   * wait as long as it likes — a hook that asks a person, or the Keychain question that a request
   * for the personal account's credential waits up to two minutes for — and the agent may be gone
   * or going by the time it returns: stopped, timed out, crashed, or simply finished with the run
   * closing it. Writing to it throws then, and that throw used to escape as an unhandled
   * rejection, which ends the process after the result was reported (verify-lifecycle, F3).
   * An agent that is neither exited nor closing has to take the answer: a write that fails then
   * is a fault, and is left to be heard of.
   */
  #answer(write) {
    try {
      write();
    } catch (error) {
      if (!this.#exit && !this.#closing) throw error;
    }
  }

  // The 'exit' event can fire before the last stdout frames are read, so pending requests
  // are only failed once stdout has drained — or 2s after exit if something inherited the
  // pipe and keeps it open.
  #finalizeWhenDrained() {
    if (this.#exit || !this.#exitInfo) return;
    if (this.#stdoutEnded || this.#drainDeadlinePassed) {
      clearTimeout(this.#finalizeTimer);
      this.#finish({ ...this.#exitInfo, stderrTail: this.stderrTail, storageState: this.storageState });
      return;
    }
    if (!this.#finalizeTimer) {
      this.#finalizeTimer = setTimeout(() => {
        this.#drainDeadlinePassed = true;
        this.#finalizeWhenDrained();
      }, 2_000);
      this.#finalizeTimer.unref?.();
    }
  }

  #finish(exit) {
    if (this.#exit) return;
    this.#exit = exit;
    this.#splitter.flush();
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(
        BridgeError.fromExit(exit, `ZCode agent exited before answering "${pending.method}"`),
      );
    }
    this.#pending.clear();
    this.emit("exit", exit);
  }

  /** Last lines the agent wrote to stderr, for error reports. */
  describeExit() {
    const exit = this.#exit;
    if (!exit) return "still running";
    if (exit instanceof BridgeError) return exit.message;
    const why = exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`;
    return `exit ${why}${exit.stderrTail ? `\n--- agent stderr ---\n${exit.stderrTail}` : ""}`;
  }

  /** Ends stdin and waits for a clean exit; escalates to SIGTERM/SIGKILL if the agent lingers. */
  async close({ timeoutMs = 10_000 } = {}) {
    const child = this.child;
    if (!child || this.#exit) return;
    // From here on nothing is read from stdin any more, so an answer has nobody to go to (#answer).
    this.#closing = true;
    if (!child.stdin.destroyed) child.stdin.end();
    if (await this.#waitForExit(timeoutMs)) return;
    child.kill("SIGTERM");
    if (await this.#waitForExit(3_000)) return;
    child.kill("SIGKILL");
  }

  /** Resolves true once the child has exited, false after `timeoutMs`. Leaves no timer behind. */
  #waitForExit(timeoutMs) {
    const child = this.child;
    return new Promise((resolve) => {
      if (this.#exit || child.exitCode !== null || child.signalCode !== null) {
        resolve(true);
        return;
      }
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        child.off("exit", onExit);
        resolve(false);
      }, timeoutMs);
      child.once("exit", onExit);
    });
  }
}

/** Builds the error thrown for pending requests when the agent process goes away. */
BridgeError.fromExit = function fromExit(exit, message) {
  if (exit instanceof BridgeError) return exit;
  const detail = exit.stderrTail ? `\n--- agent stderr ---\n${exit.stderrTail}` : "";
  const why =
    exit.signal !== undefined && exit.signal !== null
      ? `was terminated by ${exit.signal}`
      : exit.code === undefined || exit.code === null
        ? "closed unexpectedly"
        : `exited with code ${exit.code}`;
  return new BridgeError(`${message} (agent ${why}).${detail}`, { kind: "agent-exit" });
};
