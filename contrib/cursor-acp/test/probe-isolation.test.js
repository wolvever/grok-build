import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  captureProcessIdentity,
  signalVerifiedProcesses,
  snapshotProcessTree,
} from "../src/process-tree.js";

const sandbox = "/usr/bin/sandbox-exec";
const binary = process.env.XAI_GROK_PAGER_BIN;
const hasSandbox = process.platform === "darwin" && existsSync(sandbox);
const hasBinary = binary && existsSync(binary);
const testDir = dirname(fileURLToPath(import.meta.url));
const probe = join(testDir, "../src/probe.js");
const profile = join(testDir, "../sandbox/no-network.sb");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isActualRustProcess = ({ command }) => {
  const [executable] = command.trim().split(/\s+/);
  return /(?:^|\/)xai-grok-pager$/.test(executable);
};

const run = (
  command,
  args,
  {
    env = process.env,
    timeoutMs = 10_000,
    timeoutOnNestedRust = false,
    signalAfterMs,
    signal = "SIGINT",
  } = {},
) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timeoutError;
    let timeoutCleanup;
    let signalCleanup;
    let signalProcesses = [];
    let childClosed = false;
    const closeResult = new Promise((resolveClose) => {
      child.once("close", (code, closeSignal) => {
        childClosed = true;
        resolveClose({ code, signal: closeSignal });
      });
    });
    const waitClose = async (ms) =>
      Promise.race([closeResult.then(() => true), wait(ms).then(() => false)]);
    const startTimeout = (snapshot) => {
      if (timeoutError || childClosed) return timeoutCleanup;
      timeoutError = new Error(
        snapshot?.expired
          ? `Nested Rust process was not observed before the ${timeoutMs} ms deadline: ${command} ${args.join(" ")}`
          : `Timed out: ${command} ${args.join(" ")}`,
      );
      timeoutError.pid = child.pid;
      timeoutError.nestedRustObserved = snapshot?.nestedRustObserved ?? false;
      timeoutCleanup = (async () => {
        let processes = snapshot?.processes ?? [];
        if (snapshot?.snapshotError) timeoutError.snapshotError = snapshot.snapshotError;
        if (!snapshot) {
          try {
            processes = await snapshotProcessTree(child.pid);
          } catch (error) {
            timeoutError.snapshotError = error;
          }
        }
        timeoutError.processes = processes;
        timeoutError.nested = processes.filter((process) => process.pid !== child.pid);
        try {
          if (processes.length > 0 && process.platform !== "win32") {
            await signalVerifiedProcesses(processes, "SIGTERM");
          } else {
            child.kill("SIGTERM");
          }
        } catch {
          child.kill("SIGTERM");
        }
        await waitClose(150);
        let rootSignaled = false;
        if (processes.length > 0 && process.platform !== "win32") {
          try {
            const report = await signalVerifiedProcesses(processes, "SIGKILL");
            rootSignaled = report.signaled.some((process) => process.pid === child.pid);
          } catch {
            rootSignaled = false;
          }
        }
        if (!childClosed && !rootSignaled) child.kill("SIGKILL");
        if (!(await waitClose(150))) {
          child.stdout.destroy();
          child.stderr.destroy();
        }
      })();
      return timeoutCleanup;
    };
    const timer = timeoutOnNestedRust
      ? undefined
      : setTimeout(() => startTimeout(), timeoutMs);
    let nestedPoll;
    if (timeoutOnNestedRust) {
      const deadline = Date.now() + timeoutMs;
      nestedPoll = (async () => {
        let processes = [];
        let snapshotError;
        while (!childClosed && !timeoutError) {
          if (Date.now() >= deadline) {
            await startTimeout({
              processes,
              snapshotError,
              expired: true,
              nestedRustObserved: false,
            });
            return;
          }
          try {
            processes = await snapshotProcessTree(child.pid);
            snapshotError = undefined;
          } catch (error) {
            processes = [];
            snapshotError = error;
          }
          if (childClosed || timeoutError) return;
          const nestedRust = processes.filter(
            (process) => process.pid !== child.pid && isActualRustProcess(process),
          );
          const expired = Date.now() >= deadline;
          if (expired || nestedRust.length > 0) {
            await startTimeout({
              processes,
              snapshotError,
              expired,
              nestedRustObserved: !expired && nestedRust.length > 0,
            });
            return;
          }
          await wait(Math.min(50, Math.max(0, deadline - Date.now())));
        }
      })();
    }
    const signalTimer =
      signalAfterMs === undefined
        ? undefined
        : setTimeout(() => {
            signalCleanup = (async () => {
              try {
                signalProcesses = await snapshotProcessTree(child.pid);
                const root = signalProcesses.find((process) => process.pid === child.pid);
                if (root) await signalVerifiedProcesses([root], signal);
                else child.kill(signal);
              } catch {
                child.kill(signal);
              }
            })();
          }, signalAfterMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("error", (error) => {
      clearTimeout(timer);
      if (signalTimer) clearTimeout(signalTimer);
      reject(error);
    });
    child.once("close", async (code, closeSignal) => {
      clearTimeout(timer);
      if (signalTimer) clearTimeout(signalTimer);
      if (nestedPoll) await nestedPoll;
      if (timeoutCleanup) await timeoutCleanup;
      if (signalCleanup) await signalCleanup;
      if (timeoutError) reject(timeoutError);
      else resolve({ code, signal: closeSignal, stdout, stderr, signalProcesses });
    });
  });

