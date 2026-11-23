import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  defaultProcessExecutor,
  getActiveProcessCount,
  killActiveProcesses,
} from "../vmaf/runner.js";

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

async function waitForPidFile(filePath: string, timeoutMs = 5000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = (await fsp.readFile(filePath, "utf-8")).trim();
      const pid = Number(content);
      if (Number.isInteger(pid) && pid > 0) {
        return pid;
      }
    } catch {
      // File not written yet
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for PID file ${filePath}`);
}

async function waitForPidExit(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return !isPidAlive(pid);
}

describe("Child Process Lifecycle & Active Registry (BACKEND-008)", () => {
  let tempDir: string;
  const spawnedPids: number[] = [];

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vms-proc-lifecycle-"));
  });

  afterEach(async () => {
    killActiveProcesses();
    for (const pid of spawnedPids.splice(0, spawnedPids.length)) {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it("tracks active processes during execution and clears registry on normal exit or spawn error", async () => {
    const readyFile = path.join(tempDir, "normal-ready.pid");
    const stopFile = path.join(tempDir, "normal-stop.flag");
    const script = `
      const fs = require("node:fs");
      const [readyPath, stopPath] = process.argv.slice(1);
      fs.writeFileSync(readyPath, String(process.pid));
      const timer = setInterval(() => {
        if (fs.existsSync(stopPath)) {
          clearInterval(timer);
          process.stdout.write("clean-exit");
          process.exit(0);
        }
      }, 15);
    `;

    expect(getActiveProcessCount()).toBe(0);
    const execPromise = defaultProcessExecutor(
      process.execPath,
      ["-e", script, readyFile, stopFile],
      10_000
    );

    const pid = await waitForPidFile(readyFile);
    spawnedPids.push(pid);

    expect(getActiveProcessCount()).toBe(1);
    expect(isPidAlive(pid)).toBe(true);

    await fsp.writeFile(stopFile, "1");
    const result = await execPromise;

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.stdout).toBe("clean-exit");
    expect(getActiveProcessCount()).toBe(0);
    expect(await waitForPidExit(pid)).toBe(true);

    const missingResult = await defaultProcessExecutor(
      path.join(tempDir, "does-not-exist-bin"),
      [],
      5_000
    );
    expect(missingResult.exitCode).toBe(-1);
    expect(missingResult.timedOut).toBe(false);
    expect(getActiveProcessCount()).toBe(0);
  });

  it("watchdog timeoutMs escalates past SIGTERM traps to kill child and grandchild process tree with zero leaked PIDs", async () => {
    const childReadyFile = path.join(tempDir, "parent-ready.pid");
    const grandchildReadyFile = path.join(tempDir, "grandchild-ready.pid");

    const grandchildScript = `
      const fs = require("node:fs");
      process.on("SIGTERM", () => {});
      fs.writeFileSync(process.argv[1], String(process.pid));
      setInterval(() => {}, 1000);
    `;

    const parentScript = `
      const fs = require("node:fs");
      const { spawn } = require("node:child_process");
      process.on("SIGTERM", () => {});
      const [parentReady, gcReady, gcScript] = process.argv.slice(1);
      const gc = spawn(process.execPath, ["-e", gcScript, gcReady], {
        stdio: "ignore",
        windowsHide: true,
      });
      fs.writeFileSync(parentReady, String(process.pid));
      setInterval(() => {}, 1000);
    `;

    const execPromise = defaultProcessExecutor(
      process.execPath,
      ["-e", parentScript, childReadyFile, grandchildReadyFile, grandchildScript],
      350
    );

    const childPid = await waitForPidFile(childReadyFile);
    const grandchildPid = await waitForPidFile(grandchildReadyFile);
    spawnedPids.push(childPid, grandchildPid);

    expect(getActiveProcessCount()).toBe(1);
    expect(isPidAlive(childPid)).toBe(true);
    expect(isPidAlive(grandchildPid)).toBe(true);

    const result = await execPromise;

    expect(result.timedOut).toBe(true);
    expect(getActiveProcessCount()).toBe(0);
    expect(await waitForPidExit(childPid)).toBe(true);
    expect(await waitForPidExit(grandchildPid)).toBe(true);
  });

  it("killActiveProcesses forcibly terminates all active SIGTERM-trapping children and clears registry", async () => {
    const readyFile1 = path.join(tempDir, "active-1.pid");
    const readyFile2 = path.join(tempDir, "active-2.pid");

    const trapScript = `
      const fs = require("node:fs");
      process.on("SIGTERM", () => {});
      fs.writeFileSync(process.argv[1], String(process.pid));
      setInterval(() => {}, 1000);
    `;

    const p1 = defaultProcessExecutor(process.execPath, ["-e", trapScript, readyFile1], 30_000);
    const p2 = defaultProcessExecutor(process.execPath, ["-e", trapScript, readyFile2], 30_000);

    const pid1 = await waitForPidFile(readyFile1);
    const pid2 = await waitForPidFile(readyFile2);
    spawnedPids.push(pid1, pid2);

    expect(getActiveProcessCount()).toBe(2);
    expect(isPidAlive(pid1)).toBe(true);
    expect(isPidAlive(pid2)).toBe(true);

    const killedCount = killActiveProcesses();
    expect(killedCount).toBe(2);
    expect(getActiveProcessCount()).toBe(0);

    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1.timedOut).toBe(false);
    expect(res2.timedOut).toBe(false);
    expect(await waitForPidExit(pid1)).toBe(true);
    expect(await waitForPidExit(pid2)).toBe(true);
  });
});
