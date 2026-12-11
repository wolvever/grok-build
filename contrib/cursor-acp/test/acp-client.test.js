import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AcpClient, initializeParams, validateInitializeResponse } from "../src/acp-client.js";
import {
  captureProcessIdentity,
  signalVerifiedProcesses,
  snapshotProcessTree,
} from "../src/process-tree.js";

const mockAgent = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
const testDir = dirname(fileURLToPath(import.meta.url));
const spawnMock = (options = {}) =>
  new AcpClient({
    command: process.execPath,
    args: [mockAgent],
    env: { ...process.env, ...options.env },
    onRequest: async (method, params) => {
      if (method === "test/echo") return { text: params.text };
      if (method === "test/throw-null") throw null;
      if (method === "test/undefined-result") return undefined;
      const error = new Error(`Method not found: ${method}`);
      error.code = -32601;
      throw error;
    },
    ...options,
  });

const nextNotification = (client, method) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.off("notification", listener);
      reject(new Error(`Timed out waiting for ${method}`));
    }, 2_000);
    const listener = (message) => {
      if (message.method !== method) return;
      clearTimeout(timer);
      client.off("notification", listener);
      resolve(message.params);
    };
    client.on("notification", listener);
  });

const assertProcessGone = async (pid) => {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`process ${pid} is still alive`);
};

test("initialize routes responses, requests, notifications, and errors", async () => {
  const client = spawnMock();
  try {
    const ready = nextNotification(client, "test/ready");
    const agentResponse = nextNotification(client, "test/agent-response");
    const protocolError = new Promise((resolve) => client.once("protocolError", resolve));
    const result = await client.request("initialize", initializeParams());
    assert.equal(result.protocolVersion, 1);
    assert.equal(result.agentInfo.name, "mock-agent");
    assert.deepEqual(await ready, { ready: true });
    assert.equal((await protocolError).code, -32600);
    assert.equal((await agentResponse).result.text, "pong");
    await assert.rejects(client.request("test/error", {}), (error) => {
      assert.equal(error.code, 42);
      assert.equal(error.message, "Expected failure");
      assert.deepEqual(error.data, { detail: "test" });
      return true;
    });
    await assert.rejects(client.request("test/hang", {}, { timeoutMs: 30 }), /timed out/);
  } finally {
    const exit = await client.close();
    assert.equal(exit.code, 0);
  }
});

test("an unhandled agent method returns JSON-RPC method-not-found", async () => {
  const client = spawnMock({ env: { MOCK_UNKNOWN: "1" } });
  try {
    const response = nextNotification(client, "test/agent-response");
    await client.request("initialize", initializeParams());
    assert.equal((await response).error.code, -32601);
  } finally {
    await client.close();
  }
});

test("a null handler throw becomes a JSON-RPC internal error", async () => {
  const client = spawnMock({ env: { MOCK_THROW_NULL: "1" } });
  try {
    const response = nextNotification(client, "test/agent-response");
    await client.request("initialize", initializeParams());
    assert.equal((await response).error.code, -32603);
    assert.equal((await response).error.message, "null");
  } finally {
    await client.close();
  }
});

test("an undefined handler result is encoded as JSON null", async () => {
  const client = spawnMock({ env: { MOCK_UNDEFINED: "1" } });
  try {
    const response = nextNotification(client, "test/agent-response");
    await client.request("initialize", initializeParams());
    assert.ok(Object.hasOwn((await response), "result"));
    assert.equal((await response).result, null);
  } finally {
    await client.close();
  }
});

test("an agent stdin EPIPE rejects the pending request", async () => {
  const client = spawnMock({ shutdownTimeoutMs: 30 });
  try {
    const pending = client.request("test/hang", {}, { timeoutMs: 5_000 });
    const rejection = assert.rejects(pending, /EPIPE/);
    client.child.stdin.emit("error", new Error("write EPIPE"));
    await rejection;
  } finally {
    await client.close();
  }
});

test("reader errors reject pending requests without terminating the host", async () => {
  const client = spawnMock();
  const protocolError = new Promise((resolve) => client.once("protocolError", resolve));
  try {
    const pending = client.request("test/hang", {}, { timeoutMs: 0 });
    const rejection = assert.rejects(pending, /read EIO/);
    client.reader.emit("error", new Error("read EIO"));
    await rejection;
    assert.match((await protocolError).message, /read EIO/);
  } finally {
    await client.close();
  }
});

test("close rejects new requests before writing them", async () => {
  const client = spawnMock();
  const writes = [];
  const originalWrite = client.child.stdin.write.bind(client.child.stdin);
  client.child.stdin.write = (...args) => {
    writes.push(args[0]);
    return originalWrite(...args);
  };
  const closing = client.close();
  await assert.rejects(client.request("test/echo", {}), /closed/);
  assert.equal(writes.length, 0);
  await closing;
});

