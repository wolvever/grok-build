import { execFile } from "node:child_process";

const emptyReport = () => ({ signaled: [], exited: [], unverified: [], errors: [] });

const readProcessTable = async () => {
  const stdout = await new Promise((resolve, reject) => {
    execFile(
      "ps",
      ["-axo", "pid=,ppid=,pgid=,lstart=,command="],
      { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 },
      (error, output) => (error ? reject(error) : resolve(output)),
    );
  });
  return stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length >= 8)
    .map((fields) => ({
      pid: Number(fields[0]),
      ppid: Number(fields[1]),
      pgid: Number(fields[2]),
      start: fields.slice(3, 8).join(" "),
      command: fields.slice(8).join(" "),
    }))
    .filter((row) => Number.isInteger(row.pid) && Number.isInteger(row.ppid));
};

const discoverProcessFamily = (rows, rootPid) => {
  const root = rows.find((row) => row.pid === rootPid);
  const byParent = new Map();
  for (const row of rows) {
    const children = byParent.get(row.ppid) ?? [];
    children.push(row);
    byParent.set(row.ppid, children);
  }
  const processes = new Map();
  if (root) {
    processes.set(root.pid, root);
    const queue = [root.pid];
    while (queue.length > 0) {
      const parent = queue.shift();
      for (const child of byParent.get(parent) ?? []) {
        if (processes.has(child.pid)) continue;
        processes.set(child.pid, child);
        queue.push(child.pid);
      }
    }
  }
  for (const row of rows) {
    if (row.pgid === rootPid) processes.set(row.pid, row);
  }
  return [...processes.values()];
};

export const captureProcessIdentity = async (pid) => {
  if (process.platform === "win32" || pid === undefined) return undefined;
  const rows = await readProcessTable();
  return rows.find((row) => row.pid === pid);
};

export const snapshotProcessTree = async (rootPid, expectedRootStart) => {
  if (process.platform === "win32" || rootPid === undefined) return [];
  const rows = await readProcessTable();
  const root = rows.find((row) => row.pid === rootPid);
  if (!root) return [];
  if (expectedRootStart !== undefined && root.start !== expectedRootStart) {
    throw new Error(`Root process identity mismatch for PID ${rootPid}`);
  }
  return discoverProcessFamily(rows, rootPid);
};

export const snapshotProcessGroupAtExit = async (rootPid, expectedRootStart) => {
  if (process.platform === "win32" || rootPid === undefined) return [];
  const rows = await readProcessTable();
  const root = rows.find((row) => row.pid === rootPid);
  if (root && expectedRootStart !== undefined && root.start !== expectedRootStart) {
    throw new Error(`Root process identity mismatch for PID ${rootPid}`);
  }
  return discoverProcessFamily(rows, rootPid);
};

export const signalVerifiedProcesses = async (processes, signal) => {
  const report = emptyReport();
  if (processes.length === 0 || process.platform === "win32") return report;
  const current = await readProcessTable();
  const byPid = new Map(current.map((row) => [row.pid, row]));
  for (const tracked of processes) {
    const row = byPid.get(tracked.pid);
    if (!row) {
      report.exited.push(tracked);
      continue;
    }
    if (row.start !== tracked.start) {
      report.unverified.push(tracked);
      continue;
    }
    try {
      process.kill(tracked.pid, signal);
      report.signaled.push(tracked);
    } catch (error) {
      if (error.code === "ESRCH") report.exited.push(tracked);
      else report.errors.push({ process: tracked, error });
    }
  }
  return report;
};