const boundedRemove = async (path) => {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      await rm(path, { recursive: true, force: true });
    } catch (error) {
      if (!["ENOTEMPTY", "EBUSY", "ENOENT"].includes(error.code)) throw error;
    }
    await wait(20);
    if (!existsSync(path)) {
      await wait(6_000);
      if (!existsSync(path)) return;
    }
  }
  throw new Error(`Could not remove test scratch directory: ${path}`);
};

const assertProcessGone = async (pid) => {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    await wait(20);
  }
  assert.fail(`process ${pid} is still alive`);
};

const newScratch = () => mkdtemp(join(testDir, ".probe-scratch-"));
const probeHomes = async (scratch) =>
  (await readdir(scratch)).filter((entry) => entry.startsWith(".probe-home-"));
const startDecoyServer = async () => {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url });
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

test("sandbox denies a direct loopback request", { skip: !hasSandbox }, async () => {
  const server = await startDecoyServer();
  try {
    const result = await run(sandbox, [
      "-f",
      profile,
      "/usr/bin/curl",
      "--silent",
      "--show-error",
      "--max-time",
      "1",
      `${server.origin}/must-not-arrive`,
    ]);
    assert.notEqual(result.code, 0);
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
  }
});

test(
  "probe timeout revalidates and kills the observed nested Rust process",
  { skip: !(hasSandbox && hasBinary), timeout: 120_000 },
  async () => {
    const scratch = await newScratch();
    let tracked = [];
    try {
      await assert.rejects(
        run(process.execPath, [probe, binary], {
          env: { ...process.env, CURSOR_ACP_PROBE_SCRATCH_ROOT: scratch },
          timeoutMs: 30_000,
          timeoutOnNestedRust: true,
        }),
        (error) => {
          tracked = error.processes ?? [];
          assert.equal(error.nestedRustObserved, true, error.message);
          return Array.isArray(error.nested);
        },
      );
      const nestedRust = tracked.filter(
        (process) =>
          process.pid !== tracked.find((root) => root.command.includes("src/probe.js"))?.pid &&
          isActualRustProcess(process),
      );
      assert.ok(nestedRust.length > 0, "no actual nested Rust process was observed");
    } finally {
      await signalVerifiedProcesses(tracked, "SIGKILL");
      for (const process of tracked.filter(isActualRustProcess)) {
        await assertProcessGone(process.pid);
      }
      await boundedRemove(scratch);
    }
  },
);

