import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reader = createInterface({ input: process.stdin });

if (process.env.MOCK_IGNORE_SHUTDOWN === "1") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1_000);
}
send({ jsonrpc: "2.0", method: "test/shutdown-mode", params: {
  ignoreShutdown: process.env.MOCK_IGNORE_SHUTDOWN === "1",
} });

reader.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    const valid =
      message.params?.protocolVersion === 1 &&
      message.params?.clientCapabilities?.terminal === false &&
      message.params?.clientCapabilities?.fs?.readTextFile === false &&
      message.params?.clientCapabilities?.fs?.writeTextFile === false;
    if (!valid) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32602, message: "Invalid initialize params" },
      });
      return;
    }
    process.stdout.write("null\n");
    send({ jsonrpc: "2.0", method: "test/ready", params: { ready: true } });
    const requestMethod = process.env.MOCK_UNKNOWN
      ? "test/unknown"
      : process.env.MOCK_THROW_NULL
        ? "test/throw-null"
        : process.env.MOCK_UNDEFINED
          ? "test/undefined-result"
          : "test/echo";
    send({ jsonrpc: "2.0", id: "agent-request", method: requestMethod, params: { text: "pong" } });
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        authMethods: [],
        agentInfo: { name: "mock-agent", title: "Mock Agent", version: "1.0.0" },
      },
    });
    return;
  }
  if (message.id === "agent-request") {
    send({ jsonrpc: "2.0", method: "test/agent-response", params: message });
    return;
  }
  if (message.method === "test/error") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: 42, message: "Expected failure", data: { detail: "test" } },
    });
    return;
  }
  if (message.method === "test/delayed") {
    setTimeout(() => {
      send({ jsonrpc: "2.0", id: message.id, result: { value: message.params.value } });
    }, message.params.delayMs);
    return;
  }
  if (message.method === "session/cancel") {
    send({ jsonrpc: "2.0", method: "test/cancel", params: message.params });
    return;
  }
  if (message.method === "test/spawn-descendant") {
    const descendant = spawn(process.execPath, [
      "-e",
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
    ], { stdio: ["ignore", "inherit", "inherit"] });
    send({ jsonrpc: "2.0", id: message.id, result: { pid: descendant.pid } });
    return;
  }
  if (message.method === "test/spawn-ignored-descendant") {
    const descendant = spawn(process.execPath, [
      "-e",
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
    ], { stdio: "ignore" });
    descendant.unref();
    send({ jsonrpc: "2.0", id: message.id, result: { pid: descendant.pid } });
    return;
  }
  if (message.method === "test/spawn-ignored-and-exit") {
    const descendant = spawn(process.execPath, [
      "-e",
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
    ], { stdio: "ignore" });
    descendant.unref();
    send({ jsonrpc: "2.0", id: message.id, result: { pid: descendant.pid } });
    setTimeout(() => process.exit(0), 200);
    return;
  }
  if (message.method === "test/spawn-detached-descendant") {
    const descendant = spawn(process.execPath, [
      "-e",
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
    ], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
    descendant.unref();
    send({ jsonrpc: "2.0", id: message.id, result: { pid: descendant.pid } });
    return;
  }
  if (message.method === "test/hang") return;
});