test("close rejects an outstanding request", async () => {
  const client = spawnMock();
  const pending = client.request("test/hang", {}, { timeoutMs: 5_000 });
  const rejection = assert.rejects(pending, /closed before responding/);
  await client.close();
  await rejection;
});

test("timeoutMs:0 waits past the default and ignores a late timed-out response", async () => {
  const client = spawnMock({ requestTimeoutMs: 20 });
  try {
    await assert.rejects(
      client.request("test/delayed", { delayMs: 50, value: "expired" }),
      /timed out/,
    );
    const result = await client.request(
      "test/delayed",
      { delayMs: 70, value: "resolved" },
      { timeoutMs: 0 },
    );
    assert.equal(result.value, "resolved");
  } finally {
    await client.close();
  }
});

test("session/cancel is an independent client notification", async () => {
  const client = spawnMock();
  try {
    const cancelled = nextNotification(client, "test/cancel");
    await client.notify("session/cancel", { sessionId: "session-123" });
    assert.deepEqual(await cancelled, { sessionId: "session-123" });
  } finally {
    await client.close();
  }
});

test("initialize response validation rejects invalid shapes and versions", () => {
  const valid = { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
  const accepted = [
    valid,
    { protocolVersion: 1 },
    { protocolVersion: 1, agentCapabilities: {} },
    { protocolVersion: 1, authMethods: [] },
  ];
  for (const value of accepted) {
    assert.equal(validateInitializeResponse(value), value);
  }
  const invalid = [
    null,
    { ...valid, protocolVersion: 0 },
    { protocolVersion: 1, agentCapabilities: null },
    { protocolVersion: 1, authMethods: null },
    { protocolVersion: 1, agentCapabilities: {}, authMethods: [{}] },
    { ...valid, agentInfo: {} },
  ];
  for (const value of invalid) {
    assert.throws(() => validateInitializeResponse(value), /Invalid initialize response/);
  }
});

test("snapshot rejects a root with a mismatched start identity", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  const identity = await captureProcessIdentity(child.pid);
  try {
    await assert.rejects(
      snapshotProcessTree(child.pid, "not-the-original-start-time"),
      /Root process identity mismatch/,
    );
  } finally {
    await signalVerifiedProcesses([identity], "SIGKILL");
    await assertProcessGone(child.pid);
  }
});

test("snapshot returns no group members after the original root exits", async () => {
  const script = `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    child.unref();
    console.log(String(child.pid));
    setTimeout(() => process.exit(0), 500);
  `;
  const root = spawn(process.execPath, ["-e", script], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const identity = await captureProcessIdentity(root.pid);
  const descendantPid = Number(
    await new Promise((resolve) => root.stdout.once("data", (data) => resolve(data.toString()))),
  );
  const descendantIdentity = await captureProcessIdentity(descendantPid);
  await new Promise((resolve) => root.once("close", resolve));
  try {
    assert.deepEqual(await snapshotProcessTree(root.pid, identity.start), []);
  } finally {
    await signalVerifiedProcesses([descendantIdentity], "SIGKILL");
    await assertProcessGone(descendantPid);
  }
});

test("close uses direct SIGKILL when ps is unavailable", { skip: process.platform === "win32" }, async () => {
  const originalPath = process.env.PATH;
  process.env.PATH = "";
  const client = spawnMock({
    env: { PATH: "", MOCK_IGNORE_SHUTDOWN: "1" },
    shutdownTimeoutMs: 30,
  });
  const errors = [];
  client.on("protocolError", (error) => errors.push(error));
  try {
    assert.deepEqual(await nextNotification(client, "test/shutdown-mode"), {
      ignoreShutdown: true,
    });
    const started = Date.now();
    const exit = await client.close();
    assert.ok(Date.now() - started < 1_000);
    assert.equal(exit.signal, "SIGKILL");
    assert.ok(errors.some((error) => /capture root|revalidate/.test(error.message)));
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    client.child.kill("SIGKILL");
    await client.close();
  }
});

test("signal verification skips mismatched and exited process identities", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  const [identity] = await snapshotProcessTree(child.pid);
  assert.equal(identity.pid, child.pid);
  assert.ok(identity.start.length > 0);
  const originalKill = process.kill;
  const calls = [];
  try {
    process.kill = (pid, signal) => {
      calls.push({ pid, signal });
      return true;
    };
    const mismatch = await signalVerifiedProcesses(
      [{ ...identity, start: "mismatched-start-time" }],
      "SIGTERM",
    );
    assert.equal(mismatch.unverified.length, 1);
    assert.equal(calls.length, 0);
  } finally {
    process.kill = originalKill;
  }
  const closed = new Promise((resolve) => child.once("close", resolve));
  await signalVerifiedProcesses([identity], "SIGKILL");
  await closed;
  await assertProcessGone(child.pid);
  try {
    process.kill = (pid, signal) => {
      calls.push({ pid, signal });
      return true;
    };
    const exited = await signalVerifiedProcesses([identity], "SIGKILL");
    assert.equal(exited.exited.length, 1);
    assert.equal(calls.length, 0);
  } finally {
    process.kill = originalKill;
  }
});