test(
  "probe timeout settles through direct fallback when ps fails",
  { skip: !(hasSandbox && hasBinary) },
  async () => {
    const scratch = await newScratch();
    const originalPath = process.env.PATH;
    const started = Date.now();
    let outerPid;
    try {
      process.env.PATH = "";
      await assert.rejects(
        run(process.execPath, [probe, binary], {
          env: { ...process.env, CURSOR_ACP_PROBE_SCRATCH_ROOT: scratch },
          timeoutMs: 200,
        }),
        (error) => {
          outerPid = error.pid;
          assert.ok(error.snapshotError);
          return true;
        },
      );
      assert.ok(Date.now() - started < 3_000);
      await assertProcessGone(outerPid);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      await boundedRemove(scratch);
    }
  },
);

test("SIGINT during initialize closes Rust and removes this run's home", {
  skip: !(hasSandbox && hasBinary),
  timeout: 120_000,
}, async () => {
  const scratch = await newScratch();
  try {
    const result = await run(process.execPath, [probe, binary], {
      env: { ...process.env, CURSOR_ACP_PROBE_SCRATCH_ROOT: scratch },
      signalAfterMs: 200,
      signal: "SIGINT",
      timeoutMs: 60_000,
    });
    assert.equal(result.code, 130);
    const nestedRust = result.signalProcesses.filter(isActualRustProcess);
    assert.ok(nestedRust.length > 0, "no actual nested Rust process was observed before SIGINT");
    for (const process of nestedRust) await assertProcessGone(process.pid);
    assert.deepEqual(await probeHomes(scratch), []);
  } finally {
    await boundedRemove(scratch);
  }
});

test("real initialize makes zero requests and preserves caller scratch data", {
  skip: !(hasSandbox && hasBinary),
  timeout: 120_000,
}, async () => {
  const scratch = await newScratch();
  const preservedHome = join(scratch, "home");
  const sentinel = join(preservedHome, "sentinel.txt");
  await mkdir(preservedHome, { recursive: true });
  await writeFile(sentinel, "caller-owned-data");
  const server = await startDecoyServer();
  const decoyHome = await mkdtemp(join(testDir, ".decoy-home-"));
  const authPath = join(decoyHome, "auth.json");
  await writeFile(authPath, JSON.stringify({ access_token: "decoy-access-token" }));
  const endpointEnv = Object.fromEntries(
    [
      "GROK_BASE_URL",
      "GROK_API_BASE_URL",
      "GROK_WS_URL",
      "GROK_CLI_CHAT_PROXY_BASE_URL",
      "XAI_API_BASE_URL",
      "CURSOR_API_ENDPOINT",
      "CURSOR_PRIVATE_INFERENCE_BASE_URL",
      "OPENAI_BASE_URL",
      "ANTHROPIC_BASE_URL",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
    ].map((name) => [name, server.origin]),
  );
  const env = {
    ...process.env,
    ...endpointEnv,
    CURSOR_ACP_PROBE_SCRATCH_ROOT: scratch,
    HOME: decoyHome,
    USERPROFILE: decoyHome,
    GROK_HOME: decoyHome,
    GROK_AUTH: JSON.stringify({ access_token: "decoy-access-token" }),
    GROK_AUTH_PATH: authPath,
    GROK_DEPLOYMENT_KEY: "decoy-deployment-key",
    GROK_CODE_XAI_API_KEY: "decoy-code-key",
    GROK_EXTRA_AUTH_KEY: "decoy-extra-key",
    XAI_API_KEY: "decoy-api-key",
    CURSOR_API_KEY: "decoy-cursor-key",
    OPENAI_API_KEY: "decoy-openai-key",
    ANTHROPIC_API_KEY: "decoy-anthropic-key",
    OTEL_EXPORTER_OTLP_HEADERS: "authorization: Bearer decoy-access-token",
    GROK_INTERNAL_OTLP_HEADERS: "authorization: Bearer decoy-access-token",
  };
  try {
    const result = await run(process.execPath, [probe, binary], { env, timeoutMs: 100_000 });
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const initialize = JSON.parse(result.stdout);
    assert.equal(initialize.protocolVersion, 1);
    assert.equal(server.requests.length, 0);
    assert.equal(await readFile(sentinel, "utf8"), "caller-owned-data");
    assert.deepEqual(await probeHomes(scratch), []);
  } finally {
    await boundedRemove(decoyHome);
    await server.close();
    await boundedRemove(scratch);
  }
});
