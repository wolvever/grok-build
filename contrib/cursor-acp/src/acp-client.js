import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  captureProcessIdentity,
  signalVerifiedProcesses,
  snapshotProcessGroupAtExit,
  snapshotProcessTree,
} from "./process-tree.js";

const STDERR_LIMIT = 64 * 1024;

export class AcpError extends Error {
  constructor(message, code, data) {
    super(message);
    this.name = "AcpError";
    this.code = code;
    this.data = data;
  }
}

export const initializeParams = () => ({
  protocolVersion: 1,
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  },
  clientInfo: {
    name: "cursor-acp-probe",
    title: "Cursor ACP Probe",
    version: "0.1.0",
  },
});

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const invalidInitialize = (detail) =>
  new AcpError(`Invalid initialize response: ${detail}`, -32603);

export const validateInitializeResponse = (value) => {
  if (!isRecord(value)) throw invalidInitialize("expected an object");
  if (value.protocolVersion !== 1) throw invalidInitialize("unsupported protocolVersion");
  if (value.agentCapabilities !== undefined && !isRecord(value.agentCapabilities)) {
    throw invalidInitialize("agentCapabilities must be an object when present");
  }
  if (value.authMethods !== undefined && !Array.isArray(value.authMethods)) {
    throw invalidInitialize("authMethods must be an array when present");
  }
  for (const method of value.authMethods ?? []) {
    if (!isRecord(method) || typeof method.id !== "string" || typeof method.name !== "string") {
      throw invalidInitialize("each auth method needs string id and name fields");
    }
  }
  if (value.agentInfo !== undefined && value.agentInfo !== null) {
    const info = value.agentInfo;
    if (!isRecord(info) || typeof info.name !== "string" || typeof info.version !== "string") {
      throw invalidInitialize("agentInfo needs string name and version fields");
    }
  }
  return value;
};

export class AcpClient extends EventEmitter {
  constructor({
    command,
    args = [],
    cwd = process.cwd(),
    env = process.env,
    requestTimeoutMs = 30_000,
    shutdownTimeoutMs = 3_000,
    onRequest,
  }) {
    super();
    this.requestTimeoutMs = requestTimeoutMs;
    this.shutdownTimeoutMs = shutdownTimeoutMs;
    this.onRequest = onRequest;
    this.pending = new Map();
    this.nextId = 0;
    this.stderrText = "";
    this.closing = false;
    this.closed = false;

    this.child = spawn(command, args, {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.rootIdentity = captureProcessIdentity(this.child.pid).then(
      (identity) => ({ identity }),
      (error) => ({ error }),
    );
    this.exitEventObserved = false;
    this.exitProcesses = new Promise((resolve) => {
      this.child.once("exit", async () => {
        this.exitEventObserved = true;
        try {
          // The exit event establishes ownership even when the slower spawn
          // identity capture is still pending or has failed.
          resolve({ processes: await snapshotProcessGroupAtExit(this.child.pid) });
        } catch (error) {
          resolve({ processes: [], error });
        }
      });
    });
    this.child.stdin.on("error", (error) => {
      this.#rejectPending(new AcpError(`Agent stdin failed: ${error.message}`, -32001));
    });
    this.child.stdout.on("error", (error) => {
      this.emit("protocolError", new AcpError(`Agent stdout failed: ${error.message}`, -32001));
    });
    this.child.stderr.on("error", (error) => {
      this.emit("protocolError", new AcpError(`Agent stderr failed: ${error.message}`, -32001));
    });
    this.child.stderr.on("data", (chunk) => {
      this.stderrText = (this.stderrText + chunk.toString()).slice(-STDERR_LIMIT);
      this.emit("stderr", chunk.toString());
    });
    this.reader = createInterface({ input: this.child.stdout });
    this.reader.on("line", (line) => this.#receive(line));
    this.reader.on("error", (error) => {
      const failure = new AcpError(`Agent reader failed: ${error.message}`, -32001);
      this.#rejectPending(failure);
      this.emit("protocolError", failure);
    });
    this.exit = new Promise((resolve) => {
      this.child.once("close", (code, signal) => {
        this.closed = true;
        this.closing = true;
        this.reader.close();
        this.#rejectPending(
          new AcpError(
            `Agent closed before responding (code=${code}, signal=${signal}).${this.#stderrSuffix()}`,
            -32001,
          ),
        );
        resolve({ code, signal });
      });
    });
    this.child.once("error", (error) => {
      this.#rejectPending(new AcpError(`Agent process failed: ${error.message}`, -32001));
    });
  }

  request(method, params, { timeoutMs = this.requestTimeoutMs } = {}) {
    if (this.closing || this.closed) {
      return Promise.reject(new AcpError("Agent connection is closed", -32001));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === 0
          ? undefined
          : setTimeout(() => {
              this.pending.delete(id);
              reject(new AcpError(`ACP request timed out: ${method}`, -32000));
            }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.#write({ jsonrpc: "2.0", id, method, params }).catch((error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  notify(method, params) {
    if (this.closing || this.closed) {
      return Promise.reject(new AcpError("Agent connection is closed", -32001));
    }
    return this.#write({ jsonrpc: "2.0", method, params });
  }

  close() {
    this.closing = true;
    if (!this.closePromise) this.closePromise = this.#close();
    return this.closePromise;
  }

  async #close() {
    const rootIdentity = await this.rootIdentity;
    if (rootIdentity.error) {
      this.emit(
        "protocolError",
        new AcpError(`Could not capture root identity: ${rootIdentity.error.message}`, -32001),
      );
    }
    let { processes, inspectionFailed } = await this.#refreshProcesses(rootIdentity);
    this.closing = true;
    if (!this.child.stdin.destroyed) this.child.stdin.end();
    if (!(await this.#waitForExit())) {
      await this.#signalOwned("SIGTERM", processes, inspectionFailed);
      await this.#waitForExit();
    }
    // A clean direct-child exit does not imply that its children exited.
    // Merge any identities retained at the exit event before the final kill.
    ({ processes, inspectionFailed } = await this.#refreshProcesses(rootIdentity, processes));
    await this.#signalOwned("SIGKILL", processes, inspectionFailed);
    if (!(await this.#waitForExit())) {
      // A process that escaped tracking before the snapshot, or detached from
      // the original group after it, can survive. Close only our pipe ends.
      this.#forceCloseStreams();
    }
    return this.exit;
  }

  async #refreshProcesses(rootIdentity, previous = []) {
    const merged = new Map(previous.map((process) => [process.pid, process]));
    let inspectionFailed = rootIdentity.error !== undefined || !rootIdentity.identity;
    if (rootIdentity.identity) {
      try {
        const fresh = await snapshotProcessTree(this.child.pid, rootIdentity.identity.start);
        for (const process of fresh) merged.set(process.pid, process);
      } catch (error) {
        inspectionFailed = true;
        this.emit(
          "protocolError",
          new AcpError(`Could not refresh agent processes: ${error.message}`, -32001),
        );
      }
    }
    if (this.exitEventObserved) {
      const retained = await this.exitProcesses;
      if (retained.error) {
        inspectionFailed = true;
        this.emit(
          "protocolError",
          new AcpError(`Could not retain exit-time processes: ${retained.error.message}`, -32001),
        );
      }
      for (const process of retained.processes) merged.set(process.pid, process);
    }
    return { processes: [...merged.values()], inspectionFailed };
  }

  async #waitForExit() {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), this.shutdownTimeoutMs);
    });
    const exited = await Promise.race([this.exit.then(() => true), timeout]);
    clearTimeout(timer);
    return exited;
  }

  #receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.emit("protocolError", new AcpError("Agent emitted invalid JSON", -32700));
      return;
    }
    if (message === null || typeof message !== "object" || Array.isArray(message)) {
      this.emit("protocolError", new AcpError("Agent emitted a non-object JSON-RPC message", -32600));
      return;
    }
    if (message.id !== undefined && message.method !== undefined) {
      void this.#answerRequest(message);
      return;
    }
    if (message.method !== undefined) {
      this.emit("notification", { method: message.method, params: message.params });
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(
        new AcpError(message.error.message, message.error.code, message.error.data),
      );
    } else {
      pending.resolve(message.result);
    }
  }