test("fast root exit uses exit-time tracking while spawn-root ps is delayed", async () => {
  const scratch = await mkdtemp(join(testDir, ".delayed-ps-"));
  const bin = join(scratch, "bin");
  await mkdir(bin, { recursive: true });
  const stateFile = join(scratch, "first-ps-started");
  const script = `#!/bin/sh
if /bin/mkdir "$PS_STATE_FILE" 2>/dev/null; then
  /bin/sleep 0.5
  exit 1
fi
exec /bin/ps "$@"
`;
  const psPath = join(bin, "ps");
  await writeFile(psPath, script);
  await chmod(psPath, 0o755);
  const originalPath = process.env.PATH;
  const originalState = process.env.PS_STATE_FILE;
  process.env.PATH = bin;
  process.env.PS_STATE_FILE = stateFile;
  const client = spawnMock({ shutdownTimeoutMs: 100 });
  for (let attempt = 0; attempt < 100 && !existsSync(stateFile); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(existsSync(stateFile), "spawn-root ps did not start");
  let tracked;
  try {
    for (let attempt = 0; attempt < 500 && !existsSync(stateFile); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(existsSync(stateFile), "spawn-root capture did not start the delayed ps");
    const rootExited = new Promise((resolve) => client.child.once("exit", resolve));
    const { pid } = await client.request("test/spawn-ignored-and-exit", {});
    tracked = await captureProcessIdentity(pid);
    await rootExited;
    const exit = await client.close();
    assert.equal(exit.code, 0);
    await assertProcessGone(pid);
    assert.ok((await client.rootIdentity).error);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalState === undefined) delete process.env.PS_STATE_FILE;
    else process.env.PS_STATE_FILE = originalState;
    if (tracked) await signalVerifiedProcesses([tracked], "SIGKILL");
    await client.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("close after a clean root exit kills its retained stdio:ignore descendant", async () => {
  const client = spawnMock({ shutdownTimeoutMs: 30 });
  const root = await client.rootIdentity;
  assert.ok(root.identity);
  const rootExited = new Promise((resolve) => client.child.once("exit", resolve));
  const { pid } = await client.request("test/spawn-ignored-and-exit", {});
  const tracked = await captureProcessIdentity(pid);
  await rootExited;
  try {
    const exit = await client.close();
    assert.equal(exit.code, 0);
    await assertProcessGone(pid);
  } finally {
    if (tracked) await signalVerifiedProcesses([tracked], "SIGKILL");
    await client.close();
  }
});

test("clean direct exit also kills a stdio:ignore descendant", async () => {
  const client = spawnMock({ shutdownTimeoutMs: 30 });
  const { pid } = await client.request("test/spawn-ignored-descendant", {});
  const tracked = await snapshotProcessTree(pid);
  try {
    const exit = await client.close();
    assert.equal(exit.code, 0);
    await assertProcessGone(pid);
  } finally {
    await signalVerifiedProcesses(tracked, "SIGKILL");
    await client.close();
  }
});

test("close kills a same-group piped descendant and supports concurrent callers", async () => {
  const client = spawnMock({ shutdownTimeoutMs: 30 });
  const { pid } = await client.request("test/spawn-descendant", {});
  const tracked = await snapshotProcessTree(pid);
  try {
    await Promise.all([client.close(), client.close(), client.close()]);
    await assertProcessGone(pid);
  } finally {
    await signalVerifiedProcesses(tracked, "SIGKILL");
    await client.close();
  }
});

test("close terminates a tracked detached grandchild and supports repeated callers", async () => {
  const client = spawnMock({ shutdownTimeoutMs: 30 });
  const { pid } = await client.request("test/spawn-detached-descendant", {});
  const tracked = await snapshotProcessTree(pid);
  try {
    await Promise.all([client.close(), client.close(), client.close()]);
    await client.close();
    await assertProcessGone(pid);
  } finally {
    await signalVerifiedProcesses(tracked, "SIGKILL");
    await client.close();
  }
});
