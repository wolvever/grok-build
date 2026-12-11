#!/usr/bin/env node
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AcpClient, initializeParams, validateInitializeResponse } from "./acp-client.js";

const binaryArgument = process.argv[2];
if (!binaryArgument) {
  console.error("Usage: node src/probe.js /path/to/xai-grok-pager");
  process.exit(2);
}

const sandbox = "/usr/bin/sandbox-exec";
const profile = fileURLToPath(new URL("../sandbox/no-network.sb", import.meta.url));
if (process.platform !== "darwin" || !existsSync(sandbox)) {
  console.error(
    "Refusing to run the real ACP probe: no-network isolation requires macOS sandbox-exec.",
  );
  process.exit(2);
}

const binary = resolve(binaryArgument);
const sourceDir = dirname(fileURLToPath(import.meta.url));
const scratchRoot = process.env.CURSOR_ACP_PROBE_SCRATCH_ROOT;
let home;
if (scratchRoot) {
  await mkdir(resolve(scratchRoot), { recursive: true });
  home = await mkdtemp(join(resolve(scratchRoot), ".probe-home-"));
} else {
  home = await mkdtemp(join(sourceDir, ".probe-home-"));
}
await mkdir(home, { recursive: true });
const workspace = join(home, "workspace");
const directories = [
  workspace,
  join(home, "tmp"),
  join(home, "grok"),
  join(home, "config"),
  join(home, "cache"),
  join(home, "data"),
  join(home, "state"),
];
await Promise.all(directories.map((path) => mkdir(path, { recursive: true })));

// Do not inherit credentials, endpoints, proxies, or user configuration.
const env = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  HOME: home,
  USERPROFILE: home,
  TMPDIR: join(home, "tmp"),
  GROK_HOME: join(home, "grok"),
  XDG_CONFIG_HOME: join(home, "config"),
  XDG_CACHE_HOME: join(home, "cache"),
  XDG_DATA_HOME: join(home, "data"),
  XDG_STATE_HOME: join(home, "state"),
  LANG: "en_US.UTF-8",
  LC_ALL: "en_US.UTF-8",
  TERM: "dumb",
  NO_COLOR: "1",
  DISABLE_TELEMETRY: "1",
};

const removeIsolatedHome = async () => {
  // Late startup work can write after the main process closes. Give tracked
  // descendants time to exit, then remove until the home stays absent.
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      await rm(home, { recursive: true, force: true });
    } catch (error) {
      if (!["ENOTEMPTY", "EBUSY", "ENOENT"].includes(error.code)) throw error;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    if (!existsSync(home)) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 6_000));
      if (!existsSync(home)) return;
    }
  }
  throw new Error(`Could not remove isolated probe home: ${home}`);
};

let client;
let signalExitCode;
let cleanupPromise;
const cleanup = () => {
  if (!cleanupPromise) {
    cleanupPromise = (async () => {
      try {
        if (client) await client.close();
      } finally {
        await removeIsolatedHome();
      }
    })();
  }
  return cleanupPromise;
};
const onSignal = (code) => {
  if (signalExitCode !== undefined) return;
  signalExitCode = code;
  void cleanup().finally(() => process.exit(code));
};
const onSigint = () => onSignal(130);
const onSigterm = () => onSignal(143);
process.once("SIGINT", onSigint);
process.once("SIGTERM", onSigterm);

try {
  client = new AcpClient({
    command: sandbox,
    args: ["-f", profile, binary, "agent", "--no-leader", "stdio"],
    cwd: workspace,
    env,
  });

  const result = await client.request("initialize", initializeParams());
  console.log(JSON.stringify(validateInitializeResponse(result), null, 2));
} catch (error) {
  if (signalExitCode === undefined) {
    console.error(`ACP probe failed: ${error.message}`);
    if (client?.stderrText) console.error(`Agent stderr:\n${client.stderrText}`);
    process.exitCode = 1;
  }
} finally {
  await cleanup();
  process.off("SIGINT", onSigint);
  process.off("SIGTERM", onSigterm);
}