  async #answerRequest(message) {
    try {
      if (!this.onRequest) throw new AcpError(`Method not found: ${message.method}`, -32601);
      const result = await this.onRequest(message.method, message.params);
      await this.#write({
        jsonrpc: "2.0",
        id: message.id,
        result: result === undefined ? null : result,
      });
    } catch (error) {
      const response = {
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: typeof error?.code === "number" ? error.code : -32603,
          message: typeof error?.message === "string" ? error.message : String(error),
          ...(error?.data === undefined ? {} : { data: error.data }),
        },
      };
      try {
        await this.#write(response);
      } catch (writeError) {
        this.emit("protocolError", writeError);
      }
    }
  }

  #write(message) {
    if (this.child.stdin.destroyed) {
      return Promise.reject(new AcpError("Agent stdin is closed", -32001));
    }
    return new Promise((resolve, reject) => {
      this.child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) reject(new AcpError(`Could not write to agent: ${error.message}`, -32001));
        else resolve();
      });
    });
  }

  #forceCloseStreams() {
    this.reader.close();
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      if (!stream.destroyed) stream.destroy();
    }
  }

  async #signalOwned(signal, processes, inspectionFailed) {
    const includesRoot = processes.some((process) => process.pid === this.child.pid);
    if (process.platform !== "win32") {
      try {
        const report = await signalVerifiedProcesses(processes, signal);
        const failed = [...report.unverified, ...report.errors.map((entry) => entry.process)];
        if (failed.length > 0) {
          this.emit(
            "protocolError",
            new AcpError(
              `Skipped ${failed.length} process(es) whose identity could not be verified`,
              -32001,
            ),
          );
        }
      } catch (error) {
        inspectionFailed = true;
        this.emit(
          "protocolError",
          new AcpError(`Could not revalidate agent processes: ${error.message}`, -32001),
        );
      }
    }
    if (inspectionFailed || !includesRoot) this.#signalDirectChild(signal);
  }

  #signalDirectChild(signal) {
    if (
      this.child.pid === undefined ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null
    ) {
      return;
    }
    try {
      this.child.kill(signal);
    } catch (error) {
      if (error.code !== "ESRCH") this.emit("protocolError", error);
    }
  }

  #rejectPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  #stderrSuffix() {
    return this.stderrText ? `\nAgent stderr:\n${this.stderrText}` : "";
  }
}
